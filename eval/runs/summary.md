# RAG 评测汇总

<!-- legend-v1 -->

## 列说明

| 列 | 含义 |
| --- | --- |
| `type` | 题型：A 文档内事实 / B 跨段总结 / C 文档外应拒答 / D 闲聊常识；ALL 为全量 |
| `n` | 该组题目数，含失败题 |
| `hit@3` | expect_keywords 任一命中 sources 前 3 条正文的题数 ÷ 参与判定题数。分母只含 A/B 且关键词非空的题，C/D 与失败题不进分母 |
| `MRR` | Σ(1 / 最佳命中名次) ÷ 参与判定题数。1.00 表示每题都在第 1 条命中，0.50 相当于平均第 2 条 |
| `TTFT p50` | 首字延迟中位数：请求发出 → 首个 delta 事件到达（含连接建立与首字节，即用户感知延迟） |
| `p90` | 首字延迟 90 分位，反映长尾 |
| `mean` | 首字延迟算术平均 |
| `refusal` | 拒答正确题数 / 已判定题数，仅 C 类；- 表示不适用 |

### 表下附加行

| 行 | 含义 |
| --- | --- |
| `failed` | 状态非 ok 的题数（network_error / timeout / stalled / stream_error / rate_limited / degraded / http_xxx / error），不计入任何指标分母 |
| `rate_limited` | 收到 429 的题数，是 failed 的子集；默认不重试，该题直接记为失败 |
| `degraded` | 上游降级提示（如「调用次数已达上限，请稍后再试」）的题数，是 failed 的子集；这类响应不是模型作答 |
| `miss` | hit@3 未命中的题号 |
| `no-sources` | A/B 类中 sources 为空的题号，说明检索未返回任何片段，hit@3 必然为 0 |
| `refusal-fail` | 拒答判定失败的题号（缺拒答措辞，或 answer 中出现幻觉词） |
| `D 类 sources 非空` | 闲聊题仍返回检索内容的题号 |

> 口径要点：hit@3 与 MRR 的分母是**参与判定的题数**（A/B 且 `expect_keywords` 非空），不是题组总数。C/D 类与失败题既不进分母，也不记为 miss。每次运行追加一个 `## run` 区块，纵向对比即可看回归。

## run r-20261209-121629350

题库 `eval/questions.json`（20 题） · http://localhost:8080 · kbId=1 · topK=3
时间 2026-12-09 12:16:29 · 认证 环境变量 RAG_TOKEN

```text
type   n    hit@3    MRR     TTFT p50  p90       mean     refusal
A      8    12.5%    0.13    1149ms    2315ms    1318ms   -
B      4    0.0%     0.00    1092ms    1280ms    1084ms   -
C      4    -        -       1095ms    10356ms   3492ms   0/4
D      4    -        -       960ms     1288ms    1068ms   -
ALL    20   8.3%     0.08    1129ms    1424ms    1656ms   -

failed: 0    rate_limited: 0    degraded: 0
miss: A01, A02, A03, A04, A05, A06, A08, B01, B02, B03, B04
no-sources: A01, A02, A03, A04, A05, A06, A08, B01, B02, B03, B04
refusal-fail: C01, C02, C03, C04
```

