<div align="center">

# 畅联（Changlian）

**把沟通数据留在自己手里 —— 一套完全自托管的团队沟通工具**

[![版本](https://img.shields.io/badge/版本-v1.11.6-blue)](https://github.com/cgwyf/changlian-chat/releases/latest)
[![协议](https://img.shields.io/badge/协议-AGPL--3.0-green)](LICENSE)
[![平台](https://img.shields.io/badge/平台-Windows%20%7C%20Web-lightgrey)](https://github.com/cgwyf/changlian-chat)

[下载安装包](https://github.com/cgwyf/changlian-chat/releases/latest) · [部署教程](#快速开始) · [功能介绍](#功能特性)

</div>

> **30 秒了解**：服务端 + Windows 桌面客户端 + 网页版。消息、文件、通讯录全部存在你自己的服务器上，不经过任何第三方 IM。解压服务端部署包 → 管理员运行一个脚本 → 同事装客户端填 IP，就能用。
> > **要使用软件，请到 [Releases 下载页](https://github.com/cgwyf/changlian-chat/releases/latest)**&#8203; 下载那两个文件（服务端 zip + 客户端 exe）。上面 Code 按钮里的 "Download ZIP" 只是源码，不能直接运行。

## 为什么选畅联

- **数据自己掌握**：聊天记录、文件、组织架构都在自己的服务器，不上传任何云端
- **解压即用**：服务端部署包自带 Node 运行时，目标电脑不用装环境；一键脚本自动放行防火墙 + 开机自启
- **功能完整**：私聊 / 群聊 / 公共频道、大文件与文件夹传输（P2P + 断点续传）、组织架构、在线状态、管理后台
- **更新可控**：客户端只提示手动下载，不静默安装、不自动重启

## 界面预览

> 以下截图使用脱敏测试数据（示例公司 / 张三 / 李四等）拍摄，不含任何真实人员与隐私信息。

**登录页**

![登录页](docs/screenshots/01-login.png)

**会话 · 公共频道**

![会话界面](docs/screenshots/02-chat.png)

**群聊**

![群聊界面](docs/screenshots/03-group.png)

**通讯录 · 组织架构**

![通讯录界面](docs/screenshots/04-contacts.png)

## 功能特性

- **私聊 / 群聊 / 公共频道**：公共频道支持全员禁言与白名单
- **文件传输**：服务器中转 + 局域网 P2P 直传，支持大文件夹、断点续传
- **组织架构**：公司 → 部门 → 成员目录，在线状态实时显示
- **管理后台**：账号管理、部门管理、聊天记录备份/恢复/清理、文件保留期、公共频道权限
- **多端**：Windows 桌面客户端（Electron）与网页版共用同一服务端
- **更新机制**：服务端下发更新清单，客户端显示手动下载横幅（不静默安装）

## 技术栈

| 层 | 技术 |
|---|---|
| 服务端 | Node.js + Express + ws |
| 桌面客户端 | Electron 33 |
| 数据存储 | 本地 JSON 文件（`data/`） |
| 打包 | electron-builder (NSIS) |

## 快速开始

> **先理解架构**：畅联是「服务端 + 客户端」模式。**只在自己电脑装客户端 exe 是连不上的**——必须先有一台常开的电脑/服务器运行服务端，同事的客户端填它的地址才能聊天。发布页面提供两个下载：`changlian-server-v1.11.6.zip`（服务端，装在一台电脑上）和 Windows 客户端 exe（发给每位同事）。

### 1. 启动服务端（推荐：解压即用的部署包）

1. 下载 `changlian-server-v1.11.6.zip`，解压到服务端电脑，例如 `D:\changlian-server`。
2. 右键 `CL-AUTOSTART.bat` → **以管理员身份运行**（弹 UAC 点“是”）。
   它会一次完成：放行防火墙 4000 + 创建开机自启任务 + 立即后台启动服务。
3. 双击 `CL-CHECK.bat` 查看运行状态和局域网地址。
4. 浏览器打开 `http://<服务器IP>:4000`，用默认管理员 `admin / admin123` 登录，**登录后立即改密码**，再添加本公司账号和部门。

部署包自带 Node 运行时和网页版前端，目标电脑**不需要安装 Node.js**，也不含任何账号与聊天数据。日常运维：停服务用 `CL-STOP.bat`，日志在 `logs/server.log`。

### 2. 使用桌面客户端

下载 Windows 安装包 `畅联 Setup 1.11.6.exe` 并安装。首次启动填写服务端地址：填 IP（`192.168.1.100`）或完整地址（`http://192.168.1.100:4000`）都可以，每台客户端只需填一次。

也可以不装 exe，直接让同事用浏览器访问 `http://<服务器IP>:4000`。

### 3. 从源码自己构建（可选）

需要 Node.js 18+。

```bash
npm install express ws multer
node server.js                  # 启动服务端，监听 0.0.0.0:4000
npm install                     # 另开终端，安装 Electron 开发环境
npm run pack                    # 打包 Windows 客户端 exe，产物在 dist/
node tools/build-server-bundle.js   # 生成免安装服务端部署包 zip
```

服务端首次启动会自动创建 `data/` 和默认管理员 `admin / admin123`。

### 4. 局域网 / 外网访问

- 局域网：直接访问 `http://<服务器IP>:4000`
- 外网：可通过内网穿透工具（frp / 花生壳 / Cloudflare Tunnel 等）映射 4000 端口，WebSocket 会自动按当前地址推导

## 目录结构

```
changlian/
├── server.js              服务端入口
├── main.js / preload.js   Electron 主进程与桥接
├── public/                网页版前端
├── *.html                 桌面端各个独立窗口页面
├── assets/                图标资源
├── data/                  运行时数据（不入库，首次运行自动创建）
├── tools/                 构建与打包脚本
│   ├── build-server-bundle.js   生成服务端部署包
│   └── server-scripts/      服务端启动/自启/防火墙脚本
├── dist/                  构建产物（不入库）
│   ├── changlian-server-v1.11.6.zip   服务端部署包（发给服务器管理员）
│   └── 畅联 Setup 1.11.6.exe           Windows 客户端（发给同事）
└── updates/               客户端更新清单（不入库）
```

`data/*.example.json` 是脱敏样例，可参考其结构。

## 配置项

| 配置 | 位置 | 说明 |
|---|---|---|
| 公司名 | 管理后台 → 公司信息 | 首次运行默认为「示例公司」 |
| 部门 | 管理后台 → 部门管理 | 可增删改 |
| 服务端地址 | 客户端启动页 | 填 `http://IP:4000` |
| 文件保留期 | 管理后台 → 文件管理 | 控制上传文件保留天数 |
| 公共频道权限 | 管理后台 → 公共频道 | 禁言开关与白名单 |

## 安全提示

- 默认管理员密码 `admin123` 必须在部署后立即修改
- `data/`、`uploads/`、`updates/` 含隐私数据，已加入 `.gitignore`，**请勿提交到公开仓库**
- 如需外网访问，建议配合 HTTPS 与反向代理

## 协议

本项目采用 [GNU AGPL-3.0](LICENSE) 协议开源。

这意味着：你可以自由使用、修改、分发本软件；但如果修改后**通过网络对外提供服务**，必须以 AGPL-3.0 公开你的修改后的源码。

## 商用定制

需要私有化部署协助、二次开发或定制功能（组织架构对接、单点登录、与现有系统集成等），欢迎通过 [GitHub Issues](https://github.com/cgwyf/changlian-chat/issues) 留言联系。

开源协议 AGPL-3.0 允许自由使用与修改；商用定制服务为另行提供，不影响本仓库的开源授权。

## 致谢

图标为原创生成，不含任何企业标识。
