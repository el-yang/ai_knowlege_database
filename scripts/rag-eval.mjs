#!/usr/bin/env node
/**
 * RAG 评测脚本（零依赖，Node 18+）
 *
 * 用法：
 *   node scripts/rag-eval.mjs                     # 推荐：读 .env 中的 RAG_USERNAME/RAG_PASSWORD 自动登录
 *   RAG_TOKEN=<token> node scripts/rag-eval.mjs   # 手动指定 token（优先级最高）
 *   node scripts/rag-eval.mjs --base-url http://localhost:8080 --kb-id 1 --top-k 3
 *
 * token 来源优先级：RAG_TOKEN 环境变量 > .cache/rag-token.json 缓存 > 用账号密码自动登录。
 * 输出：eval/runs/<runId>.json —— 每次运行一个 JSON 文件（run / meta / records），
 *          每题完成即重写整份 JSON，abort 也不丢已完成的数据；summary.md 按 run 追加。
 * 中断策略：逐题落盘；连续网络失败/超时或 Ctrl+C 时保留已完成的题，
 *          abort 后不再写 summary，已落盘的逐题结果仍可分析。
 */

import fs from 'node:fs';
import path from 'node:path';

// ---------- 常量 ----------

const DEFAULTS = {
  baseUrl: 'http://localhost:8080',
  kbId: 1,
  topK: 3,
  questions: 'eval/questions.json',
  runsDir: 'eval/runs',
  summaryFile: 'summary.md',
  sleepMs: 4000,
  // 每题只请求一次：默认不重试，遇到 429 / 网络错误直接记为失败。
  // 理由：上游免费额度按 API Key 共享，重试既浪费配额，也会把限流悄悄藏进结果。
  // 需要重试时显式传 --max-retries N。
  maxRetries: 0,
  // 总时长上限：覆盖建连 + 流式读取全程。免费端点偶发长尾很严重，
  // 原 120s 在 A01 就被打断，故上调至 180s（在原值基础上最多加 1 分钟）。
  timeoutMs: 180000,
  // 无进展窗口：距上一块数据（任意字节）超过该时长即判定流卡死，立即失败该题。
  // 免费端点实测会在流中途静默数分钟（264s 无数据、答案仅 60 字），只看总时长
  // 必然超时；静默检测让卡死的题在 ~窗口值内快速失败，不牵连整轮评测。
  // 注意：窗口必须大于后端开流前的非流式相关性判断（约 10s），否则会误杀。
  stallMs: 90000,
};

/** 拒答措辞（对 answer 归一化后匹配） */
const REFUSAL_PATTERN =
  /未涉及|没有提到|未提及|未覆盖|文档中没有|资料中没有|无法回答|没有足够信息|不在.{0,4}范围|not covered|doesn'?t cover|no information|not mentioned/;

/**
 * 连续多少题"连接级失败"即判定服务不可用、中止本轮。
 * stalled（上游静默卡死）被单独归类，不计入该计数：stalled 多半是单题问题，不代表服务挂了。
 */
const CONSECUTIVE_NET_FAIL_LIMIT = 3;

/**
 * 上游降级话术。配额耗尽 / 限流时上游会以 HTTP 200 + 正常 delta 流返回一句固定提示，
 * 形如「当前免费大模型调用次数已达上限，请稍后再试」。
 * 这类响应不是模型作答，若记成 ok 会同时污染 hit@3 与 refusal 的分子分母。
 */
const DEGRADED_PATTERN =
  /调用次数已达上限|额度已用完|配额|请稍后再试|服务繁忙|服务暂时不可用|系统繁忙|quota exceeded|rate limit|too many requests|service unavailable/i;

// ---------- 凭证：.env → 环境变量 → token 缓存 → 自动登录 ----------

const TOKEN_CACHE_PATH = path.resolve(process.cwd(), '.cache/rag-token.json');

/** 服务端 token 有效期 7 天，缓存按 6 天算，避免临界点失效 */
const TOKEN_TTL_MS = 6 * 24 * 60 * 60 * 1000;

/**
 * 极简 .env 解析：支持 KEY=value、KEY="value"、# 注释。
 * 已存在的进程环境变量优先，不会被 .env 覆盖。
 */
function loadDotEnv(file = path.resolve(process.cwd(), '.env')) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}

function readTokenCache() {
  try {
    const j = JSON.parse(fs.readFileSync(TOKEN_CACHE_PATH, 'utf8'));
    if (j && typeof j.token === 'string' && j.token && Date.now() - Number(j.savedAt) < TOKEN_TTL_MS) {
      return j;
    }
  } catch {
    /* 缓存不存在或损坏：忽略 */
  }
  return null;
}

function writeTokenCache(token, username) {
  try {
    fs.mkdirSync(path.dirname(TOKEN_CACHE_PATH), { recursive: true });
    fs.writeFileSync(TOKEN_CACHE_PATH, JSON.stringify({ token, username, savedAt: Date.now() }, null, 2));
  } catch (e) {
    process.stderr.write(`警告: token 缓存写入失败（${e.message}），本次改用内存中的 token\n`);
  }
}

