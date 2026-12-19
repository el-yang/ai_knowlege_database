# AI Knowledge Base

一个基于 Spring Boot 的开源 RAG（检索增强生成）知识库应用。它支持上传文档、文本切片、向量检索、连续对话、流式回答、联网搜索以及图片 OCR，并提供可直接使用的 Web 界面。

## 功能

- 用户注册、登录、退出与 Token 鉴权
- 创建和管理知识库
- 上传 PDF、DOCX、TXT 与图片等文件
- PDFBox、Apache POI、Tesseract OCR 文本提取
- 可配置的文本切片（块大小与重叠字符数）
- Ollama `nomic-embed-text` 本地向量化，Redis 缓存向量结果（TTL 7 天）
- PostgreSQL + pgvector 语义检索
- 大模型问答（天翼 AI 开放平台 / OpenRouter，OpenAI 兼容协议）
- NDJSON 流式输出与多轮会话历史
- Tavily 联网搜索（可选）
- Redis 请求限流
- React 18 + Vite 单页前端，构建产物直接打进 Spring Boot 静态资源
- 结构化耗时日志：上传链五段计时、向量缓存命中率、失败阶段定位
- 多阶段 Docker 镜像与 GitHub Actions CI/CD（构建、校验、推送 ACR、SSH 部署）

## 技术栈

| 模块 | 技术 |
| --- | --- |
| 后端 | Java 17、Spring Boot 3.5、Spring MVC |
| 数据访问 | Spring Data JPA、Hibernate |
| 数据库迁移 | Flyway（`src/main/resources/db/migration`） |
| 数据库 | PostgreSQL 16、pgvector |
| 缓存/限流 | Redis 7 |
| 大模型 | 天翼 AI 开放平台 `Xing4.1-Preview` 或 OpenRouter |
| Embedding | Ollama、`nomic-embed-text` |
| 文档解析 | PDFBox、Apache POI、Tess4J |
| 前端 | React 18、TypeScript、Vite 5 |
| 构建 | Maven Wrapper |
| 日志 | Logback（Spring Boot 默认），文件分级 + 按大小/时间滚动 |
| 部署 | Docker 多阶段构建、Docker Compose、Nginx、GitHub Actions、阿里云 ACR |
| 代码检查 | Qodana（`qodana.yaml`） |

## 工作流程

```text
文档上传
  → 文本提取 / OCR
  → 文本切片
  → 逐块查 Redis 向量缓存（命中则直接复用）
  → 未命中的块调用 Ollama 生成向量并回写缓存
  → PostgreSQL/pgvector 保存

用户提问
  → 向量召回相关片段
  → 组合知识片段与对话历史
  → 大模型（TeleAI / OpenRouter）生成回答
  → NDJSON 流式返回前端
```

## 环境要求

- JDK 17 或更高版本
- Docker Desktop（推荐用于 PostgreSQL、Redis 和 Ollama）
- 天翼 AI 开放平台 API Key 或 OpenRouter API Key（二选一）
- Tesseract OCR（仅本机跑 OCR 时需要；Docker 镜像内已包含中英文语言包）
- Tavily API Key（仅联网搜索需要）

## 快速开始

### 1. 克隆项目

```bash
git clone https://github.com/el-yang/ai_knowlege_database.git
cd ai_knowlege_database
```

### 2. 启动基础服务

```bash
docker compose up -d postgres redis ollama
docker exec ai-kb-ollama ollama pull nomic-embed-text
```

Compose 会启动：

- PostgreSQL/pgvector：`localhost:5432`
- Redis：`localhost:6379`
- Ollama：`localhost:11434`

