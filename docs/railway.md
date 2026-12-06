# Railway 部署

项目包含 Docker 构建入口、动态端口健康检查、SQLite 持久化和 `.railway/railway.ts` 基础设施定义，运行时为 Node.js 24，无第三方 npm 运行时依赖。

部署分两条路径：

- **模板部署（真正的一键）**：点一次部署按钮，Railway 自动创建服务、挂载持久化卷、开启公网并生成域名。这是唯一能做到「不手动配置」的路径。
- **GitHub 仓库直部署**：Railway 的 GitHub 流程不会读取仓库里的基础设施文件，卷和域名要在面板上点三次。适合已经在 Railway 里手动建好服务的情况。

## 一键部署（模板）

### 维护者：创建模板（一次性）

1. 打开 <https://railway.com/workspace/templates>，点 **New Template**。
2. 点 **Add New**，选择 **GitHub Repo**，仓库填 `practice-loop/apiProxy`，分支 `main`。Railway 检测到根目录 `Dockerfile` 后使用 Docker 构建。
3. 打开服务 **Settings**，按下表设置：

   | 设置 | 值 |
   |---|---|
   | Builder | Dockerfile（自动检测，路径 `Dockerfile`） |
   | Start Command | 留空，使用镜像 ENTRYPOINT / CMD |
   | Healthcheck Path | `/healthz` |
   | Healthcheck Timeout | `60` |
   | Restart Policy | On Failure，最多 3 次 |
   | Replicas | `1`（SQLite 与卷只支持单副本） |
   | Public Networking | 开启 **HTTP**，目标端口使用 Railway 注入的 `PORT` |

4. 右键服务，选择 **Attach Volume**，挂载路径 `/app/data`，容量 `512` MB。Free / Trial 计划的卷上限是 0.5 GB，512 MB 在所有计划都能创建。
5. 打开 **Variables**，只需要一个可选变量：

   ```
   ADMIN_API_KEY=123456
   ```

   它是**首次初始化**的管理员密码，之后以 SQLite 中的哈希为准。留空时默认值同样是 `123456`。不要填 `HOST`、`PORT`、`DATABASE_PATH`、`MASTER_KEY_FILE`，镜像已经内置这些默认值。
6. 点 **Create Template**，复制模板链接，把下面按钮里的 `[模板代码]` 替换成链接末尾的代码，放进 README：

   ```markdown
   [![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/[模板代码])
   ```

### 使用者：部署

1. 点 README 里的 **Deploy on Railway** 按钮，或打开 `https://railway.com/deploy/[模板代码]`。
2. 点 **Deploy**。模板会自动创建服务、卷、公网域名和 `/healthz` 健康检查。
3. 等待状态变为 **Active**，打开 `https://[Railway 域名]/admin`，用 `admin / 123456` 登录。
4. 在「上游渠道」添加上游，在「访问密钥」创建客户端 key；客户端 Base URL 填 `https://[Railway 域名]/v1`。

全程不需要在 Variables 里填密钥，不需要手动挂卷，也不需要点 Generate Domain。首次启动时 `MASTER_KEY` 留空，服务会在 `/app/data/gateway.db.master-key` 自动生成并持久化。

## GitHub 仓库直部署

没有模板链接时，在 Railway 里选择 **Deploy from GitHub repo**，仓库 `https://github.com/practice-loop/apiProxy`、分支 `main`。Railway 用根目录 `Dockerfile` 构建后，还差三个平台操作：

1. 服务 **Settings → Volumes**：挂载卷到 `/app/data`，512 MB。
2. 服务 **Settings → Healthcheck Path**：填 `/healthz`，超时 60 秒；重启策略 On Failure、3 次。
3. 服务 **Settings → Networking → Public Networking**：点 **Generate Domain**。

这三步是 Railway 平台行为，仓库里的 `Dockerfile`、`.railway/` 和文档都无法代替。做完后同样用 `admin / 123456` 登录。

## 变量

