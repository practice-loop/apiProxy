# Relay · OpenAI-compatible Multi-upstream Gateway

Relay 对外提供 **Chat Completions、Responses、Anthropic Messages** 接口，支持三种协议的上游转换与 Raw 透传。控制台统一管理渠道凭据、自动模型发现、模型别名、权重、客户端密钥和请求统计。项目采用 Node.js 22.13+、内置 SQLite，无第三方 npm 运行时依赖。

## Railway 部署

一键部署使用 Railway 模板：模板包含服务、512 MB 持久化卷、`/healthz` 健康检查和公网域名，点一次 **Deploy** 后直接得到 `https://[Railway 域名]/admin`，初始账户 `admin / 123456`。

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/[模板代码])

模板发布前该按钮不可用。仓库自带的 Docker 入口：

- 构建：根目录 `Dockerfile`，Railway 自动检测，Node.js 24。
- 网络：`HOST=0.0.0.0`，监听 Railway 注入的 `PORT`，健康检查 `/healthz`。
- 数据：卷挂载 `/app/data`，`DATABASE_PATH=/app/data/gateway.db`，单副本。
- 变量：全部可选。`ADMIN_API_KEY` 只用于首次初始化密码；`PROXY_API_KEY`、`MASTER_KEY` 留空时分别使用控制台创建的密钥和卷内自动生成的主密钥。镜像以 root 启动，入口脚本修正卷属主后切到 `node` 运行。