> `compose.yaml` 里还有 `app` 服务（整站容器化）。直接 `docker compose up -d` 会连它一起构建并启动，首次需要先编译前端再打包后端，耗时较长。只想跑基础设施时按上面的写法显式列出服务名；想整站容器化运行见 [部署](#部署)。

### 3. 配置大模型 Key

把 `.env.example` 复制为项目根目录下的 `.env`，至少填入 `OPENROUTER_API_KEY`：

```bash
cp .env.example .env
```

`application.yml` 中已声明 `spring.config.import: optional:file:./.env[.properties]`，Spring Boot 启动时会自动加载根目录的 `.env`，因此**只需填一次，不必每次在终端 export**。该文件已被 `.gitignore` 排除。

优先级：终端环境变量 > `.env` > `application.yml` 中的默认值。需要临时覆盖（例如切换模型）时才用终端变量：

PowerShell：

```powershell
$env:OPENROUTER_MODEL="z-ai/glm-4.5-air"
```

Bash：

```bash
export OPENROUTER_MODEL="z-ai/glm-4.5-air"
```

> 注意 `.env` 的相对路径基于进程工作目录。如果在项目目录之外启动 jar，请改用绝对路径或直接设置环境变量。

### 4. 启动应用

Windows：

```powershell
.\mvnw.cmd spring-boot:run
```

macOS / Linux：

```bash
./mvnw spring-boot:run
```

打开 <http://localhost:8080>。

## 数据库迁移

表结构由 Flyway 管理，脚本位于 `src/main/resources/db/migration`，应用启动时自动按版本执行，执行记录写入 `flyway_schema_history`。`spring.jpa.hibernate.ddl-auto` 已固定为 `validate`，运行时不再执行任何 DDL。

- `V1__baseline_schema.sql`：9 个实体对应的基础表结构（不包含向量列）。
- `V2__add_embedding_columns_and_hnsw_indexes.sql`：安装 `vector` 扩展、为两张切片表添加 `embedding vector(768)` 列，并创建 `vector_cosine_ops` 的 HNSW 索引（`m=16, ef_construction=64`）。
- 存量库（已由旧 `ddl-auto=update` 建表、且没有 `flyway_schema_history`）：`baseline-on-migrate` 会以 `version=1` 打基线并跳过 V1，只补跑 V2，无需手工对齐表结构。
- 全新空库：不触发基线，从 V1 顺序执行。
- 修改表结构时新增 `V<n>__<描述>.sql`（不要修改已执行过的脚本，否则校验和会不匹配）。`CREATE EXTENSION` 需要超级用户权限；若使用受限数据库账号，需由 DBA 预先安装 `vector` 扩展。

## 前端开发

前端位于 `frontend/`，使用 React 18 + TypeScript + Vite 编写，构建产物输出到 `src/main/resources/static`。仓库中已包含最新的构建结果，因此只是运行应用的话不需要安装 Node。

```bash
cd frontend
npm install     # 首次安装依赖
npm run dev     # 开发服务器 http://localhost:5173，/api 自动代理到 8080
npm run build   # 类型检查 + 构建到 src/main/resources/static
```

开发时先启动后端（8080），再启动 Vite（5173），修改代码会热更新。

也可以用 Maven 一次性构建前端（会额外下载独立的 Node 环境）：

```bash
./mvnw -Pfrontend clean package
```

目录结构：

```text
frontend/src
├── api/          # 接口请求、DTO 类型、NDJSON 流式解析
├── auth/         # 登录态 Context（token 校验、登录/退出）
├── components/   # 登录页、侧边栏、消息气泡、输入框
├── hooks/        # useChat：会话、上传、流式问答状态
├── pages/        # ChatPage 页面装配
└── utils/        # 时间格式化、按用户隔离的 localStorage
```

## VS Code 运行

建议安装：

- Extension Pack for Java
- Spring Boot Extension Pack
- Lombok Annotations Support for VS Code

用 VS Code 打开项目根目录，等待 Maven 导入完成，然后运行 `AiKnowledgeBaseApplication.java`，或直接使用上述 Maven 命令。

## 配置项

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LLM_PROVIDER` | 空（自动） | `teleai` / `openrouter`；留空则按已配置的 Key 自动选择，两家都填时优先 TeleAI |
| `TELAI_API_KEY` | 空 | 天翼 AI 开放平台 Key，与 `OPENROUTER_API_KEY` 二选一 |
| `TELAI_MODEL` | `Xing4.1-Preview` | 可选 `Xing4.0-29B-A4B` / `TeleChat3-438B-A24B` / `Xing4.1-Preview`，区分大小写 |
| `TELAI_BASE_URL` | `https://api-maas.teleai.com.cn/v1` | TeleAI 端点（改走私有网关时才需要动） |
| `LLM_DISABLE_THINKING` | `true` | 仅 TeleAI 生效，关闭深度思考 |
| `LLM_MAX_TOKENS` | `800` | 生成上限（TeleAI 下发为 `max_completion_tokens`，含思考 token） |
| `LLM_TEMPERATURE` | `0.2` | 采样温度 |
| `OPENROUTER_API_KEY` | 空 | OpenRouter Key，与 `TELAI_API_KEY` 二选一 |
| `OPENROUTER_MODEL` | `baidu/ernie-5.5-flash-preview:free` | 大模型 slug（写进 `.env` 即可，无需改代码） |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` | OpenRouter 端点 |
| `TAVILY_API_KEY` | 空 | Tavily 联网搜索 Key |
| `DB_URL` | `jdbc:postgresql://localhost:5432/ai_kb` | 数据库地址 |
| `DB_USERNAME` | `postgres` | 数据库用户名 |
| `DB_PASSWORD` | `123456` | 数据库密码 |
| `REDIS_HOST` | `localhost` | Redis 地址 |
| `REDIS_PORT` | `6379` | Redis 端口 |
| `REDIS_DATABASE` | `0` | Redis 库号；向量缓存 `embedding:*` 与限流 `rate_limit:*` 都落在该库 |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Ollama 地址 |
| `OLLAMA_EMBEDDING_MODEL` | `nomic-embed-text` | 向量模型 |
| `TESSERACT_DATA_PATH` | Windows 默认安装路径 | tessdata 路径 |
| `TESSERACT_LANGUAGE` | `chi_sim+eng` | OCR 语言 |
| `RAG_USERNAME` / `RAG_PASSWORD` | 空 | 仅 `scripts/rag-eval.mjs` 使用，用于自动登录换 token |

生产环境请务必修改数据库密码，不要使用默认值。

切片与上传上限在 `application.yml` 中固定（未做成环境变量）：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `upload.chunk-size` | `800` | 单块最大字符数 |
| `upload.chunk-overlap` | `100` | 相邻块重叠字符数，实际步进为 `chunk-size - chunk-overlap` |
| `spring.servlet.multipart.max-file-size` | `20MB` | 单文件上限；Nginx 侧对应 `client_max_body_size 25m` |

> 向量维度固定为 768（`nomic-embed-text` 的输出维度，对应 `vector(768)` 列）。更换维度不同的模型需要新增 Flyway 迁移同时修改列定义，并重新生成全部向量，否则写入报错。
>
> 切片参数决定 chunk 文本内容，而缓存 key 是 `embedding:<model>:<sha256(文本)>`。改动 `chunk-size` / `chunk-overlap` 等同于让既有缓存全部失效，做冷热对照实验期间不要动。

## 模型提供方切换

`LlmService` 支持两个 OpenAI 兼容的 Chat Completions 服务，切换只需改 `.env`，无需改代码：

| provider | 端点 | 说明 |
| --- | --- | --- |
| `teleai` | `https://api-maas.teleai.com.cn/v1/chat/completions` | 天翼 AI 开放平台，Bearer 鉴权；`max_tokens` 已弃用，下发 `max_completion_tokens` |
| `openrouter` | `https://openrouter.ai/api/v1/chat/completions` | 保留原有行为，额外带 `HTTP-Referer` / `X-Title` 归因头 |

选择规则：`LLM_PROVIDER` 显式指定优先；留空时按已配置的 Key 自动判断，`TELAI_API_KEY` 有值即走 TeleAI。启动日志会打印实际生效的组合：

```text
LLM provider=teleai, model=Xing4.1-Preview, endpoint=https://api-maas.teleai.com.cn/v1/chat/completions,
    apiKey=configured (32 chars), thinking=off
```

切到天翼：

```bash
# .env
LLM_PROVIDER=teleai
TELAI_API_KEY=你的Key
TELAI_MODEL=Xing4.1-Preview
```

关键差异（已在代码中处理）：

1. **深度思考**：`Xing4.1-Preview` 默认开启思考并返回 `reasoning_content`，会抢占输出 token 且显著拉长首字延迟。本项目默认下发 `chat_template_kwargs.enable_thinking=false`，需要思考时置 `LLM_DISABLE_THINKING=false`。
2. **输出上限字段**：TeleAI 用 `max_completion_tokens`（含思考 token），OpenRouter 沿用 `max_tokens`。
3. **错误体位置**：TeleAI 网关错误为非流式 JSON（HTTP 401 等），流式出错时以 `data:` 下发 `error` 对象，客户端已做前置判断，不会把它误当正文。
4. **SSE 协议**：纯 `data:` 行，无 `event:` 行，结束标识 `data: [DONE]`，与现有解析器一致。

> 天翼平台另有 Anthropic Messages（`/v1/messages`，`event:`+`data:` 成对）与 Responses（`/v1/responses`）两种协议入口。本项目采用第一种 Chat Completions 格式：它与现有代码结构一致，且三端共用同一批模型与 API Key，后续如需 Anthropic 格式需另写一个解析适配器。

## 主要 API

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| POST | `/api/auth/register` | 注册 |
| POST | `/api/auth/login` | 登录 |
| GET | `/api/auth/me` | 当前用户（token 校验） |
| POST | `/api/auth/logout` | 退出登录（作废 token） |
| POST | `/api/kbs` | 创建知识库 |
| GET | `/api/kbs` | 知识库列表 |
| POST | `/api/files/upload` | 上传文档/图片，并解析、切片、向量化 |
| GET | `/api/documents` | 文档列表（按 `knowledgeBaseId` 过滤） |
| GET | `/api/documents/{documentId}/chunks` | 某文档的全部切片 |
| POST | `/api/vector/build` | 构建向量 |
| GET | `/api/vector/search` | 向量搜索 |
| GET | `/api/rag/ask` | 普通问答 |
| GET | `/api/rag/ask/stream` | NDJSON 流式问答 |
| GET | `/api/sessions` | 会话列表 |
| GET | `/api/sessions/{sessionId}/messages` | 会话历史消息 |
| DELETE | `/api/sessions/{sessionId}` | 删除会话 |
| GET | `/api/web-search/search` | 联网搜索 |

需要登录的请求使用：

```http
Authorization: Bearer <token>
```

流式接口返回每行一个 JSON 对象，事件类型依次可能为 `sessionId`、`delta`、`sources`、`error` 和 `done`。

## 日志与可观测性

### 输出位置

由 `src/main/resources/logback-spring.xml` 定义，控制台 + 两个文件：

| 目标 | 级别 | 用途 |
| --- | --- | --- |
| 控制台 | 同上（跟随 logger 级别） | 本地开发 |
| `logs/app.log` | INFO 及以上 | 生产关注项：请求汇总、异常、启动信息 |
| `logs/debug.log` | DEBUG 及以上 | 排障；`debug.log` 是 `app.log` 的超集 |

滚动策略为 `SizeAndTimeBasedRollingPolicy`：单文件 10MB、保留 7 天、每个 appender 总量上限 200MB，并在启动时清理历史归档（`cleanHistoryOnStart`）。归档文件名形如 `app.2026-12-12.0.log.gz`，`logs/` 目录已同时加入 `.gitignore` 与 `.dockerignore`，归档不会进仓库也不会进镜像。

日志目录默认是工作目录下的 `logs/`，可用环境变量 `LOG_DIR` 覆盖（容器内可指向挂载卷，便于日志持久化）。

### 级别策略

`root` 保持 INFO，只把 `org.aiknowledgebase` 调到 DEBUG。不要为了看得更多把 `root` 设成 DEBUG，原因有三：

1. **会打印用户文档原文**。Hibernate 的 `org.hibernate.orm.jdbc.bind` 在 DEBUG 下输出每个绑定参数，而向量化写库时绑定的是切片正文与向量字面量 —— 整段用户文本会进日志文件。
2. **噪声挤占 200MB 上限**。Tomcat、Lettuce、HikariCP、PDFBox 的 DEBUG 会淹没真正的 INFO 汇总；总量上限是硬上限，滚动会把有用信息提前淘汰。
3. **干扰耗时测量本身**。文件 appender 默认同步写，这些写入落在业务线程上，会把你要观察的耗时数据顶上去。

需要看 SQL 时按单个 logger 临时放开（`logback-spring.xml` 末尾有注释示例），**不要**放开 `jdbc.bind`。`application.yml` 里的 `show-sql` 已移除：它等价于把 `org.hibernate.SQL` 开到 DEBUG，在 root=INFO 下本就不会输出。

### 上传耗时汇总行

每次上传成功输出一行 Key-Value（INFO，落在 `app.log`），不含文档内容，只有长度与计数：

```text
event=upload_done fileId=20 type=pdf size=190711 chunks=80 totalMs=9192
  saveInfoMs=2 extractMs=93 splitMs=0 saveChunksMs=135 embeddingMs=8960
  embedCalls=80 cacheHits=0 embedMs=8820 missEmbedMs=8820 dbUpdateMs=136 avgEmbedMs=110.25 avgMissMs=110.25
```

（文件里是同一行，此处折行仅为阅读。上面这行的意思是：80 个切片全部未命中缓存，单次回源约 110ms。）

| 字段 | 含义 |
| --- | --- |
| `totalMs` | 五段累计耗时（StopWatch 口径，不含成功状态的最终回写与响应组装） |
| `saveInfoMs` / `extractMs` / `splitMs` / `saveChunksMs` / `embeddingMs` | 五段耗时。`extractMs` 含文本归一化 |
| `embedCalls` | 本次调用的向量化次数（等于 chunk 数） |
| `cacheHits` | 其中命中 Redis 缓存的次数 |
| `embedMs` | 向量化累计耗时（命中 + 回源） |
| `missEmbedMs` | 仅未命中部分的累计耗时 |
| `dbUpdateMs` | 向量序列化 + `UPDATE` 写库累计耗时 |
| `avgEmbedMs` | `embedMs / embedCalls`；命中率高时会被拉低 |
| `avgMissMs` | `missEmbedMs / (embedCalls - cacheHits)`，即 Ollama 单次延迟基线；全部命中时无样本，输出 `0.00` |

失败时输出：

```text
event=upload_failed stage=extract fileId=13 elapsedMs=53 errType=RuntimeException msg=文件解析失败：...
```

`stage` 取失败发生的那一段，用于快速定位是抽取、切片还是向量化出问题。

### 聚合示例

按文件比较冷/热缓存（PowerShell）：

```powershell
Select-String -Path .\logs\app.log -Pattern 'event=upload_done' | ForEach-Object {
    $kv = @{}
    [regex]::Matches($_.Line, '(\w+)=(\S+)') | ForEach-Object { $kv[$_.Groups[1].Value] = $_.Groups[2].Value }
    [pscustomobject]@{ fileId = $kv.fileId; chunks = [int]$kv.chunks; calls = [int]$kv.embedCalls
                       hits = [int]$kv.cacheHits; avgMissMs = $kv.avgMissMs; totalMs = $kv.totalMs }
} | Format-Table -AutoSize
```

全站命中率（Bash）：

```bash
grep 'event=upload_done' logs/app.log \
| awk '{c=0;h=0;for(i=1;i<=NF;i++){if($i~/^embedCalls=/){split($i,a,"=");c+=a[2]}
        if($i~/^cacheHits=/){split($i,b,"=");h+=b[2]}}}
       END{printf "chunks=%d hits=%d rate=%.1f%%\n",c,h,(c?100*h/c:0)}'
```

> 应用跑在容器里时日志在容器内 `/app/logs/`，用 `docker exec ai-kb-app grep 'event=upload_done' /app/logs/app.log` 查看，宿主机的 `logs/` 目录是空的。

## 辅助脚本

### RAG 评测脚本

`scripts/rag-eval.mjs` 需要登录 token。为避免每次手工复制，在 `.env` 里填写一次评测账号：

```bash
RAG_USERNAME=你的用户名
RAG_PASSWORD=你的密码
```

之后直接运行即可，脚本会按 `RAG_TOKEN` 环境变量 → `.cache/rag-token.json` 缓存 → 账号密码自动登录 的顺序取 token，并在 token 失效时自动重新登录：

```bash
node scripts/rag-eval.mjs
node scripts/rag-eval.mjs --kb-id 1 --top-k 3
```

> 服务端 token 有效期 7 天，且同一账号重新登录会让旧 token 作废；脚本启动时会调用 `/api/auth/me` 预检并自动续期。评测集在 `eval/questions.json`。

### 上传缓存冷热对照实验

`scripts/upload-cache-experiment.ps1` 用同一个文件连传两次，对比「Redis 无向量缓存」与「全部命中」两种状态。默认被测文件是 `scripts/mapreduce-osdi04.pdf`（190KB，约 80 个切片）：PDF 抽取结果是确定性的，同一文件必然得到同一批切片与同一批 SHA-256，因此**冷热的唯一变量就是 Redis 里有没有对应的 `embedding:*` key**。

```powershell
$env:TOKEN = '<登录返回的 token>'
.\scripts\upload-cache-experiment.cmd                # 清缓存跑冷 → 再跑热，自动对比
.\scripts\upload-cache-experiment.cmd -Mode Cold     # 只观察未命中
.\scripts\upload-cache-experiment.cmd -Mode Hot      # 只观察命中（也可用于部分命中验证）
```

- `.cmd` 包装器以进程级 `Bypass` 策略启动脚本，不受本机执行策略拦截；直接跑 `.ps1` 需要先 `Set-ExecutionPolicy` 或 `Unblock-File`。
- 可用参数：`-Token`、`-KbId`（默认 1）、`-BaseUrl`、`-File`、`-LogFile`、`-Mode`、`-RedisContainer`。
- 脚本先调 `/api/auth/me` 校验 token，**校验失败不会清理任何缓存**；清理只针对 `embedding:*` 前缀，不使用 `FLUSHDB`。
- WSL / CI 环境可用 Bash 版：`TOKEN=<token> ./scripts/upload-cache-experiment.sh <file>`。

判定标准（三个字段互相印证，避免只看 `cacheHits`）：

| 场景 | `cacheHits` | `missEmbedMs` | `avgMissMs` |
| --- | --- | --- | --- |
| 全部未命中 | `0` | 等于 `embedMs` | 约等于 Ollama 单次延迟 |
| 全部命中 | 等于 `embedCalls` | `0` | `0.00` |
| 部分命中 | 介于两者之间 | 大于 0 | 仅统计未命中的均值 |

> 首次回源若包含 Ollama 模型冷加载，`avgMissMs` 会明显偏大。正式测量前先预热一次（先传一个小文件），再清缓存开始计数。

## 测试

确保 PostgreSQL 和 Redis 已运行：

```bash
./mvnw test
```

Windows：

```powershell
.\mvnw.cmd test
```

`AiKnowledgeBaseApplicationTests.contextLoads()` 目前标记为 `@Disabled`（依赖外部 PostgreSQL / Redis，计划改用 Testcontainers 后恢复）。CI 中的 backend job 会起一个 postgres service 再执行 `./mvnw -B test`，因此流水线能覆盖到集成层。

## 部署

### 镜像

`Dockerfile` 为三阶段构建：

1. `node:20` —— `npm ci` + `npm run build`，产出 `src/main/resources/static`
2. `maven:3.9-eclipse-temurin-17` —— 打包 jar（跳过测试），并用阶段 1 的产物覆盖静态目录
3. `eclipse-temurin:17-jre-jammy` —— 运行时。安装 `tesseract-ocr` 与中英文语言包、软链 `/opt/tessdata`、创建非 root 用户、时区 `Asia/Shanghai`、`JAVA_OPTS` 按容器内存上限算堆、`HEALTHCHECK` 轮询 `GET /`

本地构建并整站运行：

```bash
docker compose up -d --build
```

应用监听 `localhost:8080`，同网络的 postgres / redis / ollama 由服务名互相解析（`compose.yaml` 已覆盖 `.env` 里宿主机视角的地址）。

### 生产编排

`compose.prod.yaml` 与本地编排的差异：

- `app` 使用 ACR 中的镜像（`${ACR_REGISTRY}/${ACR_NAMESPACE}/ai-knowledge-base:${IMAGE_TAG}`），不在服务器上构建
- postgres / redis / ollama 一律不向宿主机暴露端口
- `app` 只绑 `127.0.0.1:8080`，外部流量必须经 Nginx
- 容器日志按 `10m × 3` 轮转，避免小磁盘被 json-file 写满
- 应用自身的 `app.log` / `debug.log` 挂在具名卷 `app-logs` 上，重建容器不丢历史，便于对比部署前后的上传耗时
- `stop_grace_period: 30s`，给进行中的 NDJSON 流留出优雅停机时间

服务器上只需准备 `/opt/ai-knowledge-base/.env`（真实密钥，不进 Git），编排文件由流水线同步。

### 反向代理与证书

`deploy/nginx/ai-knowledge-base.conf` 是可直接使用的站点配置，关键点：

- 80 端口只保留 ACME 校验路径，其余 301 到 HTTPS
- `/api/rag/ask/stream` 单独关闭 `proxy_buffering` / `gzip`，否则「逐字输出」会变成「等十几秒整段吐出」；读超时 300s 与后端异步超时对齐
- `/api/files/upload` 关闭 `proxy_request_buffering`，大文件直接流给后端
- `client_max_body_size 25m`，对应应用侧 20MB 的 multipart 上限
- `/assets/` 长缓存，`index.html` 每次回源校验

首次上线顺序（顺序错了 Nginx 会因证书文件不存在而起不来）：先只启用 80 端口块 → `certbot certonly --webroot -w /var/www/certbot -d kb.example.com` → 取消 443 块注释 → `nginx -t && systemctl reload nginx`。

### CI / CD

| 工作流 | 触发 | 内容 |
| --- | --- | --- |
| `ci.yml` | push 到 `main`、PR 到 `main` | `backend`（postgres service + `./mvnw -B test`）、`frontend`（`npm ci` + `npm run build`）、`docker-verify`（仅 PR，构建镜像不推送，验证多阶段 COPY/依赖） |
| `cd.yml` | `ci.yml` 在 `main` 上成功后自动触发；也支持手动 `workflow_dispatch`（可填 commit SHA 回滚） | `publish`（构建并推送 ACR，双标签 `sha` + `latest`）→ `deploy`（scp 暂存 `compose.prod.yaml`、SSH 登录 ACR、`pull app`、`up -d`、轮询健康状态最多 90s、**失败自动回滚**、清理 7 天前的旧镜像） |

部署所需仓库 Secrets：

| Secret | 用途 |
| --- | --- |
| `ACR_REGISTRY` | 镜像仓库域名，如 `registry.cn-hangzhou.aliyuncs.com` |
| `ACR_NAMESPACE` | ACR 命名空间 |
| `ACR_USERNAME` / `ACR_PASSWORD` | ACR 登录凭据 |
| `DEPLOY_HOST` / `DEPLOY_PORT` / `DEPLOY_USER` | 部署目标服务器 |
| `DEPLOY_SSH_KEY` | 部署用私钥 |

`deploy` job 绑定 `production` Environment，可在仓库设置里加人工审批或限定分支。

**部署失败会自动回滚**：`up -d` 是就地替换，旧容器在健康检查之前就被删除，所以只报错不处理的话，流水线变红而线上停在坏版本上（表现为域名 502）。因此部署脚本在替换容器前记下上一个镜像 tag 与编排副本，健康检查 90s 不通过时重新 `up -d` 回旧版本并再次校验，然后才以非零退出码结束 —— **失败代价是"部署失败"，不再是"服务中断"**。

手动回滚：Actions 里跑一次 `CD`，`sha` 填目标提交。

代码质量检查由 JetBrains Qodana 承载，配置见 `qodana.yaml`（`qodana.starter` 档）。

## 常见问题

### 上传返回 413

Nginx 的 `client_max_body_size` 小于文件大小，或应用侧 `max-file-size`（20MB）被超过。前者的请求根本到不了后端，浏览器控制台只能看到 413。

### OpenRouter 返回模型 404

免费模型 slug 可能下线。设置一个当前可用的模型：

```powershell
$env:OPENROUTER_MODEL="z-ai/glm-4.5-air"
```

### 流式调用出现 `RST_STREAM: Protocol error`

项目的流式 OpenRouter 客户端已固定使用 HTTP/1.1，以规避部分上游节点重置 HTTP/2 SSE 流的问题。请确认使用的是最新代码并重启应用。

### 无法连接 PostgreSQL 或 Redis

```bash
docker compose ps
docker compose logs postgres
docker compose logs redis
```

### 找不到 `logs/app.log`

确认应用是从项目根目录启动的（日志目录相对于工作目录）。容器内路径为 `/app/logs/`。

### 上传很慢，但不知道慢在哪

先看 `app.log` 里的 `event=upload_done`：`extractMs` 大是解析/OCR 慢，`embeddingMs` 大是向量化慢，`dbUpdateMs` 大是写库慢。若 `cacheHits=0`，用上面的冷热对照脚本确认是不是缓存未命中；`embedMs` 与 `missEmbedMs` 相等即说明完全没有命中。

### Ollama 没有 Embedding 模型

```bash
docker exec ai-kb-ollama ollama pull nomic-embed-text
```

### OCR 无法识别中文

本机运行时确认 `TESSERACT_DATA_PATH` 下存在 `chi_sim.traineddata` 和 `eng.traineddata`；容器内已自带，对应 `/opt/tessdata`。

## 安全说明

- 不要把 API Key、Token、数据库生产密码提交到 Git。
- `.env`、`logs/`、本地 `src/main/java/apikey.txt` 已被 `.gitignore` 排除。
- 日志只记录长度、计数与耗时，不记录文档原文与向量内容。
- Web UI 当前把登录 Token 保存在浏览器 `localStorage`，部署到公网前应启用 HTTPS，并评估改用安全 Cookie。
- 默认配置面向本地开发；公网部署前应增加 CORS、CSRF、访问控制、审计与反向代理限流。

## 项目结构

```text
src/main/java/org/aiknowledgebase
├── config       # Spring MVC / 异步超时配置
├── controller   # REST API
├── dto          # 请求和响应对象
├── entity       # JPA 实体
├── repository   # 数据访问
└── service      # RAG、LLM、向量、文档、鉴权、限流等服务

src/main/resources
├── application.yml
├── db/migration/        # Flyway 迁移脚本（V1 baseline、V2 pgvector 列与 HNSW 索引）
├── logback-spring.xml   # 控制台 + logs/app.log(INFO) + logs/debug.log(DEBUG)
└── static/              # 前端构建产物（index.html + assets）

frontend/            # React 18 + TS 源码，构建产物输出到 src/main/resources/static
scripts/             # rag-eval.mjs、upload-cache-experiment.*（含示例 PDF）
deploy/nginx/        # 生产反向代理配置
.github/workflows/   # ci.yml（校验）、cd.yml（构建推送 + SSH 部署）
Dockerfile           # 三阶段镜像：前端构建 → 后端打包 → JRE 运行时
compose.yaml         # 本地开发编排（基础设施 + 可选 app）
compose.prod.yaml    # 生产编排（ACR 镜像、仅回环暴露）
```

## 贡献

欢迎提交 Issue 和 Pull Request：

1. Fork 本仓库。
2. 创建功能分支：`git switch -c feature/your-feature`。
3. 提交修改并补充测试。
4. 推送分支并创建 Pull Request。

提交前请运行 `./mvnw test`，不要提交任何真实凭据或用户数据。PR 会自动触发 CI（后端测试、前端构建、镜像构建校验），合并进 `main` 后由 CD 自动部署。

## License

本项目采用 [MIT License](LICENSE)。