所有变量都可选：

| 变量 | 用途 | 默认值 |
|---|---|---|
| `ADMIN_API_KEY` | 首次初始化的管理员密码 | `123456`，账户 `admin` |
| `PROXY_API_KEY` | 可选静态客户端 key，全模型可用 | 空，客户端使用控制台创建的 key |
| `MASTER_KEY` | 上游凭据加密主密钥，任意非空字符串或 64 hex | 留空时在卷内自动生成 |
| `MASTER_KEY_FILE` | 主密钥文件路径 | `/app/data/gateway.db.master-key`（镜像 ENV） |
| `DATABASE_PATH` | SQLite 文件路径 | `/app/data/gateway.db`（镜像 ENV） |
| `HOST` / `PORT` | 监听地址/端口 | `0.0.0.0` / Railway 注入的 `PORT` |
| `UPSTREAM_TIMEOUT_MS` | 上游超时 | `120000` |
| `MAX_BODY_BYTES` | 请求体上限 | `8388608` |
| `REQUEST_LOG_RETENTION_DAYS` | 请求记录保留天数；`0` 关闭自动清理 | `30` |

管理员密码在首次启动时用随机盐 + scrypt 哈希写入 SQLite；在「管理设置」改成至少 6 位的新密码后，重启、重新部署和修改 `ADMIN_API_KEY` 都不会覆盖新密码。

- 请求记录默认保留 30 天；每轮最多删除 1000 条过期记录，较大积压每分钟继续清理，常态每 6 小时检查一次。
- 日志检索对长度至少为 3 的查询使用 SQLite FTS5 trigram 索引；1–2 字符查询保留原有子串匹配。总览将 24 小时的状态、渠道、模型、耗时和趋势指标合并为一次请求日志分组扫描。
- 设置 `REQUEST_LOG_RETENTION_DAYS=0` 可关闭自动清理；支持整数 `0–3650`。更改配置后重启服务生效。

## 卷权限

Railway 挂载的卷初始属主是 root，而服务应以非 root 运行。镜像因此以 root 启动，入口脚本 `/app/scripts/docker-entrypoint.sh` 先确认 `node` 用户能写数据目录，必要时执行 `chown`，然后 `su-exec node:node` 降权运行 Node 进程。整个过程不需要设置 `RAILWAY_RUN_UID`，也不需要自定义启动命令。

如果改用自己的镜像，官方做法是在服务变量里设置 `RAILWAY_RUN_UID=0`，让主进程以 root 启动，再由入口脚本降权；本项目已经内置这一步。

## 持久化与更新

- `/app/data/gateway.db` 保存管理员密码哈希、渠道、模型路由、访问密钥摘要及加密副本、请求统计；WAL/SHM 文件在同一目录。
- `MASTER_KEY` 留空时生成 `/app/data/gateway.db.master-key`，与数据库一起保存在卷内。恢复或迁移时必须同时保留数据库和该密钥文件，否则已保存的上游凭据无法解密。
- 更新通过 GitHub 提交触发重新部署，继续使用同一个卷和密钥。
- 渠道启停、脱敏开关、批量路由、访问密钥和统计都随卷保留；升级会自动补齐 SQLite 表和列。
- SQLite 部署保持单副本；带卷的服务在切换部署时会有短暂停机。
- 备份使用 Railway Volume 备份；恢复时数据库与主密钥必须配套。

## 重新部署后数据消失

Railway 的容器文件系统是临时的。每次部署都会用新镜像启动新容器，旧容器里写入的文件随之丢弃；只有挂载到该服务的 Volume 内的路径会保留。`/app/data` 只有真的挂上了卷才会持久化。