Railway 的 GitHub 直部署不会自动挂卷或生成域名，需要在面板点三次；完整步骤、模板创建方法、卷权限和验收见 [Railway 部署指南](docs/railway.md)。重新部署后数据消失、渠道无法解密见 [排查步骤](docs/railway.md#重新部署后数据消失)。[基础设施定义](.railway/railway.ts) 供 `railway config apply` 使用，不参与自动构建。

## 快速启动

```sh
cp .env.example .env
```

初始管理员账户为 `admin`，密码为 `123456`；`PROXY_API_KEY` 可留空，客户端改用控制台创建的密钥。启动：

```sh
npm test
npm start
```

打开 `http://127.0.0.1:8787/admin`，使用 `admin / 123456` 登录，在“上游渠道”创建渠道，保存后会自动拉取上游模型列表，再点“选择导入”或“导入全部”把它生成为模型路由别名。“单模型别名映射”和“多渠道最快路由”分别配置；最快路由在同一公开别名下组合多个渠道成员。创建访问密钥时选择路由方式，每把密钥只访问该模式下启用的公开模型，之后可在密钥列表切换模式；每次操作创建一把密钥。也可选用 `PROXY_API_KEY`。OpenAI SDK 的 Base URL 为 `http://127.0.0.1:8787/v1`。

上游凭据加密密钥 `MASTER_KEY` 可以是**任意非空字符串**（1 个字符也行，例如 `314452`）：64 位十六进制按原始 AES-256 密钥使用，其他长度走 scrypt 派生出 256 位密钥，两者都加密为 AES-256-GCM。留空时首次使用会自动生成并保存到 `${DATABASE_PATH}.master-key`（默认 `data/gateway.db.master-key`）。首尾空白和成对引号会被去掉。数据库、此密钥文件及 SQLite WAL 应一同纳入受控持久化备份；更换 `MASTER_KEY` 后旧凭据将无法解密，控制台重新保存一次上游 API key 即可。Docker Compose 的 `gateway-data` volume 保存数据库与密钥文件。

### 端口被占用

网关打印处理指引并以退出码 1 结束，不再输出未捕获异常堆栈：

```text
Port 8787 on 127.0.0.1 is already in use. Stop the process holding it or start with a free PORT.
Windows: netstat -ano | findstr :8787  then  taskkill /PID <pid> /F
macOS/Linux: lsof -i :8787  then  kill <pid>
```

常见原因是上一次 `npm start` 只结束了 npm 外壳，`node src/server.js` 子进程仍在监听。查找并结束：

```powershell
netstat -ano | findstr :8787
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter 'ProcessId=<pid>' | Select-Object ProcessId,CommandLine"
taskkill /PID <pid> /F
```

或临时换端口：`PORT=8788 npm start`；PowerShell 用 `$env:PORT=8788; npm start`。

## 控制台

- **视觉主题**：深色靛蓝渐层、玻璃质感面板、青紫数据图表、状态光效与轻量入场动画；支持窄屏布局、键盘焦点与减少动态效果设置。
- **总览**：24 小时逐小时趋势、成功率、平均耗时、状态分类、渠道/模型排行、输入/输出 token 和分页请求日志；登录后自动加载数据，并每 15 秒同步当前页面，切回浏览器标签时补刷新。
- **上游渠道**：选择协议、base URL、API key 和启用状态；Responses、OpenAI、Anthropic 自动识别并补齐末尾 `/v1`，Raw 保留输入路径；key 使用 AES-256-GCM 加密保存，管理界面不回显。
- **客户端指纹伪装**：每渠道可选 Codex / Claude Code / Cursor / Cline / pi 等 19 种档位，或透传当前客户端；同步伪装 TLS 与 HTTP/2 握手特征。
- **仅路由别名对外**：`/v1/models` 只列出模型路由中启用的公开别名，`POST /v1/chat/completions`、`/v1/responses`、`/v1/messages` 也只接受别名。上游模型原名（含新添加渠道后发现的模型）不会出现在客户端列表，按原名调用返回 403，新增渠道也不会自动扩大接口可见范围。
- **模型自动发现**：保存渠道后自动请求上游 `/models`（Anthropic 走 `/v1/models`）并缓存，作为“选择导入/导入全部”的候选清单；发现结果本身不对外暴露，也不参与路由。
- **一键导入（可选）**：用“导入全部”或“选择导入”把上游模型批量生成为显式路由；“公开模型名前缀”留空时别名就等于上游模型 ID。上游没有 `/models` 时，在渠道表单的“模型列表”里粘贴 ID（逗号或换行分隔）批量生成。
- **模型路由**：将公开模型别名映射到 provider 的上游模型 ID，配置 1–1000 权重；支持分页、搜索、批量启用、停用和删除。
- **访问密钥**：每次填写名称并选择“单模型别名映射”或“多渠道最快路由”，生成一把 `gw_...` key；客户端模型列表和请求按密钥模式隔离。密钥可在列表中切换模式；该模式下新增启用路由后即时生效。支持重复复制，旧密钥首次复制时自动换发并使旧 token 失效；删除后立即失效并从列表移除。
- **请求记录**：保留 request ID、公开模型、provider、HTTP 状态、耗时和 token 统计，不记 prompt 或密钥；默认滚动保留 30 天，支持按三字符以上内容快速检索。
- **管理设置**：修改至少 6 位的管理员密码；导出/合并导入渠道、单模型路由与多渠道最快路由 JSON。导出文件不含 API Key；导入时匹配现有渠道会沿用本机密钥，新渠道可在 JSON 中填 `api_key`。不导入客户端访问密钥。
- **自适应字段与脱敏**：同协议保留原生字段，跨协议映射兼容参数；渠道表单仅保留自动脱敏开关，并支持行内启停。

## 客户端指纹伪装（绕过上游客户端白名单）

部分上游只允许特定编程客户端（Codex、Claude Code、Cursor、Cline、pi 等）访问，按 `User-Agent`、`originator`、`anthropic-beta`、`x-app` 等请求头以及 TLS/HTTP2 握手特征判定。网关按渠道配置伪装这些特征：

- 渠道表单“客户端指纹伪装”下拉：`auto` / `passthrough` / `codex` / `claude-code` / `opencode` / `zcode` / `deepseek` / `hermes` / `minis` / `workbuddy` / `cursor` / `pi` / `qoder` / `kilo` / `cline` / `roo` / `trae` / `copilot` / `grok` / `chrome` / `node`。
- `auto`（默认）：透传入站请求的 UA、`originator`、`version`、`session_id`、`x-stainless-*`、`anthropic-beta`、`anthropic-version`、`x-app`、`x-client-name` 等白名单头；客户端没带 UA 时回落到 Codex 指纹。
- 固定档位：写入该客户端的 UA 版本号与配套头，例如 `claude-code` 会发 `user-agent: claude-cli/<当前版本> (external, cli)`、`x-app: cli`、`anthropic-version: 2023-06-01`、`anthropic-beta: claude-code-20250219,oauth-2025-04-20,...`。
- TLS/HTTP2：按档位设置 TLS 版本、密码套件顺序、曲线、签名算法、ALPN 与 HTTP/2 SETTINGS（`headerTableSize`、`initialWindowSize`、`maxHeaderListSize` 等）；上游请求走 `node:http2`（ALPN 协商失败自动回落 HTTP/1.1），保持头部插入顺序。
- “附加请求头（JSON）”最后覆盖写入，用于补充上游额外要求的头。

实现位于 `src/fingerprint.js`（档位表与头部合并）、`src/transport.js`（HTTP/2/1.1 客户端与 TLS 参数）。`authorization` / `x-api-key` 始终替换为渠道凭据，不会透传客户端凭据；`accept` 不会被客户端的 `*/*` 覆盖，避免破坏 SSE。

验证方式（本地假上游记录头部）：`claude-code` 档位发出 `x-app: cli` 与 `anthropic-beta`；`auto` 档位原样转出客户端 UA。

## 客户端版本手动同步

“管理设置 → 客户端版本同步”提供“立即检查并同步”按钮、版本来源与最近查询结果。只有管理员点击按钮时，网关才访问发行源；服务启动不会自动检查。

- 清单为 11 个客户端配置了 npm、GitHub Releases、Visual Studio Marketplace 或 Chrome Stable 发行源。其余 7 个客户端保留原配置，界面标注“来源待核实”。
- 忽略预发布版本，阻止降级，单个来源查询失败时保留该客户端旧版本。同一进程内重复点击会合并为一次检查。
- 发现版本变化后，先在隔离 Node 子进程运行指纹回归；通过后原子保存并热加载，后续请求立即生效，无需重启网关。
- 当前版本与最近结果保存在 `${DATABASE_PATH}` 同目录的 `fingerprint-sync.json`；发行源清单为 `src/fingerprint-versions.json`。
- `FINGERPRINT_CODEX_VERSION` 等环境变量可固定单个版本；控制台会显示有效版本。
- 同步仅更新 HTTP 头中的版本标识，不安装客户端软件，也不改动 TLS/HTTP/2 实现。

管理 API 均需管理员 Bearer 身份：`GET /admin/api/fingerprints` 查询状态，`POST /admin/api/fingerprints/sync` 返回 202 并启动手动检查。界面轮询并显示逐个来源的结果。

## 渠道协议与映射

- `/v1/models` 只列出已启用的模型路由别名；停用的路由立即从列表消失，且不会回退到上游原名或发现缓存。托管 key 动态共享这组别名，不应用历史模型 ACL。
- Raw 渠道保留 Chat、Responses、Anthropic 入站请求体与对应路径；响应状态码、内容类型和字节流直接透传。

| 控制台协议 | 上游端点 | 上游鉴权 | 转换行为 |
|---|---|---|---|
| OpenAI Responses API | `${base_url}/responses` | `Authorization: Bearer` | Chat `messages`、工具、图片、token 上限映射为 Responses；JSON 与 Responses SSE 转换回 Chat |
| OpenAI Chat Completions API | `${base_url}/chat/completions` | `Authorization: Bearer` | 保持 Chat 请求/响应字段，改写上游 model；同步流式 chunk 并隐藏上游 model ID |
| Anthropic Messages API | `${base_url}/v1/messages` | `x-api-key` + `anthropic-version: 2023-06-01` | Chat roles/content/tools/tool results 映射为 Anthropic Messages；文本、tool_use、usage 和 SSE events 转为 Chat |

非 Raw 协议的渠道 Base URL 会在保存时自动补齐末尾 `/v1`，已经包含 `/v1` 的地址保持不变；Raw 渠道原样保留输入路径。Anthropic 可填 `https://api.anthropic.com` 或 `https://api.anthropic.com/v1`，实际端点均为 `/v1/messages`。上游 URL 只接受 HTTPS；本机回环地址可用 HTTP。

典型字段对应关系：

| 客户端 Chat Completions | Responses API | Anthropic Messages |
|---|---|---|
| `model` | 路由映射后的 `model` | 路由映射后的 `model` |
| `system` / `developer` | `input` message items | 合并为 `system` |
| `user` / `assistant` messages | `input` message items | `messages` |
| assistant `tool_calls` | `function_call` items | `tool_use` blocks |
| role=`tool` 的 `tool_call_id` / `content` | `function_call_output` | user `tool_result` |
| `tools[].function.parameters` | `tools[].parameters` | `tools[].input_schema` |
| `max_tokens` / `max_completion_tokens` | `max_output_tokens` | `max_tokens` |
| `reasoning_effort`（`low`、`medium`、`high`、`xhigh`、`max`） | `reasoning.effort` | low/medium/high 映射为 thinking budget；xhigh/max 写入 `output_config.effort` |
| `stop` | 当前 adapter 返回不支持字段错误 | `stop_sequences` |
| Responses 输出/usage | Chat `message` / `usage` | Anthropic `content` / `usage` |
| `stream=true` | SSE event 转 Chat chunks | Anthropic SSE event 转 Chat chunks |

OpenAI Chat Completions 上游保留原生 Chat 字段，适合其他 OpenAI 兼容 provider。Anthropic 适配覆盖文本、图片 URL/base64、工具调用、tool result、temperature、top_p、stop sequences 与 stream；不支持字段会返回 400，不静默丢弃。

## 聚合路由与分发

例：

```text
Provider A  Responses  https://a.example/v1  model key-A
Provider B  OpenAI Chat https://b.example/v1  model key-B
Provider C  Anthropic   https://api.anthropic.com/v1 model key-C

公开别名       渠道       上游模型 ID       权重
fast-model     Provider A  model-alpha        2
fast-model     Provider B  model-beta         1
claude-model   Provider C  claude-sonnet      1
```

**只按路由提供服务**：对外模型集合完全等于已启用的模型路由别名。添加渠道只会扩充“可导入的候选模型”，不会让客户端直接看到或调用上游原名；未在模型路由中出现的模型 ID 返回 403。需要“公开别名 → 上游模型”改名、或给同一别名配置多渠道权重时，配置显式路由。

**多渠道最快路由**在独立配置中按公开名称分组，至少两个不同启用渠道才对最快模式密钥可见；按成功请求延迟 EWMA 选择单个上游，学习期优先采样记录较少的成员。真实推理请求若收到渠道 429/5xx 或连接失败，该次请求原样返回 429/5xx/502/504，不向另一渠道重放；该成员会暂缓 30 秒，后续请求选择其他未暂缓成员。暂缓时间到期后恢复参与选择；期间其他成员全被暂缓时，仍以一次真实客户端请求尝试最早到期成员。此机制只观察实际业务请求，不发渠道健康探针。

当前不会对推理请求自动故障转移或重发。超时后上游是否已经执行无法从网关侧确定，重发会带来重复调用；失败记录保留在控制台统计中。

### 流式传输与协议边界

- SSE 按字节增量扫描，单个未完成帧上限为 1 MiB；超限帧按上游流错误处理，不会先缓存整个响应。OpenAI Chat 要求 `[DONE]`，Anthropic 要求 `message_stop`，Responses 接受 `response.completed` 或规范的 `response.incomplete`；EOF 缺少终止事件会按上游失败处理。
- 入站断连会取消上游请求。上游 deadline 超时按 504 记账，SSE 会发送协议错误事件并正常结束流，Raw 透传只关闭响应流；客户端断连按 499 记账，HTTP/2 单流 reset 不会停用同一连接上的其他请求。
- 非 Raw SSE 保留公开模型别名；Raw 的状态、响应头（含 `Retry-After`）和响应字节流继续直通。普通上游 429 也向客户端传递 `Retry-After`。
- Anthropic cache-read 与 cache-creation token 纳入 Chat `prompt_tokens` 和 `total_tokens`；缓存细项保留在 `prompt_tokens_details`。Responses 的正式 incomplete 结果按上游状态映射，不误报为完整成功。
- reasoning effort 支持 `low`、`medium`、`high`、`xhigh`、`max` 五档。Chat 与 Responses 间保留原档位；转为 Anthropic 时，low/medium/high 映射为 1024/4096/8192 token thinking budget，xhigh/max 原样写入 `output_config.effort`。显式 thinking budget 仍优先；低于推理预算的显式 `max_tokens` 会返回 400。

## API 路由

| 路由 | 行为 |
|---|---|
| `GET /healthz` | 存活检查 |
| `GET /v1/models` | 只列出当前 key 可访问的启用模型路由别名 |
| `GET /v1/models/{id}` | 单模型查询 |
| `POST /v1/chat/completions` | 按别名选择 provider 并进行协议适配 |
| `GET /admin` | 管理控制台 |
| `/admin/api/overview` | 统计概览与最近请求 |
| `/admin/api/upstreams` | 上游渠道 CRUD（含 `model_count`） |
| `/admin/api/upstreams/{id}/models` | 已缓存的模型列表 |
| `/admin/api/upstreams/{id}/discover` | 请求上游 `/models` 并刷新缓存 |
| `/admin/api/upstreams/{id}/import` | 可选：按模型批量创建显式路由，可传 `models`、`weight`、`prefix` |
| `/admin/api/routes` | 模型路由 CRUD |
| `/admin/api/speed-routes` | 多渠道最快路由成员配置；GET 返回按公开模型名聚合的分组，支持搜索分页 |
| `/admin/api/keys` | 客户端 key 查询、单把创建及删除；创建可传 `routing_mode: weighted|fastest` |
| `/admin/api/keys/bulk` | 批量生成（`keys: [{ name, routing_mode }]`） |
| `/admin/api/keys/{id}/routing-mode` | 切换该密钥的路由方式 |
| `/admin/api/settings/config` | 导出渠道、单模型路由与最快路由 JSON；API Key 不包含在导出文件中 |
| `/admin/api/settings/config/import` | 合并导入渠道、单模型与最快路由；匹配本地渠道保留已有凭据，新渠道记录可提供 `api_key` |

## 鉴权与本地数据

- 管理员账户为 `admin`，初始密码为 `123456`。首次启动可通过 `ADMIN_API_KEY` 覆盖初始密码；密码以独立随机盐和 scrypt 哈希存入 SQLite，之后启动沿用数据库中的密码。`PROXY_API_KEY` 是可选的全模型客户端 bootstrap key。
- 控制台 key 使用随机 256 位 secret；数据库存 SHA-256 摘要用于认证，并保留 AES-256-GCM 加密副本供管理员重复复制。
- 上游 API key 使用 AES-256-GCM 加密；不写入浏览器、不出现在 API 回包和请求日志。
- `MASTER_KEY` 可以为任意非空字符串；64 hex 视为原始密钥，其余用 scrypt（salt `relay-master-key-v1`）派生。也能从 `MASTER_KEY_FILE` 或默认数据库旁密钥文件读取；该文件同样需随数据库长期保存。
- SQLite 默认路径 `./data/gateway.db`。本地数据目录仅允许服务账户读写；密钥文件按权限 0600 创建。
- 绑定非 loopback 主机时建议修改初始密码并创建访问密钥，通过 TLS reverse proxy 发布。

## 环境变量

| 变量 | 用途 | 默认值 |
|---|---|---|
| `HOST` / `PORT` | 监听地址/端口（Docker 镜像默认 `0.0.0.0`） | `127.0.0.1` / `8787` |
| `ADMIN_API_KEY` | 首次初始化的管理员密码；已有数据库密码优先 | `123456`，账户 `admin` |
| `PROXY_API_KEY` | 可选静态客户端 key | 空 |
| `MASTER_KEY` | 上游 key 加密主密钥，任意非空字符串或 64 hex | 首次使用自动生成密钥文件 |
| 渠道 `fingerprint` | 客户端指纹档位 | `auto` |
| 渠道 `extra_headers` | 追加/覆盖上游请求头 JSON | 空 |
| `MASTER_KEY_FILE` | 主密钥文件路径 | `${DATABASE_PATH}.master-key` |
| `DATABASE_PATH` | SQLite 数据库文件 | `./data/gateway.db` |
| `UPSTREAM_TIMEOUT_MS` | 上游推理超时 | `120000` |
| `REQUEST_TIMEOUT_MS` | 接收完整客户端请求（含上传 body）的超时；与上游推理计时分离 | `30000` |
| `MAX_UPSTREAM_RESPONSE_BYTES` | 缓冲式上游 JSON/错误响应体上限；SSE 单帧另限 1 MiB，Raw 流直通 | `16777216` |
| `MAX_BODY_BYTES` | 客户端请求体上限 | `8388608` |
| `REQUEST_LOG_RETENTION_DAYS` | 请求日志保留天数；`0` 关闭自动过期 | `30` |
| `UPSTREAM_BASE_URL`, `UPSTREAM_API_KEY`, `MODELS` | 旧版单 Responses upstream 回退配置 | 未设置 |

## Docker Compose

```sh
cp .env.example .env
# 初始账户 admin / 123456；PROXY_API_KEY 可留空，MASTER_KEY 留空后自动生成
docker compose up --build -d
docker compose logs -f gateway
```

SQLite 与自动生成的主密钥写入 `gateway-data` 命名卷。Compose 默认只映射到 loopback；容器只读 root filesystem。公网入口由 TLS reverse proxy 终止。

### 最近修复

- 隐私脱敏覆盖结构化密钥字段与 URL 敏感值；内置邮箱规则限定匹配长度，自定义正则限制复杂度与重复上限。
- 转换 SSE、Anthropic SSE 与 Raw 响应均等待客户端 drain 并传播断连；上游数据在背压期间暂停读取。
- HTTP/2 冷启动先占用建连名额，再发起连接；同时建连与已就绪 session 均受单源池上限约束。
- 访问密钥保留模型 ACL 的全模型策略，并新增 `routing_mode`：旧密钥迁移后默认为 `weighted`；新旧密钥只访问各自模式下的启用模型，模式可热切换。旧密钥没有加密副本时，首次复制会重新生成 token 并让旧 token 失效；删除密钥会移除数据库记录并立即使 token 失效。
- 请求日志默认保留 30 天，分批清理；FTS5 trigram 加速检索，总览 24 小时数据改为单次日志分组扫描。
- 修正 Anthropic SSE 多工具块索引，流式上游失败按 502 记录。
- Raw 渠道透传原始请求路径、请求体及响应流；对外模型列表只来自模型路由别名。
- HTTP/2 失败不重放推理请求；模型发现事务化并合并同渠道并发任务。
- 流式上游响应采用 1 MiB SSE 单帧上限与线性增量扫描；校验三种协议的终止事件，区分超时 504 与客户端断连 499，并在原生流中改写公开 model 别名。
- HTTP/2 建连等待可中止；失败/取消时关闭未就绪连接并释放池容量。普通错误响应及 Raw 429 保留 `Retry-After`。
- 请求日志先规范化模型值，单条坏记录不会回滚同批正常请求日志；Responses 工具调用在终态补齐最终 arguments，并按输出索引重排结果。
- 修复 Responses incomplete 终态、拒绝流 EOF 冒充成功、保留 reasoning-only 对话与 Anthropic 缓存 token usage；跨协议缺少等价语义时显式返回参数错误。
- 对外模型集合收敛为模型路由别名：`/v1/models`、单模型查询和三种推理入口都只接受已启用路由的 `public_model`；上游发现的原名既不列出也不路由，按原名调用返回 403 `model_route_required`。
- 模型路由提供两套彼此独立的配置页签。`单模型别名映射` 延续现有 `model_routes` 配置，一个客户端模型名绑定一个指定上游模型，多个映射按既有权重分发；`多渠道最快路由` 使用独立的 `speed_routes` 配置，同一客户端名称可聚合不同渠道、不同上游模型，例如 `gdmin → A/deepseek` 与 `gdmin → B/gemini`。两套数据不互相读取，也可配置相同公开名称。
- 每把代理密钥单独选择调用方式，并可随时切换。单模型模式只使用普通模型路由；最快模式只使用最快路由成员，按该组成功请求延迟 EWMA 选择预计最快的单个渠道，每次请求不复制到其他渠道。新成员先各积累 3 次成功样本；学习阶段按样本最少优先，样本相同时以均匀轮转探索。
- `/v1/models` 按密钥模式只返回对应配置集合。最快路由名称需至少有两个不同渠道的启用成员才会曝光和接受调用。管理员可在创建密钥时选择模式，在列表中随时切换；API 为 `PATCH /admin/api/keys/:id/routing-mode`。每次创建操作仅生成一把密钥。
- 网关启动与 `/healthz` 不检测上游渠道；最快策略只根据客户端真实推理请求的成功延迟更新 EWMA，不发送可用性探针、不生成健康状态，也不因探测结果切换渠道。模型 `/models` 请求仅用于配置时获取模型清单，不作为渠道健康判断。
- 配置 JSON 导入/导出分别包含 `routes` 与 `speed_routes`；历史配置文件未提供 `speed_routes` 时按空集合导入。
- 验证：`npm test`（覆盖客户端版本手动同步、校验与重启恢复、分帧边界/帧上限、HTTP/2 取消与单流 reset 隔离、原生流别名、流式与非流式 deadline、工具参数补齐、同一客户端密钥并发 20 请求与响应内容隔离、日志批量隔离和缓存 token）。

## 项目结构

```text
src/                 网关、协议转换、路由与存储
public/admin/        管理控制台
scripts/             容器入口与健康检查
test/                回归用例
docs/                部署说明
.railway/            Railway IaC 配置及工具依赖清单
.github/workflows/   持续集成
Dockerfile           容器构建入口
compose.yaml         本地 Docker Compose 部署
.env.example         环境变量示例
```

`.env` 与 `data/` 是本地配置和运行数据，不纳入源码包；`.railway/node_modules/` 按需通过 `npm ci --prefix .railway` 安装。`dist/` 存放生成的模板压缩包。

## 运行验证

```sh
npm test
```

集成测试使用本地假上游验证 Responses、OpenAI Chat Completions、Anthropic Messages 的协议端点、认证头、字段转换、模型别名、加权路由、流式转换、密钥加密、旧密钥全路由访问与删除后即时失效。

当前项目不含余额计费、多租户组织、渠道健康探测、熔断、自动重试或完整 OpenAI 参数覆盖。协议契约参考 OpenAI [Responses API](https://platform.openai.com/docs/api-reference/responses)、[Chat Completions API](https://platform.openai.com/docs/api-reference/chat) 和 Anthropic [Messages API](https://platform.claude.com/docs/en/api/messages)。

## 入站协议（2026-12-03 扩展）

网关对外同时提供 OpenAI 与 Anthropic 规范，上游可以是 `responses` / `openai` / `anthropic` 任意一种，自动双向转换：

| 端点 | 协议 |
|---|---|
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/responses` | OpenAI Responses |
| `GET /v1/models` | OpenAI 模型列表 |
| `POST /v1/messages` | Anthropic Messages（含 `tools` / `tool_use` / `tool_result` / 流式事件） |
| `POST /v1/messages/count_tokens` | Anthropic token 计数（本地估算） |

鉴权头两种都收：`Authorization: Bearer <key>` 或 `x-api-key: <key>`。

转换规则：
- Anthropic `system` / content blocks（text、image、tool_use、tool_result）→ Chat messages
- Responses `input`（string / message / function_call / function_call_output）→ Chat messages
- Chat `tool_calls` → Anthropic `tool_use` 或 Responses `function_call`
- 流式：三种上游 SSE 统一归一化为 chat chunk，再序列化成 `message_start…message_stop` 或 `response.created…response.completed`

无法表达的字段（如 Anthropic `top_k`、`thinking` 块）按既有策略处理，不静默篡改语义。

## 上游传输（2026-12-03）

默认尝试 HTTP/2；ALPN 确认上游只支持 HTTP/1.1 时回落到 h1。HTTP/2 请求发生 GOAWAY、协议错误或连接中断后，不重放已发出的请求，避免重复执行。模型发现使用单渠道并发合并与事务缓存替换。
