/**
 * 构建「畅联服务端安全升级包」
 *
 * 用途：给【已经在运行】的服务端升级版本。
 * 核心原则：包内【绝不包含 data / uploads / logs】目录。
 *          解压覆盖时只替换程序文件，服务器上的人员(users.json)、
 *          部门(org.json)、聊天(messages.json)、上传文件、配置一律不动。
 *
 * 产物：dist/畅联服务端安全升级包_vX.X.X/  +  .zip
 *
 * 用法：
 *   node tools/build-server-upgrade.js            完整程序包（含 node 运行时 + 依赖，推荐）
 *   node tools/build-server-upgrade.js --lite     精简包（只带 server.js/前端/更新包/脚本，几 MB）
 *   node tools/build-server-upgrade.js --no-updates  不带客户端安装包
 *
 * 与 build-server-bundle.js 的区别：
 *   完整部署包 = 全新机器/彻底重装用，带 data 快照（会覆盖服务器数据！）
 *   安全升级包 = 已运行服务器升级用，不带 data（绝不覆盖服务器数据）
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const VERSION = pkg.version;
const args = process.argv.slice(2);
const LITE = args.includes('--lite');
const NO_UPDATES = args.includes('--no-updates');
const BUNDLE = '畅联服务端安全升级包_v' + VERSION;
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

// 递归收集运行时依赖
const deps = new Set();
function collect(name) {
  if (deps.has(name)) return;
  const file = path.join(ROOT, 'node_modules', name, 'package.json');
  if (!fs.existsSync(file)) fail('缺少运行时依赖：' + name + '，请先 npm install');
  deps.add(name);
  const p = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.keys(p.dependencies || {}).forEach(collect);
}
['express', 'ws', 'multer'].forEach(collect);

log('清理旧产物…');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// 1) 主程序
copyFile(path.join(ROOT, 'server.js'), path.join(OUT, 'server.js'));
const bundlePkg = {
  name: 'changlian-chat-server', version: VERSION, private: true,
  description: '畅联 · 服务端安全升级包（不含任何业务数据）', main: 'server.js',
  scripts: { start: 'node\\node.exe server.js' }, dependencies: {},
};
for (const name of [...deps].sort()) {
  const p = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', name, 'package.json'), 'utf8'));
  bundlePkg.dependencies[name] = p.version;
}
fs.writeFileSync(path.join(OUT, 'package.json'), JSON.stringify(bundlePkg, null, 2) + '\n');

// 2) 前端
log('复制前端页面…');
copyDir(path.join(ROOT, 'public'), path.join(OUT, 'public'), (n) => /\.bak-/.test(n));

// 3) 客户端在线更新包
fs.mkdirSync(path.join(OUT, 'updates'), { recursive: true });
const manifestPath = path.join(ROOT, 'updates', 'manifest.json');
if (fs.existsSync(manifestPath)) {
  copyFile(manifestPath, path.join(OUT, 'updates', 'manifest.json'));
  if (!NO_UPDATES) {
    const mf = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (mf.file && fs.existsSync(path.join(ROOT, 'updates', mf.file))) {
      log('复制客户端安装包 ' + mf.file + '…');
      copyFile(path.join(ROOT, 'updates', mf.file), path.join(OUT, 'updates', mf.file));
    }
  }
}

// 4) 启动/维护脚本
const SCRIPTS_DIR = path.join(ROOT, 'tools', 'server-scripts');
const SERVER_SCRIPTS = [
  'CL-START.bat', 'CL-CHECK.bat', 'CL-STOP.bat',
  'CL-FIREWALL.bat', 'CL-AUTOSTART.bat',
  'cl-start.js', 'show-ip.js',
];
SERVER_SCRIPTS.forEach((f) => {
  const src = path.join(SCRIPTS_DIR, f);
  if (!fs.existsSync(src)) fail('缺少脚本资源：tools/server-scripts/' + f);
  copyFile(src, path.join(OUT, f));
});

// 5) Node 运行时与依赖（精简包跳过）
if (LITE) {
  log('精简模式：不带 node 运行时与 node_modules（要求服务器已装过完整版）…');
} else {
  log('复制免安装 Node 运行时…');
  copyFile(process.execPath, path.join(OUT, 'node', 'node.exe'));
  log('复制运行时依赖（' + deps.size + ' 个包）…');
  const skipNames = /^(test|tests|examples?|benchmark|docs|coverage|fixtures|\.github)$/i;
  for (const name of deps) {
    copyDir(path.join(ROOT, 'node_modules', name), path.join(OUT, 'node_modules', name),
      (n) => skipNames.test(n) || /\.(md|map)$/i.test(n) || /^LICENSE/i.test(n));
  }
}

// 6) 升级说明（重点强调 data 不能动）
const readmeText = [
  '畅联 · 服务端【安全升级包】  v' + VERSION,
  '畅联开源社区',
  '==========================================================',
  '',
  '【这个包是干什么用的】',
  '* 只更新程序本身（server.js、网页、启动脚本、在线更新包）。',
  '* 【本包内没有 data 文件夹，也没有 uploads 文件夹 —— 这是正常的，不是缺文件！】',
  '* 服务器上的人员、部门、聊天记录、上传文件、所有配置，全部保持原样，一个都不会少。',
  '',
  '【升级步骤（在服务端电脑上操作）】',
  '1. 双击「CL-STOP.bat」停掉当前服务（避免文件被占用）。',
  '2. 把本包里的【所有文件和文件夹】拷到服务端安装目录（例如 D:\\畅联服务端）。',
  '   弹出"是否覆盖"时，全部选"是/覆盖"。',
  '3. 【重要】不要删除安装目录里原有的 data 和 uploads 文件夹！',
  '   覆盖式拷贝只会替换同名文件，不会删 data；只要别手动删，人员数据就绝对安全。',
  '4. 双击「CL-START.bat」重新启动服务。',
  '5. 客户端重新打开即可，版本号显示 v' + VERSION + '。',
  '',
  '【万一误删了 data 怎么办】',
  '* data 里最关键的是这几个文件，务必保留：',
  '  users.json —— 所有账号和人员（姓名、部门、角色、密码）',
  '  org.json   —— 公司名和部门架构',
  '  messages.json —— 全部聊天记录',
  '  config.json / public-config.json / msg-backup-config.json —— 系统设置',
  '  msg-backups 文件夹 —— 聊天记录自动备份',
  '* 只要这些文件还在，把旧 data 拷回去，重启服务即可完全恢复。',
  '',
  '【和"完整部署包"的区别 —— 别用错】',
  '* 完整部署包：给【全新服务器/彻底重装】用，里面带了一份 data 快照。',
  '  如果拿它去覆盖正在用的服务器，会把服务器上后来加的人员、聊天【覆盖回旧快照】！',
  '* 安全升级包（本包）：给【已经在运行的服务器升级】用，不带 data，永远不会冲掉数据。',
  '* 一句话：升级用本包，重装才用完整包。',
  '',
  '【常用检查】',
  '* 看状态/地址：双击「CL-CHECK.bat」。',
  '* 设开机自启：右键「CL-AUTOSTART.bat」→ 以管理员身份运行一次即可。',
  '* 运行日志在 logs\\server.log。',
  (LITE
    ? '* 本包是精简版：不含 node 运行时和依赖，请先确认服务器已装过完整版。\n'
    : '* 本包自带 Node 运行时，目标电脑不需要另装 Node.js。'),
  '* 本包版本 v' + VERSION + ' 与客户端 v' + VERSION + ' 一致。',
  '',
  '版本：' + VERSION + '    生成时间：' + new Date().toLocaleString('zh-CN'),
].join('\r\n');
fs.writeFileSync(path.join(OUT, '升级说明.txt'), readmeText);

// 7) 安全自检：包内绝不允许出现 data / uploads / logs
const files = [];
(function walk(dir, base) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base);
    else files.push(path.relative(base, p).replace(/\\/g, '/'));
  }
})(OUT, OUT);
const banned = files.filter((f) => /^(data|uploads|logs)(\/|$)/i.test(f));
if (banned.length) fail('安全自检未通过，包内出现了数据目录：' + banned.join(', '));
log('安全自检通过：包内无 data / uploads / logs');

log('正在压缩 zip…');
try {
  execFileSync('powershell', [
    '-NoProfile', '-Command',
    'Compress-Archive -LiteralPath "' + OUT + '" -DestinationPath "' + ZIP + '" -Force',
  ], { cwd: ROOT, stdio: 'ignore', timeout: 300000 });
} catch (e) {
  log('zip 压缩失败，仅保留文件夹产物（可手动压缩）');
}

console.log('\n升级包：' + path.relative(ROOT, OUT));
console.log('压缩包：' + (fs.existsSync(ZIP) ? path.relative(ROOT, ZIP) + '  (' + Math.round(fs.statSync(ZIP).size / 1048576) + ' MB)' : '未生成'));
console.log('文件数：' + files.length + '    依赖包：' + deps.size + '    模式：' + (LITE ? '精简' : '完整'));
console.log('数据目录检查：√ 无 data / uploads / logs');
