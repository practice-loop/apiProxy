# Railway 模板部署

项目包含 Docker 构建入口、动态端口健康检查、SQLite 持久化配置和 `.railway/railway.ts` 基础设施定义。运行时仍为 Node.js 24，无第三方 npm 运行时依赖。

## 从 GitHub 部署

1. 使用仓库 `https://github.com/practice-loop/apiProxy`，默认分支 `main`。仓库包含 `Dockerfile`，Railway 自动使用 Docker 构建。`.env`、`data/` 和数据库文件留在本地。
2. 在 Railway 创建项目，选择 **Deploy from GitHub repo**，选择该仓库。
3. 给服务挂载 Volume，路径为 `/app/data`，初始容量 1 GB；服务保持 **1 个副本**。
4. 在 Variables 设置下表中的值。管理员初始账户为 `admin / 123456`；普通 GitHub 部署为 `PROXY_API_KEY`、`MASTER_KEY` 填入独立随机值，下方的 `${{secret(...)}}` 表达式用于模板编辑器。
5. 设置 Healthcheck Path 为 `/healthz`，超时 60 秒；重启策略选 **On Failure**，最大重试 3 次。保留 Dockerfile 默认启动命令。
6. 在 Networking 选择 **Generate Domain**。目标端口使用平台的 `PORT`，无需手动固定端口。
7. 部署完成后打开 `https://[Railway 域名]/admin`，用账户 `admin`、密码 `123456` 登录，添加上游渠道。客户端 Base URL 填 `https://[Railway 域名]/v1`，API key 使用 `PROXY_API_KEY` 或控制台生成的 key。

## 模板编辑器配置

在 [Railway Templates](https://railway.com/workspace/templates) 中点 **New Template**，添加 GitHub 服务，名称设为 `relay`，源仓库填 `https://github.com/practice-loop/apiProxy`，分支为 `main`。配置以下设置并保存进模板，之后使用分享链接部署时即可一次创建服务与持久化卷：

| 设置 | 模板值 |
|---|---|
| Source | `practice-loop/apiProxy`，`main` |
| Root Directory | 仓库根目录 |
| Builder | Dockerfile，路径 `Dockerfile` |
| Start Command | 留空，使用镜像 ENTRYPOINT / CMD |
| Healthcheck | `/healthz`，60 秒 |
| Restart Policy | On Failure，3 次 |
| Replicas | 1 |
| Volume | 1 GB，挂载 `/app/data` |
| Public Networking | 开启 HTTP；目标端口由 `PORT` 提供 |

将 [.railway/template.env](../.railway/template.env) 的内容复制到服务 Variables 的 Raw Editor。文件内容如下：

```dotenv
NODE_ENV=production
HOST=0.0.0.0
DATABASE_PATH=/app/data/gateway.db
MASTER_KEY_FILE=/app/data/gateway.db.master-key
RAILWAY_RUN_UID=0
ADMIN_API_KEY=123456
PROXY_API_KEY=${{secret(64)}}
MASTER_KEY=${{secret(64, "0123456789abcdef")}}
UPSTREAM_TIMEOUT_MS=120000
MAX_BODY_BYTES=8388608
```

`PORT` 由 Railway 注入，模板中留空。`PROXY_API_KEY` 和 `MASTER_KEY` 分别生成，每次部署模板都会产生独立值；管理员初始账户固定为 `admin / 123456`。Volume 挂载路径必须和 `DATABASE_PATH` 的目录一致。

镜像默认使用 `node` 用户。Railway Volume 初始属主为 root，因此模板设置 `RAILWAY_RUN_UID=0`：入口脚本先修正数据目录属主，再切换到 `node` 运行服务。保留镜像 ENTRYPOINT；不使用绕过入口脚本的自定义命令。

点击 **Create Template** 后得到真实模板链接。把以下按钮中的 `[模板代码]` 替换为该链接中的代码，放到仓库 README：

```markdown
[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/[模板代码])
```

项目文件本身不会注册 Railway 市场模板；分享链接在 Railway 创建模板后生成。

## 基础设施定义

`.railway/railway.ts` 使用 Railway 官方 IaC SDK，声明 `practice-loop/apiProxy` 的 `main` 分支、`relay` 服务、1 GB Volume、单副本、健康检查、变量和挂载目录。使用 fork 时同步修改 `github(...)` 的仓库地址；密钥使用 `preserve()` 保留已有平台值。

```sh
npm ci --prefix .railway
npm run check --prefix .railway
railway login
railway link
railway config plan
railway config apply
```

先创建名为 `relay` 的服务，在 Variables 中设置 `ADMIN_API_KEY=123456`，为 `PROXY_API_KEY` 和 `MASTER_KEY` 设置独立随机值，再执行配置；`preserve()` 保留平台值，不生成密钥。IaC 应用后生成公共域名。模板编辑器与 IaC 是两种配置入口，发布模板按前一节逐项核对即可。`.railway/railway.ts` 由 CLI 应用，单独推送文件不会修改 Railway 服务设置。

当前官方资料已将 `railway.json` / `railway.toml` 标为旧配置方式，因此本项目使用 `.railway/railway.ts`。Railway 在构建时自动识别 Dockerfile；IaC 通过 CLI 应用。

## 持久化与更新

- `/app/data/gateway.db` 保存管理员密码哈希、渠道、模型路由、访问密钥摘要及加密副本、请求统计；SQLite 的 WAL/SHM 文件位于同一目录。
- `MASTER_KEY` 在 Railway Variables 保持稳定；留空时服务生成 `/app/data/gateway.db.master-key`，与数据库一起保存在 Volume。
- 更新通过 GitHub 提交触发重新部署，继续使用同一个 Volume 和密钥。
- 首次使用账户 `admin`、密码 `123456` 登录。首次启动可用 `ADMIN_API_KEY` 覆盖初始密码；初始化后密码哈希存入数据库。在“管理设置”改成至少 6 位的新密码后，重启、重新部署和修改 `ADMIN_API_KEY` 都不会覆盖已保存的新密码。
- 渠道启停、脱敏开关、批量路由操作、访问密钥和统计同样随 Volume 保留。升级时自动补齐 SQLite 表和列，沿用现有渠道与凭据。
- SQLite 部署保持单副本。Volume 切换部署时存在停止旧实例再启动新实例的时间窗口。
- 备份使用 Railway Volume 备份，并保存 `MASTER_KEY`。恢复时配套恢复数据库与对应密钥。

## 验收

```sh
curl -fsS https://[Railway 域名]/healthz
curl -fsS https://[Railway 域名]/v1/models -H "Authorization: Bearer [PROXY_API_KEY]"
```

健康检查应返回 `{"status":"ok"}`。打开 `/admin` 登录，添加渠道，勾选模型导入路由，并给控制台创建的访问密钥分配模型权限；`PROXY_API_KEY` 可访问全部启用模型。重新部署后验证新管理员密码、渠道开关、路由和密钥复制仍有效。

本地执行 `npm test` 会分别验证模板生成 `MASTER_KEY` 和卷内自动生成密钥这两种模式，覆盖动态端口、健康检查、管理台静态资源、重启后密码与加密密钥保留。GitHub CI 另执行 Docker 构建、root 属主卷权限修复、降权运行和容器重启检查。

官方依据：[创建模板](https://docs.railway.com/guides/create)、[Volume](https://docs.railway.com/volumes/reference)、[IaC](https://docs.railway.com/infrastructure-as-code)。
