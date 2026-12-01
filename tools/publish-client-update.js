/**
 * 发布客户端在线更新包
 * 用法：npm run pack 生成安装包后，执行
 *   node tools/publish-client-update.js "本次更新说明"
 * 会把 dist/畅联 Setup <package.json版本号>.exe 登记到 updates/manifest.json，
 * 同事端打开畅联即可看到「客户端有新版本」，自己下载安装。
 * 首次初始化可用 --version=1.9.79 指定当前已安装壳版本（不触发升级）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const UPDATE_DIR = path.join(ROOT, 'updates');
const MANIFEST = path.join(UPDATE_DIR, 'manifest.json');

function fail(msg) { console.error('[发布失败] ' + msg); process.exit(1); }

let pkg;
try { pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')); }
catch (e) { fail('读不到 package.json'); }
const args = process.argv.slice(2);
let versionOverride = '';
args.forEach((a, i) => {
  if (a.indexOf('--version=') === 0) versionOverride = a.slice(10);
  else if (a === '--version') versionOverride = args[i + 1] || '';
});
const version = String(versionOverride || pkg.version || '').trim();
if (!version) fail('package.json 里没有版本号');

const fileName = '畅联 Setup ' + version + '.exe';
const src = path.join(ROOT, 'dist', fileName);
if (!fs.existsSync(src)) fail('找不到安装包：dist/' + fileName + '\n请先执行 npm run pack');

fs.mkdirSync(UPDATE_DIR, { recursive: true });
const dst = path.join(UPDATE_DIR, fileName);
if (!fs.existsSync(dst)) {
  console.log('[发布] 复制安装包到 updates/ ...');
  fs.copyFileSync(src, dst);
}

const stat = fs.statSync(dst);
const sha512 = crypto.createHash('sha512').update(fs.readFileSync(dst)).digest('hex');
const notes = args.filter((a) => a.indexOf('--') !== 0 && a !== versionOverride).join(' ').trim();
// 基线版本只在首次发布时写入，后续发布保持不动：老壳读不到自身版本时按基线判断是否需要升级
let baseline = version;
try {
  const old = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
  if (old && /^\d+(\.\d+)*$/.test(String(old.baseline || ''))) baseline = String(old.baseline);
} catch (e) {}
const manifest = {
  version,
  baseline,
  file: fileName,
  size: stat.size,
  sha512,
  notes,
  publishedAt: new Date().toISOString(),
};
fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
console.log('[发布完成] 客户端 v' + version + ' 已上线');
console.log('  安装包 : updates/' + fileName + ' (' + (stat.size / 1048576).toFixed(1) + ' MB)');
console.log('  校验码 : sha512 ' + sha512.slice(0, 16) + '…');
console.log('  说明   : ' + (manifest.notes || '（无）'));
console.log('同事端打开畅联即会提示更新；若没弹，点左下角「关于」→「检查客户端更新」。');
