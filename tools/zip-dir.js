/**
 * 把目录打成 zip（中文文件名安全，绕开 PowerShell Compress-Archive 的句柄占用问题）
 * 用法：node tools/zip-dir.js <源目录> <目标zip>
 */
const fs = require('fs');
const path = require('path');
const archiver = require('archiver');

const src = process.argv[2];
const dst = process.argv[3];
if (!src || !dst) { console.error('用法：node tools/zip-dir.js <源目录> <目标zip>'); process.exit(1); }
const srcAbs = path.resolve(src);
const dstAbs = path.resolve(dst);
if (!fs.existsSync(srcAbs) || !fs.statSync(srcAbs).isDirectory()) { console.error('源目录不存在：' + srcAbs); process.exit(1); }
fs.mkdirSync(path.dirname(dstAbs), { recursive: true });
if (fs.existsSync(dstAbs)) fs.unlinkSync(dstAbs);

const output = fs.createWriteStream(dstAbs);
const archive = archiver('zip', { zlib: { level: 9 } });
let error = null;
output.on('close', () => {
  if (error) { console.error('[失败] ' + error.message); process.exit(1); }
  console.log('[完成] ' + dstAbs + '  (' + (archive.pointer() / 1048576).toFixed(1) + ' MB)');
});
output.on('error', (e) => { error = e; });
archive.on('error', (e) => { error = e; });
archive.on('warning', (e) => { console.warn('[警告] ' + e.message); });
archive.directory(srcAbs, path.basename(srcAbs));
archive.pipe(output);
archive.finalize();
