# Railway 模板部署

项目包含 Docker 构建入口、动态端口健康检查、SQLite 持久化配置和 `.railway/railway.ts` 基础设施定义。运行时仍为 Node.js 24，无第三方 npm 运行时依赖。

## 从 GitHub 部署

1. 将项目推送到 `[GitHub 仓库]`。仓库包含 `Dockerfile`，Railway 自动使用 Docker 构建。`.env`、`data/` 和数据库文件留在本地。
2. 在 Railway 创建项目，选择 **Deploy from GitHub repo**，选择该仓库。
3. 给服务挂载 Volume，路径为 `/app/data`，初始容量 1 GB；服务保持 **1 个副本**。
4. 在 Variables 设置下表中的值。普通 GitHub 部署需要填入实际随机密钥；下方的 `${{secret(...)}}` 表达式用于模板编辑器。
5. 设置 Healthcheck Path 为 `/healthz`，超时 60 秒；重启策略选 **On Failure**，最大重试 3 次。保留 Dockerfile 默认启动命令。
6. 在 Networking 选择 **Generate Domain**。目标端口使用平台的 `PORT`，无需手动固定端口。
7. 部署完成后打开 `https://[Railway 域名]/admin`，用 Variables 中的 `ADMIN_API_KEY` 登录，添加上游渠道。客户端 Base URL 填 `https://[Railway 域名]/v1`，API key 使用 `PROXY_API_KEY` 或控制台生成的 key。

## 模板编辑器配置

在 [Railway Templates](https://railway.com/workspace/templates) 中点 **New Template**，添加 GitHub 服务，名称设为 `relay`，源仓库填 `[GitHub 仓库]`，分支为 `main`。按上面的步骤配置 Volume、健康检查、重启策略与公共网络，再复制以下内容到服务 Variables 的 Raw Editor：

```dotenv
NODE_ENV=production
HOST=0.0.0.0
DATABASE_PATH=/app/data/gateway.db
RAILWAY_RUN_UID=0
ADMIN_API_KEY=${{secret(64)}}
PROXY_API_KEY=${{secret(64)}}
MASTER_KEY=${{secret(64, "0123456789abcdef")}}
UPSTREAM_TIMEOUT_MS=120000
MAX_BODY_BYTES=8388608
```

`PORT` 由 Railway 注入，模板中留空。三个密钥分别生成，每次部署模板都会产生独立值。Volume 挂载路径必须和 `DATABASE_PATH` 的目录一致。

镜像默认使用 `node` 用户。Railway Volume 初始属主为 root，因此模板设置 `RAILWAY_RUN_UID=0`：入口脚本先修正数据目录属主，再切换到 `node` 运行服务。保留镜像 ENTRYPOINT；不使用绕过入口脚本的自定义命令。

点击 **Create Template** 后得到真实模板链接。把以下按钮中的 `[模板代码]` 替换为该链接中的代码，放到仓库 README：

```markdown
[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/[模板代码])
```

项目文件本身不会注册 Railway 市场模板；分享链接在 Railway 创建模板后生成。

## 基础设施定义

`.railway/railway.ts` 使用 Railway 官方 IaC SDK，声明 `relay` 服务、1 GB Volume、单副本、健康检查、变量和挂载目录。未固定 GitHub 仓库地址，服务源在 Railway 绑定；密钥使用 `preserve()` 保留已有平台值。

```sh
npm ci --prefix .railway
npm run check --prefix .railway
railway login
railway link
railway config plan
railway config apply
```

先在服务 Variables 中设置三个密钥，再执行配置；`preserve()` 保留平台值，不生成密钥。IaC 应用后，在服务设置中确认仓库源和 Dockerfile 构建方式，并生成公共域名。模板编辑器与 IaC 是两种配置入口，发布模板按前一节逐项核对即可。

当前官方资料已将 `railway.json` / `railway.toml` 标为旧配置方式，因此本项目使用 `.railway/railway.ts`。Railway 在构建时自动识别 Dockerfile；IaC 通过 CLI 应用。

## 持久化与更新

- `/app/data/gateway.db` 保存渠道、模型路由、访问密钥摘要和统计；SQLite 的 WAL/SHM 文件位于同一目录。
- `MASTER_KEY` 在 Railway Variables 保持稳定；留空时服务生成 `/app/data/gateway.db.master-key`，与数据库一起保存在 Volume。
- 更新通过 GitHub 提交触发重新部署，继续使用同一个 Volume 和密钥。
- SQLite 部署保持单副本。Volume 切换部署时存在停止旧实例再启动新实例的时间窗口。
- 备份使用 Railway Volume 备份，并保存 `MASTER_KEY`。恢复时配套恢复数据库与对应密钥。

## 验收

```sh
curl -fsS https://[Railway 域名]/healthz
curl -fsS https://[Railway 域名]/v1/models -H "Authorization: Bearer [PROXY_API_KEY]"
```

健康检查应返回 `{"status":"ok"}`。管理页添加渠道后，模型列表返回发现的模型；发现完成前列表可以为空。重新部署后确认渠道仍在，验证 Volume 持久化。

官方依据：[创建模板](https://docs.railway.com/guides/create)、[Volume](https://docs.railway.com/volumes/reference)、[IaC](https://docs.railway.com/infrastructure-as-code)。
