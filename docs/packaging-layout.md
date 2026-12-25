# APK / EXE 文件整理约定

当前仓库保持 Node 网关为唯一业务实现。APK 与 EXE 后续作为平台宿主和打包产物加入，不复制 `src/` 或 `public/` 到第二套业务代码中。

## 当前源码目录

```text
src/                 Node 网关、协议、传输、存储
public/admin/        原生 HTML/CSS/JS 管理控制台
scripts/             容器入口、健康检查
test/                自动化回归与测试证书
```

## Windows EXE 目标结构

```text
packaging/windows/   Windows 启动器、打包配置、图标与版本资源
release/windows/     构建生成的 exe / zip（不提交 Git）
```

打包时将 `src/`、`public/`、`package.json` 和 Node runtime 纳入安装包；SQLite 数据库、WAL、主密钥文件及 `.env` 留在用户可写的独立数据目录。构建产物放 `release/windows/`，源码和用户数据不混放。

## Android APK 目标结构

```text
packaging/android/   Android 宿主工程、Gradle 配置、Manifest、图标
release/android/     构建生成的 apk / mapping（不提交 Git）
```

Android 宿主负责启动本地 Node 网关、把应用私有目录传给 `DATABASE_PATH` 与 `MASTER_KEY_FILE`，并通过 WebView 打开本机管理页。APK 仍复用根目录 `src/` 与 `public/`，不得把数据库、密钥或 `.env` 打入 APK。

## 根目录数据保留

`.env`、`data/`、SQLite 数据库及 WAL/SHM 是本机运行状态，不参与打包文件整理或源码提交。`提示词.txt` 是工作区独立文件，不属于交付结构。
