/**
 * 构建「畅联服务端部署包」（开源版 · 解压即用）
 *
 * 产物：dist/changlian-server-v<版本号>/  +  dist/changlian-server-v<版本号>.zip
 * 内容：免安装 Node 运行时、精简运行时依赖、网页版前端、后台启动脚本、空数据目录。
 * 特点：不含任何账号、聊天记录或企业信息；首次启动自动初始化 admin 账号与通用部门。
 *
 * 用法：node tools/build-server-bundle.js
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const VERSION = require(path.join(ROOT, 'package.json')).version;
const BUNDLE = 'changlian-server-v' + VERSION;
const OUT = path.join(ROOT, 'dist', BUNDLE);
const ZIP = path.join(ROOT, 'dist', BUNDLE + '.zip');

function log(msg) { console.log('  ' + msg); }
function fail(msg) { console.error('[错误] ' + msg); process.exit(1); }
function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
function copyDir(src, dst, skip) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip && skip(e.name)) continue;
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d, skip);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

// 递归收集服务端运行时依赖
const deps = new Set();
function collect(name) {
  if (deps.has(name)) return;
  const file = path.join(ROOT, 'node_modules', name, 'package.json');
  if (!fs.existsSync(file)) fail('缺少运行时依赖：' + name + '，请先 npm install express ws multer');
  deps.add(name);
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.keys(p.dependencies || {}).forEach(collect);
}
['express', 'ws', 'multer'].forEach(collect);

log('清理旧产物…');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// 1) 免安装 Node 运行时（目标电脑不需要装 Node.js）
log('复制免安装 Node 运行时…');
copyFile(process.execPath, path.join(OUT, 'node', 'node.exe'));

// 2) 精简依赖（跳过文档与测试目录）
log('复制运行时依赖（' + deps.size + ' 个包）…');
const skipNames = /^(test|tests|examples?|benchmark|docs|coverage|fixtures|\.github)$/i;
for (const name of deps) {
  copyDir(path.join(ROOT, 'node_modules', name), path.join(OUT, 'node_modules', name),
    (n) => skipNames.test(n) || /\.(md|map)$/i.test(n) || /^LICENSE/i.test(n));
}

// 3) 服务端主程序与精简 package.json
copyFile(path.join(ROOT, 'server.js'), path.join(OUT, 'server.js'));
const bundlePkg = {
  name: 'changlian-server', version: VERSION, private: true,
  description: 'Changlian self-hosted server bundle', main: 'server.js',
  scripts: { start: 'node\\node.exe server.js' }, dependencies: {}
};
for (const name of [...deps].sort()) {
  const p = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', name, 'package.json'), 'utf8'));
  bundlePkg.dependencies[name] = p.version;
}
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify(bundlePkg, null, 2) + '\n');

// 4) 网页版前端（排除备份文件）
log('复制网页版前端…');
copyDir(path.join(ROOT, 'public'), path.join(OUT, 'public'), (n) => /\.bak-/.test(n));

// 5) 空数据目录：首次启动由 server.js 自动创建 admin 账号与默认部门
log('创建空数据目录（不含任何账号与聊天记录）…');
for (const d of ['data', 'uploads', 'logs', 'updates']) fs.mkdirSync(path.join(OUT, d), { recursive: true });
fs.writeFileSync(path.join(OUT, 'data', '.gitkeep'), '');
fs.writeFileSync(path.join(OUT, 'uploads', '.gitkeep'), '');
fs.writeFileSync(path.join(OUT, 'updates', 'README.txt'),
  '如需客户端在线更新，把 manifest.json 与对应的客户端安装包放在本目录；\r\n' +
  '不放也不会影响聊天，只是客户端不会收到更新提示。\r\n');

// 6) 启动 / 状态 / 停止 / 防火墙 / 自启脚本（全部英文名，避免 GBK 乱码）
const SCRIPTS_DIR = path.join(ROOT, 'tools', 'server-scripts');
const SERVER_SCRIPTS = [
  'CL-START.bat', 'CL-CHECK.bat', 'CL-STOP.bat',
  'CL-FIREWALL.bat', 'CL-AUTOSTART.bat', 'cl-start.js', 'show-ip.js'
];
SERVER_SCRIPTS.forEach((f) => {
  const src = path.join(SCRIPTS_DIR, f);
  if (!fs.existsSync(src)) fail('缺少启动脚本资源：tools/server-scripts/' + f);
  copyFile(src, path.join(OUT, f));
});

// 7) 部署说明
const readmeText = [
  '畅联（Changlian）· 服务端部署包  v' + VERSION,
  '==========================================================',
  '',
  '【这个包是干什么的】',
  '* 畅联是「服务端 + 客户端」架构：光给同事装客户端 exe 是连不上的，',
  '  必须先有一台电脑（服务器）运行本包里的服务端，大家才能聊天。',
  '* 本包自带 Node 运行时和网页版前端，解压即用，目标电脑不用装 Node.js。',
  '* 本包不含任何账号、部门人员或聊天记录，是全新空服务端。',
  '',
  '【第一次部署，三步】',
  '1. 把整个文件夹拷到服务端电脑（例如 D:\\changlian-server）。',
  '2. 右键「CL-AUTOSTART.bat」→ 以管理员身份运行，弹 UAC 点「是」。',
  '   这一个脚本会一次做完三件事：放行防火墙 + 创建开机自启任务 + 立即启动服务。',
  '3. 服务端在后台静默运行，不会出现黑窗口。之后每次开机都会自动启动。',
  '',
  '【同事客户端填什么】',
  '* 双击「CL-CHECK.bat」，窗口里会显示同事该填的局域网地址。',
  '* 客户端首次启动填写服务端地址：只填 IP（如 192.168.1.100），',
  '  或填完整地址 http://192.168.1.100:4000，两种都可以。',
  '* 每台客户端只需填一次，之后会自动记住。',
  '* 同事也可以直接用浏览器访问 http://<服务器IP>:4000 使用网页版。',
  '',
  '【首次登录】',
  '* 浏览器打开 http://<服务器IP>:4000，用 admin / admin123 登录。',
  '* 登录后请立即在管理后台修改密码，并添加本公司的账号与部门。',
  '',
  '【日常使用】',
  '* 服务端电脑必须常开机；关机 = 全员离线。',
  '* 想看状态 / 地址：双击「CL-CHECK.bat」。',
  '* 要停服务：双击「CL-STOP.bat」。',
  '* 只想放行防火墙或单独设置开机自启：分别右键运行 CL-FIREWALL.bat / CL-AUTOSTART.bat。',
  '* 运行日志在 logs\\server.log，出问题可查看。',
  '',
  '【数据与升级】',
  '* 所有数据都在 data 目录（账号、部门、聊天）和 uploads 目录（文件）。',
  '  备份 / 迁移服务器时把这两个目录整个拷走即可。',
  '* 升级版本时：先停服务，只覆盖 server.js、public 目录和 node 目录，',
  '  data 与 uploads 不要动，这样人员、部门、聊天记录都不会丢。',
  '* 聊天记录备份：服务端每天自动备份，管理员可在管理后台下载、恢复、删除。',
  '',
  '【常见问题】',
  '* 同事连不上：先双击「CL-CHECK.bat」确认运行中，再确认防火墙已放行 4000，',
  '  最后确认客户端填的 IP 是服务端电脑当前的局域网 IP。',
  '* IP 会变：服务端电脑建议用固定 IP 或 DHCP 保留地址；IP 变了要通知同事改地址。',
  '* 端口固定 4000，不要改；公司路由器/防火墙需放行该端口。',
  '* 外网访问：可通过内网穿透工具（frp / Cloudflare Tunnel 等）把 4000 映射出去，',
  '  建议配合 HTTPS 使用。',
  '',
  '版本：' + VERSION + '    生成时间：' + new Date().toLocaleString('zh-CN'),
  '源码与协议：AGPL-3.0 · https://github.com/cgwyf/changlian-chat',
].join('\r\n');
fs.writeFileSync(path.join(OUT, '部署说明.txt'), readmeText);

log('文件准备完成，正在压缩 zip…');
try {
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    'Compress-Archive -LiteralPath "' + OUT + '" -DestinationPath "' + ZIP + '" -Force',
  ], { cwd: ROOT, stdio: 'ignore', timeout: 300000 });
} catch (e) {
  log('zip 压缩失败，仅保留文件夹产物（可手动压缩）');
}

console.log('\n部署包：' + path.relative(ROOT, OUT));
console.log('压缩包：' + (fs.existsSync(ZIP) ? path.relative(ROOT, ZIP) + '  (' + Math.round(fs.statSync(ZIP).size / 1048576) + ' MB)' : '未生成'));