| 现象 | 原因 | 确认方式 |
|---|---|---|
| 管理员密码回到 `123456`，渠道、路由、访问密钥、统计全部为空 | `/app/data` 没有挂卷，数据库写在容器层 | 服务 **Volumes** 为空；`stat -c '%d %n' / /app/data` 两个设备号相同 |
| 渠道还在，但调用报凭据无法解密 | 数据库在卷上，主密钥文件不在卷上，重新部署后生成了新密钥 | `ls -la /app/data/gateway.db.master-key` 的修改时间是本次部署时间 |
| 数据出现在另一个服务里 | 又点了一次模板部署，Railway 新建了服务和空卷 | 项目里有多个服务，各自挂着各自的卷 |

在运行中的容器里确认：

```sh
railway link
railway ssh --service relay
stat -c '%d %n' / /app/data
ls -la /app/data
```

两个设备号不同，说明 `/app/data` 是独立挂载，数据会跨部署保留；相同则说明它仍在容器文件系统上，下次部署必然清空。

修复：

1. 服务右键 → **Attach Volume**，挂载路径 `/app/data`，容量 512 MB。挂卷会触发一次重新部署，之后写入的数据才会保留。
2. 可选加固：在 Variables 里设置 `MASTER_KEY`，每个部署单独生成：

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

   这样即使卷被换掉或密钥文件丢失，数据库里的上游凭据仍能解密。不要把同一个 `MASTER_KEY` 写进公开模板给所有使用者共用。
3. 重新部署后建一个渠道，再点一次 **Redeploy**，确认渠道、密码和密钥都还在。

已经丢失的数据：没有挂卷时写入容器层的文件随旧容器一起销毁，Railway 不保留旧容器的文件系统；回滚部署只切换镜像，不恢复文件。如果卷仍然存在，只是被解绑或挂到了别的服务，把它重新挂到当前服务的 `/app/data` 就能读回。删除卷后有 48 小时恢复窗口，Railway 会把恢复链接发到邮箱。

启动日志会在检测到「Railway 上运行且数据库目录不在独立挂载点」时打印 `No persistent volume is mounted for the database directory`，看到它说明下一次部署会清空数据。


## 基础设施定义

`.railway/railway.ts` 使用 Railway 官方 IaC SDK，声明仓库源、`relay` 服务、512 MB 卷、单副本、`/healthz`、重启策略和变量。它通过 CLI 应用，**Railway 在部署时不会读取 `.railway/`**，单独推送文件不会改变服务设置。

```sh
npm ci --prefix .railway
npm run check --prefix .railway
railway login
railway link
railway config plan
railway config apply
```

先有一个名为 `relay` 的服务即可，变量可以全部留空。应用后仍需在面板点一次 **Generate Domain**：官方文档明确「Generated Railway service domains are not included in `.railway/railway.ts`」，IaC 只能管理自定义域名，无法创建 Railway 自动域名。要免掉这一步，用前面的模板路径。

## 验收

```sh
curl -fsS https://[Railway 域名]/healthz
curl -fsS https://[Railway 域名]/v1/models -H "Authorization: Bearer [控制台创建的客户端密钥]"
```

健康检查返回 `{"status":"ok"}`。打开 `/admin`，用 `admin / 123456` 登录，添加渠道，勾选模型导入路由，创建访问密钥时只填名称即可（默认覆盖全部模型路由）。重新部署后确认新管理员密码、渠道开关、路由和密钥复制仍然有效。

本地 `npm test` 覆盖四种部署模式：模板生成主密钥、卷内自动生成密钥、默认管理员、以及无任何变量的一键启动；同时验证动态端口、健康检查、管理台静态资源、重启后密码与加密密钥保留。GitHub CI 另以空变量在 root 属主卷上执行 Docker 构建、降权运行、默认登录和容器重启检查。

官方依据：

- [创建模板](https://docs.railway.com/templates/create)
- [Public Networking](https://docs.railway.com/networking/public-networking)
- [Healthchecks](https://docs.railway.com/deployments/healthchecks)
- [Volumes](https://docs.railway.com/reference/volumes)
- [Variables Reference](https://docs.railway.com/variables/reference)
- [Infrastructure as Code](https://docs.railway.com/infrastructure-as-code/reference)
