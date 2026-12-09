# AI Knowledge Base

一个基于 Spring Boot 的开源 RAG（检索增强生成）知识库应用。它支持上传文档、文本切片、向量检索、连续对话、流式回答、联网搜索以及图片 OCR，并提供可直接使用的 Web 界面。

## 功能

- 用户注册、登录、退出与 Token 鉴权
- 创建和管理知识库
- 上传 PDF、DOCX、TXT 与图片等文件
- PDFBox、Apache POI、Tesseract OCR 文本提取
- Ollama `nomic-embed-text` 本地向量化
- PostgreSQL + pgvector 语义检索
- 大模型问答（天翼 AI 开放平台 / OpenRouter，OpenAI 兼容协议）
- NDJSON 流式输出与多轮会话历史
- Tavily 联网搜索（可选）
- Redis 请求限流
- React 18 + Vite 单页前端，构建产物直接打进 Spring Boot 静态资源

## 技术栈

| 模块 | 技术 |
| --- | --- |
| 后端 | Java 17、Spring Boot 3.5、Spring MVC |
| 数据访问 | Spring Data JPA、Hibernate |
| 数据库 | PostgreSQL 16、pgvector |
| 缓存/限流 | Redis 7 |
| 大模型 | 天翼 AI 开放平台 `Xing4.1-Preview` 或 OpenRouter |
| Embedding | Ollama、`nomic-embed-text` |
| 文档解析 | PDFBox、Apache POI、Tess4J |
| 前端 | React 18、TypeScript、Vite 5 |
| 构建 | Maven Wrapper |

## 工作流程

```text
文档上传
  → 文本提取 / OCR
  → 文本切片
  → Ollama 生成向量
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
- Tesseract OCR（仅图片 OCR 需要）
- Tavily API Key（仅联网搜索需要）

## 快速开始

### 1. 克隆项目

```bash
git clone https://github.com/89few/ai-knowledge-base.git
cd ai-knowledge-base
```

### 2. 启动基础服务

```bash
docker compose up -d
docker exec ai-kb-ollama ollama pull nomic-embed-text
```

Compose 会启动：

- PostgreSQL/pgvector：`localhost:5432`
- Redis：`localhost:6379`
- Ollama：`localhost:11434`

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
| `LLM_DISABLE_THINKING` | `true` | 仅 TeleAI 生效，关闭深度思考 |
| `LLM_MAX_TOKENS` | `800` | 生成上限（TeleAI 下发为 `max_completion_tokens`，含思考 token） |
| `LLM_TEMPERATURE` | `0.2` | 采样温度 |
| `OPENROUTER_API_KEY` | 空 | OpenRouter Key，与 `TELAI_API_KEY` 二选一 |
| `OPENROUTER_MODEL` | `baidu/ernie-5.5-flash-preview:free` | 大模型 slug（写进 `.env` 即可，无需改代码） |
| `TAVILY_API_KEY` | 空 | Tavily 联网搜索 Key |
| `DB_URL` | `jdbc:postgresql://localhost:5432/ai_kb` | 数据库地址 |
| `DB_USERNAME` | `postgres` | 数据库用户名 |
| `DB_PASSWORD` | `123456` | 数据库密码 |
| `REDIS_HOST` | `localhost` | Redis 地址 |
| `REDIS_PORT` | `6379` | Redis 端口 |
| `OLLAMA_BASE_URL` | `http://localhost:11434` | Ollama 地址 |
| `OLLAMA_EMBEDDING_MODEL` | `nomic-embed-text` | 向量模型 |
| `TESSERACT_DATA_PATH` | Windows 默认安装路径 | tessdata 路径 |
| `TESSERACT_LANGUAGE` | `chi_sim+eng` | OCR 语言 |

生产环境请务必修改数据库密码，不要使用默认值。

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

| 方法 | 路径                       | 用途 |
| --- |--------------------------| --- |
| POST | `/api/auth/register`     | 注册 |
| POST | `/api/auth/login`        | 登录 |
| GET | `/api/auth/me`           | 当前用户 |
| POST | `/api/kbs`               | 创建知识库 |
| GET | `/api/kbs`               | 知识库列表 |
| POST | `/api/files/upload`      | 上传知识库文档 |
| GET | `/api/files`             | 文档列表 |
| POST | `/api/vector/build`      | 构建向量 |
| GET | `/api/vector/search`     | 向量搜索 |
| GET | `/api/rag/ask`           | 普通问答 |
| GET | `/api/rag/ask/stream`    | NDJSON 流式问答 |
| GET | `/api/sessions`          | 会话列表 |
| GET | `/api/web-search/search` | 联网搜索 |

需要登录的请求使用：

```http
Authorization: Bearer <token>
```

流式接口返回每行一个 JSON 对象，事件类型依次可能为 `sessionId`、`delta`、`sources`、`error` 和 `done`。

## 测试

确保 PostgreSQL 和 Redis 已运行：

```bash
./mvnw test
```

Windows：

```powershell
.\mvnw.cmd test
```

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

> 服务端 token 有效期 7 天，且同一账号重新登录会让旧 token 作废；脚本启动时会调用 `/api/auth/me` 预检并自动续期。

## 常见问题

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

### Ollama 没有 Embedding 模型

```bash
docker exec ai-kb-ollama ollama pull nomic-embed-text
```

### OCR 无法识别中文

确认 `TESSERACT_DATA_PATH` 下存在 `chi_sim.traineddata` 和 `eng.traineddata`。

## 安全说明

- 不要把 API Key、Token、数据库生产密码提交到 Git。
- `.env`、日志和本地 `apikey.txt` 已被 `.gitignore` 排除。
- Web UI 当前把登录 Token 保存在浏览器 `localStorage`，部署到公网前应启用 HTTPS，并评估改用安全 Cookie。
- 默认配置面向本地开发；公网部署前应增加 CORS、CSRF、访问控制、审计与反向代理限流。

## 项目结构

```text
src/main/java/org/aiknowledgebase
├── config       # Spring MVC 配置
├── controller   # REST API
├── dto          # 请求和响应对象
├── entity       # JPA 实体
├── repository   # 数据访问
└── service      # RAG、LLM、向量、文档、鉴权等服务

src/main/resources
├── application.yml
└── static/index.html
```

## 贡献

欢迎提交 Issue 和 Pull Request：

1. Fork 本仓库。
2. 创建功能分支：`git switch -c feature/your-feature`。
3. 提交修改并补充测试。
4. 推送分支并创建 Pull Request。

提交前请运行 `./mvnw test`，不要提交任何真实凭据或用户数据。

## License

本项目采用 [MIT License](LICENSE)。
