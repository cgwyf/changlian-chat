# 畅联开源版 · GitHub 上传指南

本指南面向第一次用 GitHub 的用户，按步骤做即可。源码仓库约 4MB；两个安装包（服务端 zip 约 34MB、客户端 exe 约 80MB）建议放 Releases，不进仓库（见第 5 步）。

---

## 第 0 步：仓库地址已填好

`package.json` 里的仓库地址已经按您的 GitHub 用户名 `cgwyf` 填好：

```json
"url": "https://github.com/cgwyf/changlian-chat.git"
```

无需再改。如果注册时用的是别的用户名，告诉我一声即可同步修改。

---

## 第 1 步：注册 / 登录 GitHub

1. 打开 https://github.com
2. 没有账号就点右上角 **Sign up** 注册（邮箱验证即可，免费）
3. 有账号直接 **Sign in** 登录

---

## 第 2 步：在网页上新建一个空仓库

1. 登录后点右上角 **＋** → **New repository**
2. 填写：
   - **Repository name**：`changlian-chat`
   - **Description**（可选）：`自托管团队沟通工具：服务端 + Windows 客户端 + 网页版`
   - 选 **Public**（公开，别人才能看到）或 **Private**（私有）
3. **不要**勾选 "Add a README file"、".gitignore"、"license"——这三个文件本地已经有了，勾了会冲突
4. 点 **Create repository**

创建后会看到一个空仓库页面，上面有 Quick setup 提示，先放着。

---

## 第 3 步：安装 Git（如果电脑还没有）

1. 下载：https://git-scm.com/download/win
2. 双击安装，一路默认下一步即可
3. 装完后在任意文件夹空白处右键，能看到 **Git Bash Here** 就说明装好了

---

## 第 4 步：本地上传源码（4MB，很快）

用一个**干净的终端**（Git Bash 或 PowerShell 都行）依次执行：

```bash
cd D:/workbuddy/2026-11-13-15-15-08/changlian-opensource

git init
git config user.name "CGWYF"
git config user.email "您的GitHub注册邮箱"
git add .
git commit -m "Initial release: Changlian v1.11.6"
git branch -M main
git remote add origin https://github.com/cgwyf/changlian-chat.git
git push -u origin main
```

执行 `git push` 时会弹出 GitHub 登录窗口：

- 网页版方式：浏览器自动打开授权页，点 **Authorize** 即可
- 如果要求输密码：GitHub 已不支持账号密码，需用 **Personal Access Token**（见下方补充）

上传完成后刷新网页，就能看到源码了。

---

## 第 5 步：把两个安装包放到 GitHub Releases（推荐方式）

GitHub 仓库里**不建议**直接放 exe 和 zip（仓库会变大、克隆变慢）。正确做法是放到 **Releases**：

1. 在仓库页面右侧点 **Releases** → **Create a new release**
2. **Tag version**：填 `v1.11.6`
3. **Release title**：填 `畅联 v1.11.6`
4. 描述里写清楚：
   `Windows x64。① 先在任意一台常开电脑上部署 changlian-server-v1.11.6.zip（解压后用管理员运行 CL-AUTOSTART.bat）；② 同事安装 畅联 Setup 1.11.6.exe 并填服务端 IP。详细步骤见 README。`
5. 把以下 **两个文件**都拖到下方的上传框（或点 **Attach binaries** 选择）：
   - `dist/changlian-server-v1.11.6.zip` —— 服务端部署包（约 34MB，解压即用）
   - `dist/畅联 Setup 1.11.6.exe` —— Windows 客户端安装包（约 80MB）
6. 点 **Publish release**

这样别人在仓库首页右侧就能看到 Releases 入口，两个下载都在同一个页面里。**只下 exe 是连不上的，务必让用户两个都看到。**

> 提示：GitHub 单个 Release 附件上限通常是 2GB，80MB 没问题；免费账号仓库总大小建议控制在 1GB 以内，源码仓库只有 4MB，完全安全。

---

## 补充：如果 push 时要求输密码（Personal Access Token）

GitHub 从 2021 年起禁止用账号密码推送，需要用令牌：

1. 打开 https://github.com/settings/tokens
2. 点 **Generate new token** → **Generate new token (classic)**
3. Note 填 `changlian-upload`，Expiration 选 90 days
4. 勾选 **repo** 权限（只需这一项）
5. 点 **Generate token**，**立刻复制**那串字符（只显示一次）
6. 在第 4 步 `git push` 弹出登录框时：
   - Username 填 GitHub 用户名
   - Password 填刚才复制的令牌（不是账号密码）

---

## 上传后的检查清单

- [ ] 仓库首页能看到 README.md 和 4 张截图
- [ ] LICENSE 文件显示为 AGPL-3.0
- [ ] 没有 `data/`、`uploads/`、`dist/`、`node_modules/` 目录
- [ ] Releases 里同时有服务端 zip 和客户端 exe 两个文件可下载
- [ ] 搜「华路兴」搜不到任何结果

---

## 常见报错

| 报错 | 原因 | 解决 |
|---|---|---|
| `remote: Repository not found` | 仓库名或用户名写错 | 检查第 2 步的仓库地址 |
| `failed to push some refs` | 远端有本地没有的文件（比如误勾了 README） | 先 `git pull origin main --allow-unrelated-histories` 再 push |
| `Author identity unknown` | 没配用户名邮箱 | 执行第 4 步的 `git config` 两条 |
| push 时一直要密码 | 用了账号密码 | 用上面补充里的 Token |
| 中文文件名乱码 | Git 默认转义中文 | 执行 `git config core.quotepath false` |