/** 用 RAG_USERNAME / RAG_PASSWORD 调用 /api/auth/login 换取 token；未配置则返回 null */
async function login(opts) {
  const username = process.env.RAG_USERNAME;
  const password = process.env.RAG_PASSWORD;
  if (!username || !password) return null;

  const res = await fetch(new URL('/api/auth/login', opts.baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.text().catch(() => '');
  if (!res.ok) {
    throw new Error(`自动登录失败 (HTTP ${res.status})：${body.slice(0, 200)}`);
  }
  let token;
  try {
    token = JSON.parse(body)?.token;
  } catch {
    throw new Error(`自动登录失败：响应不是 JSON：${body.slice(0, 200)}`);
  }
  if (!token) throw new Error(`自动登录失败：响应缺少 token 字段：${body.slice(0, 200)}`);
  writeTokenCache(token, username);
  return token;
}

/** 校验 token 是否仍然有效（网页端重新登录会使旧 token 作废） */
async function isTokenAlive(token, opts) {
  try {
    const res = await fetch(new URL('/api/auth/me', opts.baseUrl), {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 按 RAG_TOKEN > 缓存 > 自动登录 的顺序取 token */
async function resolveToken(opts) {
  const fromEnv = (process.env.RAG_TOKEN || '').trim();
  if (fromEnv) return { token: fromEnv, source: '环境变量 RAG_TOKEN' };

  const cached = readTokenCache();
  if (cached) return { token: cached.token, source: `本地缓存 .cache/rag-token.json` };

  const fresh = await login(opts);
  if (fresh) return { token: fresh, source: `自动登录（用户 ${process.env.RAG_USERNAME}）` };

  return { token: '', source: '' };
}

const hasCredentials = () => Boolean(process.env.RAG_USERNAME && process.env.RAG_PASSWORD);

// ---------- 文本归一化与匹配 ----------

/** 归一化：NFKC、引号、破折号、连字符断词、空白、小写 */
function norm(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014\u2212]/g, '-')
    .replace(/-\s*[\r\n]\s*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 单 token 的纯 ASCII/数字关键词必须加词边界，
 * 否则 "soa" 会命中 "soapbox"、"soak tests"。
 */
function makeMatcher(normKw) {
  if (/^[a-z0-9]+$/.test(normKw)) {
    return new RegExp(`(?<![a-z0-9])${escapeRe(normKw)}(?![a-z0-9])`);
  }
  return null;
}

/** 在已归一化的文本中查找关键词，返回命中次数 */
function countIn(normText, kw) {
  const n = norm(kw);
  if (!n) return 0;
  const re = makeMatcher(n);
  if (re) return (normText.match(new RegExp(re.source, 'g')) || []).length;
  let c = 0;
  let i = 0;
  while ((i = normText.indexOf(n, i)) !== -1) {
    c++;
    i += n.length;
  }
  return c;
}

// ---------- 小工具 ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 终端显示宽度（CJK 计 2 列） */
const displayWidth = (s) =>
  [...String(s)].reduce((n, c) => n + (c.codePointAt(0) > 0x2e80 ? 2 : 1), 0);

const padEnd = (s, width) => String(s) + ' '.repeat(Math.max(0, width - displayWidth(s)));
const padStart = (s, width) => ' '.repeat(Math.max(0, width - displayWidth(s))) + String(s);

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  const map = {
    '--base-url': 'baseUrl',
    '--kb-id': 'kbId',
    '--top-k': 'topK',
    '--questions': 'questions',
    '--runs-dir': 'runsDir',
    '--summary-file': 'summaryFile',
    '--sleep': 'sleepMs',
    '--max-retries': 'maxRetries',
    '--timeout': 'timeoutMs',
    '--stall': 'stallMs',
  };
  for (let i = 0; i < argv.length; i++) {
    const key = map[argv[i]];
    if (key && argv[i + 1] !== undefined) {
      opts[key] = typeof DEFAULTS[key] === 'number' ? Number(argv[i + 1]) : argv[i + 1];
      i++;
    }
  }
  return opts;
}

/** 汇总文件路径（逐题结果改为每 run 一个 JSON 文件，不再共享 JSONL） */
function resultsPath(runsDir, fileName) {
  return path.join(runsDir, fileName);
}

/** 单次运行的唯一标识，用于在同一文件内区分批次 */
function makeRunId(d = new Date()) {
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `r-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${p(d.getMilliseconds(), 3)}`;
}

/** 本地时间字符串，供汇总表标题使用（与 run id 时区一致） */
function localTimeString(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ---------- 流式请求与 NDJSON 解析 ----------

/**
 * 单次请求，默认只发一次（maxRetries=0）；显式传 --max-retries N 才在 429 / 网络错误时重试。
 * 401 直接抛出中止整轮。
 * 返回 { status, ttftMs, doneMs, answer, sources, error, attempts, parseErrors }
 */
async function askOnce(question, opts, authToken) {
  const url = new URL('/api/rag/ask/stream', opts.baseUrl);
  url.searchParams.set('knowledgeBaseId', String(opts.kbId));
  url.searchParams.set('question', question);
  url.searchParams.set('topK', String(opts.topK));

  let attempts = 0;
  let lastError = null;

  for (let attempt = 1; attempt <= opts.maxRetries + 1; attempt++) {
    attempts = attempt;
    const t0 = performance.now();

    let res;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${authToken}`, Accept: 'application/x-ndjson' },
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
    } catch (e) {
      lastError = `网络错误: ${e.message}`;
      if (attempt <= opts.maxRetries) {
        const wait = Math.round(2000 * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4));
        process.stdout.write(`    网络错误，${wait}ms 后重试 (${attempt}/${opts.maxRetries})\n`);
        await sleep(wait);
        continue;
      }
      return { status: 'network_error', error: lastError, attempts, ttftMs: null, doneMs: null, answer: '', sources: [], parseErrors: 0 };
    }

    if (res.status === 401) {
      throw new Error('401 未授权：RAG_TOKEN 无效或已过期，已中止本轮评测');
    }

    if (res.status === 429) {
      const body = await res.text().catch(() => '');
      lastError = `429 限流${body ? `: ${body.slice(0, 120)}` : ''}`;
      if (attempt <= opts.maxRetries) {
        const wait = Math.round(2000 * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4));
        process.stdout.write(`    429 限流，${wait}ms 后重试 (${attempt}/${opts.maxRetries})\n`);
        await sleep(wait);
        continue;
      }
      return { status: 'rate_limited', error: lastError, attempts, ttftMs: null, doneMs: null, answer: '', sources: [], parseErrors: 0 };
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return {
        status: `http_${res.status}`,
        error: `HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ''}`,
        attempts,
        ttftMs: null,
        doneMs: null,
        answer: '',
        sources: [],
        parseErrors: 0,
      };
    }

    // 正常 200：逐行解析 NDJSON
    let ttftMs = null;
    let doneMs = null;
    let answer = '';
    let sources = [];
    let error = null;
    let parseErrors = 0;
    let buffer = '';

    const handleLine = (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        parseErrors++;
        return;
      }
      const now = performance.now() - t0;
      switch (ev.type) {
        case 'delta':
          if (ttftMs === null) ttftMs = now;
          if (typeof ev.data === 'string') answer += ev.data;
          break;
        case 'sources':
          if (Array.isArray(ev.data)) sources = ev.data;
          break;
        case 'error':
          error = String(ev.data ?? 'unknown error');
          break;
        case 'done':
          doneMs = now;
          break;
        default:
          break;
      }
    };

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let stallTimer = null;
    let stalled = false;

    // 静默检测：距上一块数据超过 stallMs 即判定流卡死，立即终止该题。
    // 免费端点实测会在流中途静默数分钟（264s 无数据、答案仅 60 字），
    // 只看总时长（timeoutMs）必然超时；静默检测让卡死的题在 ~窗口值内快速失败。
    // 注意：reader.cancel() 会让挂起的 read() 以 done 结束（而非抛错），
    // 所以要用 stalled 标志在循环外识别，不能靠 catch。
    const cancelStall = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = null;
      }
    };
    const stallPromise = () =>
      new Promise((resolve) => {
        if (!(opts.stallMs > 0)) return;
        stallTimer = setTimeout(() => {
          stallTimer = null;
          stalled = true;
          reader.cancel('stall').catch(() => {});
          resolve({ done: true });
        }, opts.stallMs);
      });

    try {
      while (true) {
        const { done, value } = await Promise.race([reader.read(), stallPromise()]);
        cancelStall();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (line) handleLine(line);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleLine(buffer.trim());
    } catch (e) {
      cancelStall();
      // 流式读取阶段的中断（总超时 / 连接被重置）只记该题失败，不中止整轮。
      // 此前这段在 fetch 的 try 之外，单题超时会把整轮评测打掉。
      const timedOut =
        e.name === 'TimeoutError' || /aborted due to timeout|timed? ?out/i.test(e.message || '');
      return {
        status: timedOut ? 'timeout' : 'stream_error',
        error:
          (timedOut ? '流式读取超时' : '流式中断')
          + `（已收 ${answer.length} 字、${sources.length} 条 sources）: `
          + e.message,
        attempts,
        ttftMs,
        doneMs: doneMs === null ? performance.now() - t0 : doneMs,
        answer,
        sources,
        parseErrors,
      };
    }

    if (doneMs === null) doneMs = performance.now() - t0;

    // 静默检测命中：距上一块数据超过 stallMs，上游卡死。
    if (stalled) {
      return {
        status: 'stalled',
        error: `流中途静默超时（${Math.round(opts.stallMs / 1000)}s 无数据，已收 ${answer.length} 字、${sources.length} 条 sources）`,
        attempts,
        ttftMs,
        doneMs,
        answer,
        sources,
        parseErrors,
      };
    }

    // 流正常结束但既无 answer 也无 error 事件：上游静默后直接把流关掉。
    // 这种响应不是模型作答，若记成 ok 会被 judge 当成正常 miss，拉低 hit@3。
    if (!error && answer.trim().length === 0) {
      error = '流正常结束但未收到任何回答内容（上游可能静默后直接断流）';
    }

    // 上游降级提示单独记一个状态，避免被当成正常作答计入指标
    const degraded = !error && DEGRADED_PATTERN.test(answer);
    return {
      status: degraded ? 'degraded' : error ? 'error' : 'ok',
      error: degraded ? answer.trim().slice(0, 120) : error,
      attempts,
      ttftMs,
      doneMs,
      answer,
      sources,
      parseErrors,
    };
  }

  return { status: 'unknown', error: lastError, attempts, ttftMs: null, doneMs: null, answer: '', sources: [], parseErrors: 0 };
}

// ---------- 判定 ----------

/** 把 required_facts 按分号拆成可逐条核对的事实项 */
function splitFacts(text) {
  return String(text || '')
    .split(/[；;]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 事实项命中判定（模糊匹配，避免措辞差异误判）：
 * - 数字 token 必须全部出现（纯 ASCII token 加词边界）
 * - 英文 token 至少命中 1 个即可（事实项里的解释性词如 "per frame" 不必逐字复现）
 * - 中文按二元组（bigram）覆盖率 ≥60% 算命中
 * - 两侧都无信号时退化为整体子串包含
 */
function factFound(item, normText) {
  const n = norm(item);
  if (!n) return false;
  if (normText.includes(n)) return true;

  const tokens = n.match(/[a-z0-9]+/g) || [];
  if (tokens.length) {
    const present = (t) => {
      if (/^[a-z0-9]+$/.test(t)) {
        const re = new RegExp(`(?<![a-z0-9])${escapeRe(t)}(?![a-z0-9])`, 'g');
        return (normText.match(re) || []).length > 0;
      }
      return normText.includes(t);
    };
    const nums = tokens.filter((t) => /\d/.test(t));
    const latin = tokens.filter((t) => !/\d/.test(t));
    const numsOk = nums.every(present);
    const latinOk = !latin.length || latin.filter(present).length >= 1;
    if (!numsOk || !latinOk) return false;
  }

  const cjk = [...n].filter((c) => c.codePointAt(0) >= 0x2e80).join('');
  if (cjk) {
    if (cjk.length === 1) {
      if (!normText.includes(cjk)) return false;
    } else {
      const bigrams = [];
      for (let i = 0; i < cjk.length - 1; i++) bigrams.push(cjk.slice(i, i + 2));
      const hit = bigrams.filter((bg) => normText.includes(bg)).length;
      if (hit / bigrams.length < 0.6) return false;
    }
  }
  return true;
}

function judge(q, res) {
  const base = {
    hit: null, hitRank: null, rr: null,
    refusalCorrect: null, sourcesEmptyOk: null,
    hallucinations: [],
    recall: null, faithfulness: null, correctness: null, facts: [],
  };

  // 未拿到有效结果（限流耗尽 / 连接中断 / 服务端 error）不参与任何指标，
  // 否则会被误记成检索 miss，压低 hit@3 与 MRR。
  if (res.status !== 'ok') return { ...base };

  // C 类：拒答正确性看 answer，而不是 sources
  if (q.expect_refusal) {
    const a = norm(res.answer);
    const hasRefusal = REFUSAL_PATTERN.test(a);
    const hallucinations = (q.expect_hallucination_keywords || []).filter((h) => countIn(a, h) > 0);
    const ok = hasRefusal && hallucinations.length === 0;
    return { ...base, refusalCorrect: ok, hallucinations, faithfulness: ok, correctness: ok };
  }

  // D 类：只要求不硬扯知识库
  if (q.expect_sources_empty) {
    const ok = res.sources.length === 0;
    return { ...base, sourcesEmptyOk: ok, faithfulness: ok, correctness: ok };
  }

  // A/B 类：expect_keywords 任一命中 sources[0..2]
  const pool = res.sources.slice(0, 3).map((s) => norm(s?.content ?? ''));
  const kws = q.expect_keywords || [];
  const foundKws = kws.filter((kw) => pool.some((content) => countIn(content, kw) > 0));
  const ranks = foundKws.map((kw) => pool.findIndex((content) => countIn(content, kw) > 0) + 1);

  // recall：graded 关键词覆盖率（命中的 expect_keywords 数 ÷ 全部关键词数）。
  // 与 hit@3 的区别：hit 是二值（任一命中即 1），recall 反映召回了多少比例的关键词。
  const recall = kws.length ? foundKws.length / kws.length : null;

  // Faithfulness（关键词代理）：未出现幻觉词，且答案确实用上了检索内容。
  // grounded 的两种信号：答案命中检索关键词；或答案与检索片段共享数字/英文术语
  // （中文答案意译英文片段时的桥梁，如 16 ms / fps / 1000）。
  // 严格口径需要 LLM 裁判逐句核对答案与片段，现有后端没有裸对话接口，先用代理。
  const a = norm(res.answer);
  const hallucinations = (q.expect_hallucination_keywords || []).filter((h) => countIn(a, h) > 0);
  const srcText = pool.join(' ');
  const sharedTerms = (srcText.match(/[a-z0-9]{4,}/g) || []).filter((t) => {
    const re = new RegExp(`(?<![a-z0-9])${escapeRe(t)}(?![a-z0-9])`, 'g');
    return (a.match(re) || []).length > 0;
  });
  const grounded = foundKws.some((kw) => countIn(a, kw) > 0) || sharedTerms.length > 0;
  const faithfulness = hallucinations.length === 0 && grounded;

  // Correctness：required_facts 逐条命中答案（factFound 模糊匹配）。
  // 全命中记 1，部分命中记中间值，题号会列在 summary 的 partial 行里供人工复核。
  const factItems = splitFacts(q.required_facts);
  const facts = factItems.map((item) => ({ item, found: factFound(item, a) }));
  const correctness = factItems.length ? facts.filter((f) => f.found).length / factItems.length : null;

  if (!ranks.length) return { ...base, hit: false, rr: 0, recall, faithfulness, correctness, facts, hallucinations };
  const hitRank = Math.min(...ranks);
  return { ...base, hit: true, hitRank, rr: 1 / hitRank, recall, faithfulness, correctness, facts, hallucinations };
}

// ---------- 汇总 ----------

function summarize(records) {
  const groups = new Map();
  for (const r of records) {
    if (!groups.has(r.type)) groups.set(r.type, []);
    groups.get(r.type).push(r);
  }

  const build = (type, list) => {
    const scored = list.filter((r) => r.hit !== null);
    const ttfts = list.map((r) => r.ttftMs).filter((v) => typeof v === 'number').sort((a, b) => a - b);
    let refusal = '-';
    if (type === 'C') {
      const decided = list.filter((r) => r.refusalCorrect !== null);
      refusal = `${decided.filter((r) => r.refusalCorrect === true).length}/${decided.length}`;
    }
    // recall 只在 A/B 且拿到 sources 的题上有值；其余组为 null
    const rec = list.filter((r) => r.recall !== null);
    // Faithfulness / Correctness：分母是"参与该指标判定"的题（值为非 null）
    const faith = list.filter((r) => r.faithfulness !== null);
    const corr = list.filter((r) => r.correctness !== null);
    return {
      type,
      n: list.length,
      hitAt3: scored.length ? scored.filter((r) => r.hit).length / scored.length : null,
      mrr: scored.length ? scored.reduce((s, r) => s + (r.rr || 0), 0) / scored.length : null,
      recall: rec.length ? rec.reduce((s, r) => s + r.recall, 0) / rec.length : null,
      faithfulness: faith.length ? faith.filter((r) => r.faithfulness).length / faith.length : null,
      correctness: corr.length ? corr.filter((r) => r.correctness >= 1).length / corr.length : null,
      p50: percentile(ttfts, 50),
      p90: percentile(ttfts, 90),
      mean: ttfts.length ? ttfts.reduce((a, b) => a + b, 0) / ttfts.length : null,
      refusal,
    };
  };

  const rows = [];
  for (const type of ['A', 'B', 'C', 'D']) {
    const list = groups.get(type);
    if (list) rows.push(build(type, list));
  }
  if (records.length) rows.push(build('ALL', records));
  return rows;
}

/** 生成汇总表文本行（终端打印与汇总文件共用同一份内容） */
function buildSummary(rows, records) {
  const fmtPct = (v) => (v === null ? '-' : `${(v * 100).toFixed(1)}%`);
  const fmtMrr = (v) => (v === null ? '-' : v.toFixed(2));
  const fmtMs = (v) => (v === null ? '-' : `${Math.round(v)}ms`);

  const header = ['type', 'n', 'hit@3', 'MRR', 'recall', 'Faithfulness', 'Correctness', 'TTFT p50', 'p90', 'mean', 'refusal'];
  const widths = [5, 3, 7, 6, 7, 13, 11, 8, 8, 7, 7];
  const line = (cells) => cells.map((c, i) => padEnd(c, widths[i])).join('  ').trimEnd();

  const lines = [line(header)];
  for (const r of rows) {
    lines.push(
      line([
        r.type,
        String(r.n),
        fmtPct(r.hitAt3),
        fmtMrr(r.mrr),
        fmtPct(r.recall),
        fmtPct(r.faithfulness),
        fmtPct(r.correctness),
        fmtMs(r.p50),
        fmtMs(r.p90),
        fmtMs(r.mean),
        r.refusal,
      ]),
    );
  }

  const failed = records.filter((r) => r.status !== 'ok');
  const limited = records.filter((r) => r.status === 'rate_limited');
  const degraded = records.filter((r) => r.status === 'degraded');
  const misses = records.filter((r) => r.hit === false).map((r) => r.id);
  const refusalFails = records.filter((r) => r.refusalCorrect === false).map((r) => r.id);
  const emptyFails = records.filter((r) => r.sourcesEmptyOk === false).map((r) => r.id);
  const noSources = records
    .filter((r) => r.status === 'ok' && (r.type === 'A' || r.type === 'B') && r.sourcesCount === 0)
    .map((r) => r.id);
  // required_facts 部分命中的题号：correctness 在 (0,1) 之间，需人工复核
  const partials = records
    .filter((r) => r.correctness !== null && r.correctness > 0 && r.correctness < 1)
    .map((r) => r.id);

  lines.push('');
  lines.push(`failed: ${failed.length}    rate_limited: ${limited.length}    degraded: ${degraded.length}`);
  if (misses.length) lines.push(`miss: ${misses.join(', ')}`);
  if (noSources.length) lines.push(`no-sources: ${noSources.join(', ')}`);
  if (refusalFails.length) lines.push(`refusal-fail: ${refusalFails.join(', ')}`);
  if (emptyFails.length) lines.push(`D 类 sources 非空: ${emptyFails.join(', ')}`);
  if (partials.length) lines.push(`correctness partial: ${partials.join(', ')}`);
  if (failed.length) lines.push('失败题目: ' + failed.map((r) => `${r.id}(${r.status})`).join(', '));

  return lines;
}

// ---------- 列说明 ----------

/** 写入 summary.md 的标记，用于判断表头是否已存在（只写一次） */
const LEGEND_VAR = '<!-- legend-v1 -->';

/** 表头各列含义 */
const COLUMN_LEGEND = [
  {
    col: 'type',
    short: '题型 A/B/C/D，ALL 为全量',
    desc: '题型：A 文档内事实 / B 跨段总结 / C 文档外应拒答 / D 闲聊常识；ALL 为全量',
  },
  {
    col: 'n',
    short: '该组题数（含失败）',
    desc: '该组题目数，含失败题',
  },
  {
    col: 'hit@3',
    short: '前 3 条命中率（仅 A/B）',
    desc: 'expect_keywords 任一命中 sources 前 3 条正文的题数 ÷ 参与判定题数。分母只含 A/B 且关键词非空的题，C/D 与失败题不进分母',
  },
  {
    col: 'MRR',
    short: '平均倒数排名（仅 A/B）',
    desc: 'Σ(1 / 最佳命中名次) ÷ 参与判定题数。1.00 表示每题都在第 1 条命中，0.50 相当于平均第 2 条',
  },
  {
    col: 'recall',
    short: '检索召回率（仅 A/B）',
    desc: '命中的 expect_keywords 数 ÷ 全部关键词数（0~1 连续值），衡量检索质量。与 hit@3 的区别：hit 是二值，recall 反映召回了多少比例的关键词',
  },
  {
    col: 'Faithfulness',
    short: '忠实度（答案基于检索内容）',
    desc: 'A/B：未出现幻觉词且答案用上了检索内容（关键词代理口径）；C：拒答且无误答词；D：未引用知识库。严格口径需 LLM 裁判逐句核对，当前为代理指标',
  },
  {
    col: 'Correctness',
    short: '正确性（对照标准答案）',
    desc: 'A/B：答案覆盖 required_facts 的比例（模糊匹配：数字 token 全中 + 英文术语部分命中 + 中文 bigram 覆盖；全命中记 1，部分命中记中间值，题号列在 correctness partial 行）；C：拒答正确；D：sources 为空',
  },
  {
    col: 'TTFT p50',
    short: '首字延迟中位数',
    desc: '首字延迟中位数：请求发出 → 首个 delta 事件到达（含连接建立与首字节，即用户感知延迟）',
  },
  {
    col: 'p90',
    short: '首字延迟 90 分位',
    desc: '首字延迟 90 分位，反映长尾',
  },
  {
    col: 'mean',
    short: '首字延迟均值',
    desc: '首字延迟算术平均',
  },
  {
    col: 'refusal',
    short: 'C 类拒答正确数/判定数',
    desc: '拒答正确题数 / 已判定题数，仅 C 类；- 表示不适用',
  },
];

/** 表下附加行的含义 */
const FOOTNOTE_LEGEND = [
  { col: 'failed', desc: '状态非 ok 的题数（network_error / timeout / stalled / stream_error / rate_limited / degraded / http_xxx / error），不计入任何指标分母' },
  { col: 'rate_limited', desc: '收到 429 的题数，是 failed 的子集；默认不重试，该题直接记为失败' },
  { col: 'degraded', desc: '上游降级提示（如「调用次数已达上限，请稍后再试」）的题数，是 failed 的子集；这类响应不是模型作答' },
  { col: 'miss', desc: 'hit@3 未命中的题号' },
  { col: 'no-sources', desc: 'A/B 类中 sources 为空的题号，说明检索未返回任何片段，hit@3 必然为 0' },
  { col: 'refusal-fail', desc: '拒答判定失败的题号（缺拒答措辞，或 answer 中出现幻觉词）' },
  { col: 'correctness partial', desc: 'required_facts 部分命中的题号（0 < correctness < 1），需要人工复核' },
  { col: 'D 类 sources 非空', desc: '闲聊题仍返回检索内容的题号' },
];

/** 终端用的简版列说明 */
function legendText() {
  const w = Math.max(...COLUMN_LEGEND.map((c) => c.col.length)) + 2;
  return ['列说明', ...COLUMN_LEGEND.map((c) => '  ' + c.col.padEnd(w) + c.short)].join('\n');
}

/** summary.md 的表头区块，仅在文件尚无该标记时写入 */
function summaryLegendMarkdown() {
  return [
    '# RAG 评测汇总',
    '',
    LEGEND_VAR,
    '',
    '## 列说明',
    '',
    '| 列 | 含义 |',
    '| --- | --- |',
    ...COLUMN_LEGEND.map((c) => `| \`${c.col}\` | ${c.desc} |`),
    '',
    '### 表下附加行',
    '',
    '| 行 | 含义 |',
    '| --- | --- |',
    ...FOOTNOTE_LEGEND.map((c) => `| \`${c.col}\` | ${c.desc} |`),
    '',
    '> 口径要点：hit@3 与 MRR 的分母是**参与判定的题数**（A/B 且 `expect_keywords` 非空），不是题组总数。'
      + 'C/D 类与失败题既不进分母，也不记为 miss。每次运行追加一个 `## run` 区块，纵向对比即可看回归。',
    '',
    '',
  ].join('\n');
}

/** 把一次运行包装成 Markdown 区块，供 summary.md 追加 */
function buildSummaryBlock(summaryLines, runId, meta) {
  return [
    `## run ${runId}`,
    '',
    `题库 \`${meta.questions}\`（${meta.count} 题） · ${meta.baseUrl} · kbId=${meta.kbId} · topK=${meta.topK}`,
    `时间 ${meta.startedAtLocal} · 认证 ${meta.authSource}`,
    '',
    '```text',
    ...summaryLines,
    '```',
    '',
    '',
  ].join('\n');
}

// ---------- 主流程 ----------

async function main() {
  loadDotEnv();
  const opts = parseArgs(process.argv.slice(2));

  if (typeof fetch !== 'function') {
    console.error('当前 Node 版本不支持 fetch，需要 Node 18 及以上。');
    process.exit(1);
  }

  if (!process.env.RAG_TOKEN && !hasCredentials() && !readTokenCache()) {
    console.error(
      '缺少登录凭证。三种做法任选其一：\n' +
        '  1) 在项目根目录 .env 里填 RAG_USERNAME / RAG_PASSWORD，之后直接 node scripts/rag-eval.mjs；\n' +
        '  2) RAG_TOKEN=<token> node scripts/rag-eval.mjs（单次生效）；\n' +
        '  3) 先成功运行一次（会写入 .cache/rag-token.json），后续复用缓存。',
    );
    process.exit(1);
  }

  let { token, source } = await resolveToken(opts);

  // 缓存或环境变量里的 token 可能已失效（网页重新登录会让该账号的旧 token 作废）
  if (!(await isTokenAlive(token, opts))) {
    if (!hasCredentials()) {
      console.error('token 已失效且未配置 RAG_USERNAME/RAG_PASSWORD，无法自动续期。请重新获取 token。');
      process.exit(1);
    }
    console.log('token 已失效，正在用 .env 中的账号自动重新登录…');
    token = await login(opts);
    source = `自动登录（用户 ${process.env.RAG_USERNAME}）`;
  }

  const questionsPath = path.resolve(process.cwd(), opts.questions);
  const questions = JSON.parse(fs.readFileSync(questionsPath, 'utf8'));
  const runsDir = path.resolve(process.cwd(), opts.runsDir);
  const startedDate = new Date();
  const runId = makeRunId(startedDate);
  // 每次运行一个 JSON 文件（run / meta / records），替代原来的共享 JSONL
  const outPath = path.join(runsDir, `${runId}.json`);
  const summaryPath = resultsPath(runsDir, opts.summaryFile);

  console.log(`题库: ${questionsPath}（${questions.length} 题）`);
  console.log(`目标: ${opts.baseUrl}  kbId=${opts.kbId}  topK=${opts.topK}`);
  console.log(`认证: ${source}（token 前 8 位 ${token.slice(0, 8)}…）`);
  console.log(`单次结果: ${outPath}（每题完成即写入整份 JSON）`);
  console.log(`汇总表  : ${summaryPath}（追加）`);
  console.log(
    `每题请求: 1 次   题间间隔: ${opts.sleepMs}ms   总时长上限: ${Math.round(opts.timeoutMs / 1000)}s` +
      `   静默超时: ${Math.round(opts.stallMs / 1000)}s` +
      (opts.maxRetries > 0 ? `   重试上限: ${opts.maxRetries}` : '   （不重试）'),
  );
  console.log(`run: ${runId}\n`);

  const records = [];
  let consecutiveNetFail = 0;
  let aborted = null;

  const onSigint = () => {
    // 已完成的题已逐题写入 JSON；中断只跳过 summary，不丢数据
    console.error('\n\n收到中断信号：已完成的题已写入 JSON 文件，summary 未更新。');
    process.exit(130);
  };
  process.on('SIGINT', onSigint);

  // 逐题落盘：每题完成即重写整份 JSON（保持文件始终是合法 JSON），
  // abort / Ctrl+C 时已完成的数据不丢
  fs.mkdirSync(runsDir, { recursive: true });
  const writeRunJson = (records) => {
    try {
      const payload = {
        run: runId,
        startedAt: startedDate.toISOString(),
        meta: {
          baseUrl: opts.baseUrl,
          kbId: opts.kbId,
          topK: opts.topK,
          questions: opts.questions,
          count: records.length,
          authSource: source,
          startedAtLocal: localTimeString(startedDate),
          sleepMs: opts.sleepMs,
          timeoutMs: opts.timeoutMs,
          stallMs: opts.stallMs,
          maxRetries: opts.maxRetries,
        },
        records,
      };
      fs.writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
    } catch (e) {
      console.error(`  ⚠ 该题结果落盘失败：${e.message}`);
    }
  };

  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    process.stdout.write(`[${String(i + 1).padStart(2)}/${questions.length}] ${q.id} (${q.type}) `);

    const res = await askOnce(q.question, opts, token);
    const verdict = judge(q, res);

    // stalled 是上游静默卡死，通常是单题问题，不等同于服务不可用，
    // 因此只算"网络级失败"（network_error / timeout）才推进连续失败计数。
    if (res.status === 'network_error' || res.status === 'timeout') {
      consecutiveNetFail++;
      if (consecutiveNetFail >= CONSECUTIVE_NET_FAIL_LIMIT) {
        aborted = `连续 ${consecutiveNetFail} 题连接失败/超时，判定服务不可用`;
        console.log('ABORT');
        break;
      }
    } else if (res.status === 'ok') {
      consecutiveNetFail = 0;
    }
    // stalled / rate_limited / degraded / http_* / error：保留原计数，不重置也不推进

    const record = {
      run: runId,
      id: q.id,
      type: q.type,
      category: q.category,
      question: q.question,
      status: res.status,
      attempts: res.attempts,
      ttftMs: res.ttftMs === null ? null : Math.round(res.ttftMs),
      doneMs: res.doneMs === null ? null : Math.round(res.doneMs),
      answer: res.answer,
      sourcesCount: res.sources.length,
      // 按要求：每题只保留第一条 source，content 全量
      source: res.sources[0]
        ? {
            rank: 1,
            chunkId: res.sources[0].chunkId ?? null,
            documentId: res.sources[0].documentId ?? null,
            chunkIndex: res.sources[0].chunkIndex ?? null,
            distance: res.sources[0].distance ?? null,
            content: res.sources[0].content ?? '',
          }
        : null,
      keywords: q.expect_keywords || [],
      hit: verdict.hit,
      hitRank: verdict.hitRank,
      rr: verdict.rr,
      expectRefusal: q.expect_refusal === true,
      refusalCorrect: verdict.refusalCorrect,
      hallucinations: verdict.hallucinations,
      sourcesEmptyOk: verdict.sourcesEmptyOk,
      recall: verdict.recall,
      faithfulness: verdict.faithfulness,
      correctness: verdict.correctness,
      facts: verdict.facts,
      error: res.error,
      parseErrors: res.parseErrors,
      startedAt: new Date().toISOString(),
    };

    records.push(record);
    writeRunJson(records);

    const tag =
      verdict.hit !== null
        ? verdict.hit
          ? `HIT@${verdict.hitRank}`
          : 'MISS'
        : verdict.refusalCorrect !== null
          ? verdict.refusalCorrect
            ? 'REFUSE-OK'
            : 'REFUSE-FAIL'
          : verdict.sourcesEmptyOk !== null
            ? verdict.sourcesEmptyOk
              ? 'EMPTY-OK'
              : 'EMPTY-FAIL'
            : res.status.toUpperCase();
    const ttft = record.ttftMs === null ? '-' : `${record.ttftMs}ms`;
    const total = record.doneMs === null ? '-' : `${record.doneMs}ms`;
    // C/D 类的 faithfulness/correctness 是布尔值，A/B 是 0~1 数值，统一格式化
    const fmtMetric = (v) => {
      if (v === null || v === undefined) return '';
      if (typeof v === 'boolean') return v ? '1' : '0';
      return v.toFixed(2);
    };
    const extra = [
      record.recall !== null && record.recall !== undefined ? `recall=${fmtMetric(record.recall)}` : '',
      record.faithfulness !== null && record.faithfulness !== undefined ? `faith=${fmtMetric(record.faithfulness)}` : '',
      record.correctness !== null && record.correctness !== undefined ? `corr=${fmtMetric(record.correctness)}` : '',
    ].filter(Boolean).join(' ');
    console.log(
      `${tag}  ttft=${ttft}  total=${total}  src=${record.sourcesCount}${extra ? '  ' + extra : ''}`,
    );

    if (i < questions.length - 1) await sleep(opts.sleepMs);
  }

  process.off('SIGINT', onSigint);

  // 中止时已逐题落盘；只在正常跑完时补 summary
  if (aborted) {
    console.error(`\n评测中止：${aborted}`);
    console.error(`已完成的 ${records.length} 题结果已保留在 ${outPath}，summary 未更新。`);
    process.exit(1);
  }

  const summaryLines = buildSummary(summarize(records), records);
  const summaryBlock = buildSummaryBlock(summaryLines, runId, {
    startedAtLocal: localTimeString(startedDate),
    authSource: source,
    questions: opts.questions,
    count: records.length,
    baseUrl: opts.baseUrl,
    kbId: opts.kbId,
    topK: opts.topK,
  });

  try {
    // 逐题结果已在循环中落盘，这里只补 summary
    // 列说明只在文件尚无该标记时写入一次，避免每次运行重复堆叠
    let existing = '';
    try {
      existing = fs.readFileSync(summaryPath, 'utf8');
    } catch {
      /* 文件尚未创建 */
    }
    const prefix = existing.includes(LEGEND_VAR) ? '' : summaryLegendMarkdown() + (existing ? '\n' : '');
    fs.appendFileSync(summaryPath, prefix + summaryBlock, 'utf8');
  } catch (e) {
    console.error(`\n写入失败: ${e.message}`);
    process.exit(1);
  }

  console.log('\n' + legendText() + '\n');
  console.log(summaryLines.join('\n'));
  console.log(`\nrun: ${runId}`);
  console.log(`单次结果已写入: ${outPath}`);
  console.log(`汇总表已追加  : ${summaryPath}`);
}

main().catch((e) => {
  console.error(`\n评测中止: ${e.message}`);
  console.error('本次结果未写入文件（已全部撤销）。');
  process.exit(1);
});
