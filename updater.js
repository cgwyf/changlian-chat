/* 畅联 - 静默更新器
 * 由主进程以 Node 模式（ELECTRON_RUN_AS_NODE=1）拉起，独立进程。
 * 职责：等旧客户端退出 → 静默安装新版本 → 重新打开客户端。
 * 参数：argv[2] 安装包路径  argv[3] 目标 exe 路径  argv[4] 旧进程 pid
 *       argv[5] 安装目录    argv[6..] 需要透传给新客户端的启动参数
 */
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const installer = process.argv[2] || '';
const exe = process.argv[3] || '';
const oldPid = Number(process.argv[4]) || 0;
const installDir = process.argv[5] || path.dirname(exe);
const rawArgs = process.argv.slice(6);
// --runner=... 是本更新器自身副本（cl-updater.exe）路径，完成后删除
let runner = '';
const keepArgs = rawArgs.filter((a) => {
  if (String(a).indexOf('--runner=') === 0) { runner = String(a).slice(9); return false; }
  return true;
});

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return false; } }

const logFile = path.join(path.dirname(exe), 'update-log.txt');
function note(s) {
  try { fs.appendFileSync(logFile, new Date().toLocaleString() + ' ' + s + '\n'); } catch (e) {}
}

(async () => {
  note('=== updater start === pid=' + oldPid + ' installer=' + installer);
  // 1. 等旧主进程退出（最多 60 秒），否则安装会因 exe 被占用失败
  for (let i = 0; i < 300 && alive(oldPid); i++) await sleep(200);
  note('old client exited');
  await sleep(900); // 等子进程/句柄释放
  if (!installer || !fs.existsSync(installer)) { note('installer missing, abort'); return; }

  // 2. 静默安装。NSIS 支持 /S；不传 /D，让安装包用注册表记忆的上次安装目录
  //    （避免 /D=路径 含空格时被 Node 加引号、导致 NSIS 把引号算进路径的坑）
  try {
    await new Promise((resolve) => {
      let done = false;
      const finish = (tag) => { if (!done) { done = true; note('installer ' + tag); resolve(); } };
      const child = spawn(installer, ['/S'], { windowsHide: true, stdio: 'ignore' });
      child.on('exit', (code) => finish('exit code=' + code));
      child.on('error', (e) => finish('error ' + e.message));
      setTimeout(() => finish('timeout'), 240000); // 4 分钟兜底
    });
  } catch (e) { note('installer exception ' + e.message); }
  await sleep(1200);

  // 3. 删除临时更新器副本（自己删自己：Windows 下需延后到进程退出后）
  if (runner && runner !== exe && path.basename(runner).toLowerCase() === 'cl-updater.exe') {
    const delScript = path.join(installDir, 'cl-cleanup.js');
    try {
      fs.writeFileSync(delScript,
        "setTimeout(function(){try{require('fs').unlinkSync(" + JSON.stringify(runner) + ")}catch(e){};" +
        "try{require('fs').unlinkSync(" + JSON.stringify(delScript) + ")}catch(e){};},800);");
      spawn(process.execPath, [delScript], {
        env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
        detached: true, stdio: 'ignore', windowsHide: true,
      }).unref();
    } catch (e) { note('cleanup setup error ' + e.message); }
  }

  // 4. 重启安装后的新版本（保留 --start-minimized 等启动参数）
  try {
    const child = spawn(exe, keepArgs, {
      detached: true,
      stdio: 'ignore',
      windowsHide: keepArgs.indexOf('--start-minimized') >= 0,
    });
    child.unref();
    note('restarted exe with args=' + JSON.stringify(keepArgs));
  } catch (e) { note('restart error ' + e.message); }
  note('=== updater done ===');
})();
