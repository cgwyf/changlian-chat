/* 畅联 - Electron 桌面客户端主进程（远程加载界面 / 中文菜单） */
const { app, BrowserWindow, Menu, Tray, nativeImage, dialog, ipcMain, shell, desktopCapturer, screen, Notification } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { execFile, execFileSync, spawn } = require('child_process');
// 藏到托盘后仍要实时收消息：关掉 Chromium 的后台节流。
// 默认窗口隐藏时 Chromium 会把定时器 / WebSocket 回调拖慢数秒，表现就是「消息有延迟、声音慢半拍」。
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
// 版本统一从 package.json 读取，避免"关于/使用说明"里写死版本号滞后
let APP_VERSION = '';
try { APP_VERSION = require('./package.json').version || ''; } catch (e) {}

// 客户端更新回退为「手动模式」：不再在主进程后台检测/下载/静默安装。
// 发现新版本由前端 public/app.js 显示横幅，用户手动点击下载并自己安装。

const SERVER_FILE = path.join(app.getPath('userData'), 'server.json');
const DEFAULT_SERVER = 'http://192.168.1.100:4000';
let offlineFallback = false; // 主窗口是否已切到本地「连不上服务端」提示页，避免重复回退
let loadWatchdog = null;     // 加载看门狗：服务器关机时 TCP 会挂起很久，did-fail-load 不一定及时触发
let mainLoaded = false;      // 服务端主界面是否已成功加载

function readServer() {
  try { return JSON.parse(fs.readFileSync(SERVER_FILE, 'utf8')).url || ''; } catch (e) { return ''; }
}
function writeServer(url) {
  try { fs.writeFileSync(SERVER_FILE, JSON.stringify({ url })); } catch (e) {}
}

// 切到本地离线提示页（带地址、自动探测、重试、改地址入口）
function showOfflinePage() {
  if (offlineFallback || !win || win.isDestroyed()) return;
  offlineFallback = true;
  try { clearTimeout(loadWatchdog); } catch (e) {}
  try {
    win.loadFile(path.join(__dirname, 'offline.html'), {
      query: { server: readServer() || DEFAULT_SERVER },
    });
  } catch (err) {}
}
// 加载服务端主界面：重置标记、挂 8 秒看门狗。
// 关键：服务器电脑关机时，TCP 连接会一直挂起（不是立刻拒绝），did-fail-load 可能几十秒都不触发，
// 所以不能只靠失败事件——超时没进主界面就主动切离线页，杜绝白屏。
function loadServerURL(url) {
  offlineFallback = false;
  mainLoaded = false;
  try { clearTimeout(loadWatchdog); } catch (e) {}
  if (!win || win.isDestroyed()) return;
  loadWatchdog = setTimeout(() => {
    if (offlineFallback || mainLoaded || !win || win.isDestroyed()) return;
    showOfflinePage();
  }, 8000);
  win.loadURL(url);
}
// 探测服务端是否已恢复（离线页定时调用）
ipcMain.handle('probe-server', () => new Promise((resolve) => {
  const base = (readServer() || DEFAULT_SERVER).replace(/\/+$/, '');
  const url = base + '/api/health';
  let u;
  try { u = new URL(url); } catch (e) { return resolve(false); }
  const mod = u.protocol === 'https:' ? require('https') : require('http');
  const req = mod.get(url, (res) => { res.resume(); resolve(res.statusCode === 200); });
  req.on('error', () => resolve(false));
  req.setTimeout(2500, () => { try { req.destroy(); } catch (e) {} resolve(false); });
}));

// 文件默认保存位置（持久化；空表示用系统「下载」目录）
const DOWNLOAD_DIR_FILE = path.join(app.getPath('userData'), 'download-dir.json');
function readDownloadDir() {
  try { return JSON.parse(fs.readFileSync(DOWNLOAD_DIR_FILE, 'utf8')).dir || ''; } catch (e) { return ''; }
}
function writeDownloadDir(dir) {
  try { fs.writeFileSync(DOWNLOAD_DIR_FILE, JSON.stringify({ dir })); } catch (e) {}
}

let win = null;
let imageWin = null;     // 独立图片查看窗口
let spaceWin = null;     // 独立空间管理窗口（可拖出主程序，四角四边自由缩放）
let settingsWin = null;  // 独立设置窗口（可拖出主程序，四角四边自由缩放）
let searchWin = null;    // 独立查找聊天内容窗口（可拖出主程序，四角四边自由缩放）
let groupWin = null;     // 独立新建群聊窗口（可拖出主程序，四角四边自由缩放）
let groupAddWin = null;  // 独立添加群成员窗口（可拖出主程序，四角四边自由缩放）
let privateWin = null;   // 独立发起私聊窗口（可拖出主程序，四角四边自由缩放）
let groupAddPayload = null; // 主窗口传入的群信息（群ID/群名/现有成员）
let searchPayload = null; // 主窗口传入的搜索数据（消息/下载记录/性别/服务器地址）
let shotWin = null;      // 截图框选窗口
let hideOnShot = true;   // 截图时是否隐藏本窗口（默认隐藏，符合微信习惯）
let mainHiddenByShot = false;
let oneShotDownloadDir = ''; // 右键「下载到指定文件夹」选的目录，只对下一次下载生效
let tray = null;              // 任务栏右下角托盘图标
let isQuitting = false;       // 区分「关闭窗口缩到托盘」和「真的退出程序」
let trayIconNormal = null;    // 托盘正常图标（深蓝 logo）
let trayIconGlow = null;      // 托盘高亮图标（亮蓝底白 logo，用于无红色闪烁提醒）
let trayIconAlert = null;     // 旧：带红点图标（保留加载但不用于提醒闪烁）
let trayIconUnread = {};      // 旧：未读数字角标图标（保留加载但不再显示）
let trayUnread = 0;           // 当前未读条数
let trayBlinkTimer = null;    // 托盘闪烁定时器

// 加载本地引导页（首次 / 改地址时）
function loadBootstrap() {
  if (win) win.loadFile(path.join(__dirname, 'bootstrap.html'));
}
// 调用渲染进程里暴露的全局函数
function callPage(fn) {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(`(typeof window.${fn} === 'function') && window.${fn}()`, true).catch(() => {});
}

// 使用说明：独立可调整大小的窗口（内容由服务端 help.html 实时下发，改文案不用重装）
const HELP_WIN_FILE = path.join(app.getPath('userData'), 'help-window.json');
let helpWin = null;
function readHelpBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(HELP_WIN_FILE, 'utf8'));
    if (b && Number(b.width) >= 420 && Number(b.height) >= 320) return b;
  } catch (e) {}
  return { width: 620, height: 470 };
}
function showHelpDialog() {
  if (helpWin && !helpWin.isDestroyed()) { helpWin.show(); helpWin.focus(); return; }
  const b = readHelpBounds();
  helpWin = new BrowserWindow({
    width: b.width, height: b.height, x: b.x, y: b.y,
    minWidth: 420, minHeight: 320,
    title: '使用说明', resizable: true,
    backgroundColor: '#f7f9fc',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: {
      nodeIntegration: false, contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  helpWin.setMenu(null);
  const url = (readServer() || DEFAULT_SERVER).replace(/\/$/, '') + '/help.html?v=' + encodeURIComponent(APP_VERSION);
  let fellBack = false;
  helpWin.webContents.on('did-fail-load', () => {
    if (fellBack) return;
    fellBack = true;
    try { helpWin.loadFile(path.join(__dirname, 'public', 'help.html'), { query: { v: APP_VERSION } }); } catch (e) {}
  });
  helpWin.loadURL(url);
  helpWin.on('close', () => {
    try { if (helpWin && !helpWin.isDestroyed()) fs.writeFileSync(HELP_WIN_FILE, JSON.stringify(helpWin.getBounds())); } catch (e) {}
  });
  helpWin.on('closed', () => { helpWin = null; });
  helpWin.show();
}
function showAboutDialog() {
  if (!win || win.isDestroyed()) return;
  // 与主界面左下角「关于」完全一致：先把软件窗口显示并置顶，再在里面弹出同一个关于弹窗
  showMainWindow();
  try { win.show(); win.focus(); win.moveTop(); } catch (e) {}
  const fire = () => {
    try {
      win.webContents.executeJavaScript(
        "(function(){var b=document.getElementById('aboutBtn'); if(b&&b.onclick){b.onclick(); return 'ok';} return 'no';})()"
      ).then((r) => {
        if (r !== 'ok') {
          // 页面还没进主界面（例如停在登录页）：退回原生提示框
          dialog.showMessageBox({
            type: 'info', title: '关于', buttons: ['知道了'], message: '畅联 v' + APP_VERSION,
            detail: '畅联开源社区 · 内部沟通工具\n版权所有 © 2026 畅联开源社区',
          });
        } else {
          try { win.focus(); win.moveTop(); } catch (e) {}
        }
      }).catch(() => {});
    } catch (e) {}
  };
  // 延后一点再触发：先让窗口完成显示，避免弹窗被压在后面看不见
  setTimeout(fire, 220);
}

function buildMenu() {
  const template = [
    {
      label: '文件(&F)',
      submenu: [
        { label: '设置服务器地址…', click: () => loadBootstrap() },
        { label: '重新登录', click: () => callPage('__chatLogout') },
        { type: 'separator' },
        { label: '退出', role: 'quit' },
      ],
    },
    {
      label: '编辑(&E)',
      submenu: [
        { label: '撤销', role: 'undo' },
        { label: '重做', role: 'redo' },
        { type: 'separator' },
        { label: '剪切', role: 'cut' },
        { label: '复制', role: 'copy' },
        { label: '粘贴', role: 'paste' },
        { label: '全选', role: 'selectAll' },
      ],
    },
    {
      label: '视图(&V)',
      submenu: [
        { label: '重新加载', role: 'reload' },
        { label: '强制重新加载', role: 'forceReload' },
        { label: '开发者工具', role: 'toggleDevTools' },
        { type: 'separator' },
        { label: '放大', role: 'zoomIn' },
        { label: '缩小', role: 'zoomOut' },
        { label: '恢复默认缩放', role: 'resetZoom' },
        { type: 'separator' },
        { label: '全屏', role: 'togglefullscreen' },
      ],
    },
    {
      label: '窗口(&W)',
      submenu: [
        { label: '最小化', role: 'minimize' },
        { label: '关闭', role: 'close' },
      ],
    },
    {
      label: '帮助(&H)',
      submenu: [
        { label: '使用说明', click: () => showHelpDialog() },
        {
          label: '关于 畅联',
          click: () => showAboutDialog(),
        },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- 任务栏托盘：像微信一样常驻右下角 ----------
function showMainWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}
function toggleMainWindow() {
  if (!win || win.isDestroyed()) { createWindow(); return; }
  if (win.isVisible()) win.hide();
  else showMainWindow();
}

// 固定到 Windows 任务栏：先尝试系统 verb；新系统禁止自动固定时，打开快捷方式引导手动固定一次
function pinToTaskbar() {
  const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', '畅联.lnk');
  const exists = fs.existsSync(lnk);
  const script = [
    '$ErrorActionPreference = "SilentlyContinue"',
    '$lnk = $args[0]',
    'if (-not (Test-Path -LiteralPath $lnk)) { Write-Output "NO_LNK"; exit 0 }',
    '$sh = New-Object -ComObject Shell.Application',
    '$f = $sh.Namespace((Split-Path -Parent $lnk))',
    'if ($null -eq $f) { Write-Output "NO_NS"; exit 0 }',
    '$i = $f.ParseName((Split-Path -Leaf $lnk))',
    'if ($null -eq $i) { Write-Output "NO_ITEM"; exit 0 }',
    'foreach ($v in $i.Verbs()) {',
    '  $n = [string]$v.Name',
    '  if ($n -match "taskbar" -or $n -match "任务栏") { $v.DoIt(); Write-Output "PIN_OK"; exit 0 }',
    '}',
    'Write-Output "PIN_UNSUPPORTED"',
  ].join('\n');
  if (!exists) {
    dialog.showMessageBox(win, { type: 'warning', title: '未找到快捷方式', buttons: ['知道了'], message: '开始菜单里没有「畅联」快捷方式，请重装一次安装包后再试。' });
    return;
  }
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script, lnk], { windowsHide: true }, (err, stdout) => {
    const out = String(stdout || '');
    if (out.indexOf('PIN_OK') >= 0) {
      dialog.showMessageBox(win, { type: 'info', title: '已固定到任务栏', buttons: ['知道了'], message: '畅联已固定到 Windows 任务栏，以后点任务栏图标即可打开。' });
      return;
    }
    // 系统禁止程序自动固定（Win11 常见）：打开快捷方式位置，引导手动固定一次
    shell.showItemInFolder(lnk);
    dialog.showMessageBox(win, {
      type: 'info', title: '固定到任务栏', buttons: ['知道了'],
      message: 'Windows 不允许程序自动固定到任务栏。',
      detail: '已为您打开「畅联」快捷方式所在位置。\n请在选中的「畅联」图标上点【右键 → 固定到任务栏】，固定一次即可一直保留。',
    });
  });
}

function createTray() {
  if (tray) return;
  try {
    const iconPath = path.join(__dirname, 'assets', 'icon.ico');
    if (fs.existsSync(iconPath)) trayIconNormal = nativeImage.createFromPath(iconPath).resize({ width: 16, height: 16 });
    // 高亮提醒图标（亮蓝底白 logo，闪烁用；无红色，未读数只放 tooltip）
    const glowPath = path.join(__dirname, 'assets', 'icon-glow.png');
    if (fs.existsSync(glowPath)) trayIconGlow = nativeImage.createFromPath(glowPath).resize({ width: 16, height: 16 });
    const alertPath = path.join(__dirname, 'assets', 'icon-alert.png');
    if (fs.existsSync(alertPath)) trayIconAlert = nativeImage.createFromPath(alertPath).resize({ width: 16, height: 16 });
    // 加载未读数字角标图标（1-9 与 9+）
    for (let n = 1; n <= 9; n++) {
      const p = path.join(__dirname, 'assets', 'icon-unread-' + n + '.png');
      if (fs.existsSync(p)) trayIconUnread[n] = nativeImage.createFromPath(p).resize({ width: 16, height: 16 });
    }
    const morePath = path.join(__dirname, 'assets', 'icon-unread-more.png');
    if (fs.existsSync(morePath)) trayIconUnread.more = nativeImage.createFromPath(morePath).resize({ width: 16, height: 16 });
  } catch (e) {}
  tray = new Tray(trayIconNormal || nativeImage.createEmpty());
  tray.setToolTip('畅联');
  const menu = Menu.buildFromTemplate([
    { label: '显示 / 隐藏畅联', click: () => toggleMainWindow() },
    { type: 'separator' },
    { label: '使用说明', click: () => showHelpDialog() },
    { type: 'separator' },
    { label: '退出畅联', click: () => { isQuitting = true; if (tray) { tray.destroy(); tray = null; } app.quit(); } },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => toggleMainWindow());
  tray.on('double-click', () => showMainWindow());
}

// ---- 托盘未读提醒：图标无红色闪烁 + 悬停显示未读条数 ----
// 需求：来消息时图标本身闪烁提醒，不用红色角标；未读条数放到鼠标悬停提示里。
function stopTrayBlink() {
  if (trayBlinkTimer) { clearInterval(trayBlinkTimer); trayBlinkTimer = null; }
  // 停止闪烁后一律恢复普通图标（不再常驻红色数字角标）
  if (tray) tray.setImage(trayIconNormal || nativeImage.createEmpty());
}
function badgeIconFor(n) {
  // 兼容旧调用：提醒态图标统一返回高亮蓝图标（无红色），n 仅用于日志判断
  if (n <= 0) return trayIconNormal;
  return trayIconGlow || trayIconNormal;
}
function setTrayUnread(count) {
  trayUnread = Math.max(0, Number(count) || 0);
  // 诊断日志（仅托盘未读变化，最多保留 30 行，便于排查"消息来了没提醒"）
  // 注意：__dirname 指向只读的 app.asar 内部，写不进去；日志落到 exe 同级安装目录
  try {
    const log = path.join(path.dirname(app.getPath('exe')), 'tray-debug.log');
    let lines = [];
    if (fs.existsSync(log)) lines = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
    lines.push(new Date().toLocaleTimeString('zh-CN') + ' 未读=' + trayUnread + ' tray=' + (tray ? 'ok' : 'null') + ' 高亮=' + (trayIconGlow ? 'ok' : '缺失'));
    if (lines.length > 30) lines = lines.slice(-30);
    fs.writeFileSync(log, lines.join('\n') + '\n');
  } catch (e) {}
  if (!tray) return;
  if (trayUnread > 0) {
    // 未读条数只在鼠标悬停时显示
    tray.setToolTip('畅联 · ' + (trayUnread > 99 ? '99+' : trayUnread) + ' 条未读消息');
    // 闪烁：用同一个软件 logo 整体闪烁（显示 ↔ 消失），不是两张反差图标交替，全程无红色
    if (!trayBlinkTimer) {
      let show = true;
      trayBlinkTimer = setInterval(() => {
        if (!tray) return stopTrayBlink();
        show = !show;
        try { tray.setImage(show ? (trayIconNormal || nativeImage.createEmpty()) : nativeImage.createEmpty()); } catch (e) {}
      }, 600);
    }
  } else {
    stopTrayBlink();
    tray.setToolTip('畅联');
  }
}

// 自绘标题栏：系统原生按钮里「×」和最大化图标太像，改成醒目的红色关闭按钮
// 通过 dom-ready 注入，服务端下发的任意页面（登录/主界面/后台）都能统一显示，浏览器访问则不受影响
const TITLEBAR_INJECT = `
(function () {
  if (window.__ecTitleBarInstalled || document.getElementById('ecWinBar')) return;
  window.__ecTitleBarInstalled = true;
  var bar = document.createElement('div');
  bar.id = 'ecWinBar';
  bar.setAttribute('style', 'position:fixed;top:0;left:0;right:0;height:32px;z-index:60;background:#e0e0e0;border-bottom:1px solid #d0d0d0;display:flex;align-items:center;justify-content:flex-start;-webkit-app-region:drag;user-select:none;font-family:"Microsoft YaHei",sans-serif;');
  var logo = document.createElement('img');
  logo.src = '/company-logo.png';
  logo.alt = 'Logo';
  logo.setAttribute('style', 'width:21px;height:21px;object-fit:contain;margin-left:12px;margin-right:7px;');
  bar.appendChild(logo);
  var t = document.createElement('span');
  t.textContent = '畅联';
  t.setAttribute('style', 'font-size:13px;color:#333333;font-weight:600;letter-spacing:.5px;');
  bar.appendChild(t);
  var box = document.createElement('div');
  box.setAttribute('style', 'display:flex;height:100%;margin-left:auto;-webkit-app-region:no-drag;');
  function btn(title, icon, action, danger) {
    var b = document.createElement('button');
    b.type = 'button'; b.title = title;
    b.setAttribute('style', 'width:46px;height:32px;border:0;outline:0;display:flex;align-items:center;justify-content:center;cursor:pointer;background:transparent;color:#707070;');
    b.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round">' + icon + '</svg>';
    b.onmouseenter = function () { b.style.background = danger ? '#e74c3c' : '#d0d0d0'; b.style.color = danger ? '#fff' : '#333333'; };
    b.onmouseleave = function () { b.style.background = 'transparent'; b.style.color = '#707070'; };
    b.onclick = function (ev) { ev.preventDefault(); ev.stopPropagation(); if (window.api && window.api.winControl) window.api.winControl(action); };
    box.appendChild(b);
  }
  btn('最小化', '<path d="M5 12h14"/>', 'min', false);
  btn('最大化 / 还原', '<rect x="5.5" y="5.5" width="13" height="13" rx="1"/>', 'max', false);
  btn('关闭窗口（隐藏到托盘）', '<path d="M6 6l12 12M18 6L6 18"/>', 'close', true);
  bar.appendChild(box);
  document.body.appendChild(bar);
  document.body.style.boxSizing = 'border-box';
  document.body.style.paddingTop = '32px';
  bar.addEventListener('dblclick', function (ev) { if (ev.target.closest && ev.target.closest('button')) return; if (window.api && window.api.winControl) window.api.winControl('max'); });
})();
`;

function injectTitleBar() {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(TITLEBAR_INJECT, true).catch(() => {});
}

// 左下角版本显示客户端壳版本（用户真正关心的「我装的是哪个版本」）。
// 前端 checkVersion() 会用服务端版本覆盖 verInfo，这里用定时代入 + MutationObserver 锁定回客户端版本。
// 注入随壳更新生效，无需改服务端前端文件。
function versionInjectScript() {
  return '(function(){' +
    'var want=' + JSON.stringify('畅联 v' + APP_VERSION) + ';' +
    'function apply(){var el=document.getElementById("verInfo");if(el&&el.textContent!==want)el.textContent=want;}' +
    'apply();' +
    'setInterval(apply,1500);' +
    'try{var t=document.getElementById("verInfo");if(t){new MutationObserver(apply).observe(t,{childList:true,subtree:true,characterData:true});}}catch(e){}' +
    '})();';
}
function injectShellVersion() {
  if (!win || win.isDestroyed()) return;
  win.webContents.executeJavaScript(versionInjectScript(), true).catch(() => {});
}

// 关闭所有辅助窗口（主窗口隐藏到托盘时调用，避免脱离主程序的窗口残留）
function closeAuxWindows() {
  for (const w of [settingsWin, helpWin, searchWin, groupWin, groupAddWin, privateWin, imageWin, spaceWin, shotWin]) {
    try { if (w && !w.isDestroyed()) w.close(); } catch (e) {}
  }
}

function createWindow(showOnCreate) {
  win = new BrowserWindow({
    show: showOnCreate !== false, // 开机自启时传 false：静默在托盘运行，不弹主窗口
    width: 1000,
    height: 700,
    minWidth: 820,
    minHeight: 600,
    title: '畅联',
    titleBarStyle: 'hidden', // 隐藏系统标题栏，改由页面注入清晰可辨的自绘按钮
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    backgroundColor: '#eef1f5',
    webPreferences: {
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: false, // preload 里要 require('./package.json') 读客户端版本号，不能开沙箱
      webSecurity: false, // 允许客户端跨域连接公司服务端
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  if (typeof win.setWindowButtonVisibility === 'function') win.setWindowButtonVisibility(false); // 不显示系统那组易混淆的按钮
  // 窗口藏到托盘后，渲染进程也要保持全速运行，保证消息和托盘角标即时到达
  try { win.webContents.setBackgroundThrottling(false); } catch (e) {}
  win.webContents.on('dom-ready', () => { injectTitleBar(); injectShellVersion(); });
  // 服务端没开机/没起服务时，直接 loadURL 会连出一片空白。这里捕获加载失败，
  // 切到本地离线提示页（带地址、自动探测、重试、改地址入口），不再白屏。
  win.webContents.on('did-fail-load', (e, errorCode, errorDesc, validatedURL, isMainFrame) => {
    if (!isMainFrame) return;
    // -3 = ERR_ABORTED（正常跳转取消）；本地页失败也不再回退，避免死循环
    if (errorCode === -3) return;
    const target = String(validatedURL || '');
    if (/^file:/i.test(target)) return;
    showOfflinePage();
  });
  // 服务端主界面真正加载完成 → 取消看门狗（本地离线页不算）
  win.webContents.on('did-finish-load', () => {
    try {
      const u = String(win.webContents.getURL() || '');
      if (/^https?:/i.test(u) && !offlineFallback) {
        mainLoaded = true;
        clearTimeout(loadWatchdog);
      }
    } catch (e) {}
  });
  let url = readServer();
  if (!url) { url = DEFAULT_SERVER; writeServer(url); }
  loadServerURL(url);
  // 从资源管理器拖文件进窗口时，Chromium 默认会把文件当成 file:// 导航打开，
  // 页面被替换掉，表现就是「拖进去没反应」。这里一律拦掉非 http(s) 的跳转。
  win.webContents.on('will-navigate', (e, target) => {
    if (!/^https?:\/\//i.test(target || '')) e.preventDefault();
  });
  win.webContents.on('will-redirect', (e, target) => {
    if (!/^https?:\/\//i.test(target || '')) e.preventDefault();
  });

  // 原生下载：默认保存到「下载」目录；右键「下载到指定文件夹」可临时改一次目录
  win.webContents.session.on('will-download', (e, item) => {
    const url = item.getURL();
    const isBlob = /^blob:/i.test(url);
    if (!/^https?:\/\//i.test(url) && !isBlob) return; // data: 等前端自处理的下载不接管
    const filename = item.getFilename() || '下载文件';
    const chooseSavePath = () => {
      const dlDir = oneShotDownloadDir || readDownloadDir() || app.getPath('downloads');
      oneShotDownloadDir = ''; // 指定目录只对本次下载生效
      let p = path.join(dlDir, filename);
      if (fs.existsSync(p)) {
        const ext = path.extname(filename), base = path.basename(filename, ext);
        p = path.join(dlDir, base + '_' + Date.now() + ext); // 不覆盖已有文件
      }
      return p;
    };
    if (isBlob) {
      // blob: 下载（旧壳/网页兜底：P2P 中转分片在内存里攒完后落盘）也必须直接落盘，
      // 否则 Electron 默认弹「另存为」，用户会以为还要手动保存一次。
      try { item.setSavePath(chooseSavePath()); } catch (err) {}
      return; // 这类下载由前端自行管理进度，不再推 dl-* 事件
    }
    let savePath = '';
    try { savePath = chooseSavePath(); item.setSavePath(savePath); } catch (err) { savePath = ''; }
    const post = (channel, extra) => {
      if (!win || win.isDestroyed()) return;
      win.webContents.send(channel, Object.assign({ url, filename, savePath }, extra || {}));
    };
    post('dl-start', { total: item.getTotalBytes() });
    item.on('updated', () => {
      const total = item.getTotalBytes(), received = item.getReceivedBytes();
      post('dl-progress', { total, received, percent: total ? Math.min(99, Math.floor(received / total * 100)) : 0 });
    });
    item.on('done', (ev, state) => {
      post('dl-done', { state, savePath: item.getSavePath() || savePath });
    });
  });
  // 窗口获得焦点：停止托盘闪烁（用户已回来查看）
  win.on('focus', () => { if (trayBlinkTimer) stopTrayBlink(); });
  // 通知渲染进程窗口可见性：藏在托盘时来的消息即使属于当前会话也要计未读
  const postVisible = (v) => { if (win && !win.isDestroyed()) win.webContents.send('win-visible', v); };
  win.on('hide', () => postVisible(false));
  win.on('show', () => postVisible(true));
  win.on('minimize', () => postVisible(false));
  win.on('restore', () => postVisible(true));
  // 点右上角 × / 最小化都只是隐藏到托盘，程序继续运行；真正退出走托盘菜单「退出畅联」
  win.on('close', (e) => {
    if (!isQuitting) {
      e.preventDefault();
      closeAuxWindows(); // 主窗口藏到托盘时，设置/关于/查找等独立窗口一并关闭，避免孤零零留在桌面
      win.hide();
    }
  });
  win.on('closed', () => { win = null; });
}

// ---------- 屏幕截图：抓屏 → 全屏框选 → 裁剪回传 ----------
async function grabScreen() {
  // 按主屏真实分辨率抓，避免 1920x1080 缩放导致截图文字发虚
  const disp = screen.getPrimaryDisplay();
  const size = disp.size || { width: 1920, height: 1080 };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: size.width, height: size.height } });
  if (!sources || !sources.length) throw new Error('未找到屏幕');
  return sources[0].thumbnail.toDataURL();
}
function sendShotFrame() {
  if (!shotWin || shotWin.isDestroyed()) return;
  // 重新抓屏前先藏起截图窗口本身，否则会把自己（黑色遮罩+工具栏）拍进去
  shotWin.hide();
  setTimeout(() => {
    grabScreen().then((dataUrl) => {
      if (shotWin && !shotWin.isDestroyed()) {
        shotWin.webContents.send('shot-frame', { dataUrl, hide: hideOnShot });
        shotWin.show();
      }
    }).catch((err) => {
      if (shotWin && !shotWin.isDestroyed()) {
        shotWin.webContents.send('shot-error', String(err && err.message || err));
        shotWin.show();
      }
    });
  }, 120);
}
function closeShot() {
  if (shotWin && !shotWin.isDestroyed()) shotWin.close();
  shotWin = null;
  if (mainHiddenByShot && win && !win.isDestroyed()) { win.show(); win.focus(); }
  mainHiddenByShot = false;
}
ipcMain.handle('start-screenshot', async () => {
  if (shotWin && !shotWin.isDestroyed()) { shotWin.focus(); return { ok: true }; }
  // 先隐藏主窗口再抓屏，避免把自己截进去
  if (hideOnShot && win && !win.isDestroyed() && win.isVisible()) { win.hide(); mainHiddenByShot = true; }
  await new Promise((r) => setTimeout(r, 260)); // 等窗口真正从屏幕上消失
  let dataUrl;
  try { dataUrl = await grabScreen(); }
  catch (err) {
    if (mainHiddenByShot && win && !win.isDestroyed()) { win.show(); mainHiddenByShot = false; }
    return { ok: false, error: String(err && err.message || err) };
  }
  shotWin = new BrowserWindow({
    width: 1000, height: 700, fullscreen: true, frame: false, alwaysOnTop: true,
    skipTaskbar: true, resizable: false, movable: false, show: false,
    backgroundColor: '#111111',
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });
  shotWin.loadFile(path.join(__dirname, 'screenshot.html'));
  shotWin.webContents.on('did-finish-load', () => {
    if (shotWin && !shotWin.isDestroyed()) shotWin.webContents.send('shot-frame', { dataUrl, hide: hideOnShot });
  });
  shotWin.on('closed', () => { shotWin = null; if (mainHiddenByShot && win && !win.isDestroyed()) { win.show(); win.focus(); } mainHiddenByShot = false; });
  shotWin.show();
  return { ok: true };
});
ipcMain.on('shot-toggle-hide', (e, hide) => {
  hideOnShot = !!hide;
  if (win && win.isDestroyed()) return;
  if (hideOnShot && win.isVisible()) { win.hide(); mainHiddenByShot = true; }
  else if (!hideOnShot && mainHiddenByShot) { win.show(); win.focus(); mainHiddenByShot = false; }
  setTimeout(sendShotFrame, 260); // 重新抓一帧，让勾选立即生效
});
ipcMain.on('shot-cancel', () => closeShot());
ipcMain.on('shot-confirm', (e, dataUrl) => {
  closeShot();
  if (win && !win.isDestroyed() && dataUrl) win.webContents.send('screenshot-captured', dataUrl);
});

// 标题栏窗口按钮：最小化 / 关闭都隐藏到托盘（任务栏不留图标，程序继续运行）
ipcMain.on('win-control', (e, action) => {
  if (!win || win.isDestroyed()) return;
  if (action === 'min' || action === 'close') {
    closeAuxWindows(); // 主窗口藏到托盘时，一并关掉设置等独立窗口，避免孤零零留在桌面
    win.hide();
  }
  else if (action === 'max') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
});

// 系统原生通知：不依赖网页 Notification 权限，藏到托盘也能弹窗；点击后唤起窗口并跳到对应会话
ipcMain.on('native-notify', (e, data) => {
  try {
    const d = data || {};
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: d.title || '畅联',
      body: d.body || '',
      icon: path.join(__dirname, 'assets', 'icon.ico'),
      silent: !!d.silent,
      timeoutType: 'default',
    });
    n.on('click', () => {
      showMainWindow();
      if (win && !win.isDestroyed() && d.sessionKey) win.webContents.send('notify-jump', d.sessionKey);
    });
    n.show();
  } catch (err) {}
});
// 渲染进程上报未读条数 → 托盘图标闪烁 + 悬停显示条数
ipcMain.on('set-tray-unread', (e, count) => setTrayUnread(count));
// 通知点击后跳到对应会话（渲染进程订阅）
ipcMain.on('notify-jump-back', (e, key) => {
  if (win && !win.isDestroyed()) win.webContents.send('notify-jump', key);
});

// 与渲染进程（bootstrap / app）通信
ipcMain.handle('get-server', () => readServer());
// 设置窗口是 file:// 独立窗口，localStorage 与主窗口(http 源)隔离，读不到登录凭证。
// 由主进程从主窗口读取 token / 用户信息，供设置窗口的备份等需鉴权接口使用。
ipcMain.handle('get-session', async () => {
  if (!win || win.isDestroyed()) return { token: '', me: '' };
  try {
    return await win.webContents.executeJavaScript(
      "JSON.stringify({token: localStorage.getItem('chat_token') || '', me: localStorage.getItem('chat_me') || ''})"
    ).then((s) => { try { return JSON.parse(s); } catch (e) { return { token: '', me: '' }; } });
  } catch (e) { return { token: '', me: '' }; }
});
ipcMain.handle('save-server', (e, url) => { writeServer(url); loadServerURL(url); return true; });
// 离线页：重新连接服务端 / 打开改地址引导页
ipcMain.handle('retry-server', () => { loadServerURL(readServer() || DEFAULT_SERVER); return true; });
ipcMain.handle('show-bootstrap', () => {
  offlineFallback = true; // 本地引导页，失败不要再触发回退
  if (win && !win.isDestroyed()) win.loadFile(path.join(__dirname, 'bootstrap.html'));
  return true;
});
// 开机自动启动（Windows 登录项）：写自己的 Run 项并带 --start-minimized 参数，
// 这样启动时能可靠识别「开机自启」（Windows 上 wasOpenedAtLogin 不可靠，注册表的登录项不带标记）。
// 是否免输密码仍由渲染层的「自动登录」决定。
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_NAME = 'ChanglianChat';
const START_MINimized_FLAG = '--start-minimized';

function readAutoLaunch() {
  try {
    if (isAutoLaunchRegistered()) return true;
    return !!(app.getLoginItemSettings && app.getLoginItemSettings().openAtLogin); // 兼容旧项
  } catch (e) { return false; }
}
function isAutoLaunchRegistered() {
  try {
    const out = execFileSync('reg', ['query', RUN_KEY, '/v', RUN_NAME], { encoding: 'utf8', windowsHide: true });
    return /changlian-chat/i.test(out);
  } catch (e) { return false; }
}
function writeAutoLaunch(on) {
  try {
    if (on) {
      // 升级旧项：删掉 Electron 生成的无参数登录项（否则会弹窗两次）
      try { app.setLoginItemSettings({ openAtLogin: false }); } catch (e) {}
      const exe = app.getPath('exe');
      execFileSync('reg', ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d',
        '"' + exe + '" ' + START_MINimized_FLAG, '/f'], { windowsHide: true });
    } else {
      execFileSync('reg', ['delete', RUN_KEY, '/v', RUN_NAME, '/f'], { windowsHide: true });
    }
    return true;
  } catch (err) { return false; }
}
ipcMain.handle('get-auto-launch', () => readAutoLaunch());
ipcMain.handle('set-auto-launch', (e, on) => { writeAutoLaunch(!!on); return readAutoLaunch(); });
ipcMain.on('open-settings', () => loadBootstrap());
ipcMain.on('focus-window', () => {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});
// ---------- P2P 直传：发送端本地文件服务 + 接收端落盘 ----------
// 目标：文件本体从「发送者电脑」直接流向「接收者电脑」，服务端只做信令，
// 不再把文件存到服务器硬盘上（王总的电脑不再被文件占满空间）。
// 发送端：主进程在本机开一个仅供内网访问的 HTTP 服务，按 token 提供文件流。
// 接收端：主进程直接从发送者拉取并落盘；失败则回退到「服务端内存中转」（仍不落盘）。

const P2P_HOST_PORT = Number(process.env.P2P_HOST_PORT || 46100);
const p2pHosts = new Map(); // token -> [{ absPath, name, size }]
let p2pHttpServer = null;
let p2pBoundPort = 0;

function localIPv4s() {
  const out = [];
  // 直连地址只上报"真实局域网网卡"：虚拟网卡（Docker/虚拟交换机/ZeroTier/APIPA）混进去后，
  // 接收方会逐个尝试，卡在不可达地址上干等超时 —— 表现为进度停在 0% 或最终"下载失败"。
  const isVirtual = (a) => {
    if (/^(0|127|169\.254)\./.test(a)) return true;              // 回环 / APIPA
    if (/^(224|225|239|240)\./.test(a)) return true;             // 组播 / 保留
    const m172 = /^172\.(\d+)\./.exec(a);
    if (m172) { const n = Number(m172[1]); if (n >= 16 && n <= 31) return true; } // Docker / 虚拟交换机
    return false;
  };
  try {
    Object.values(os.networkInterfaces()).forEach((arr) => (arr || []).forEach((n) => {
      if (n.family !== 'IPv4' || n.internal) return;
      const a = String(n.address || '');
      if (!isVirtual(a)) out.push(a);
    }));
  } catch (e) {}
  // 优先级：公司内网 10.1.x → 192.168.x → 其它 10.x（含 ZeroTier，留作兜底但排最后）→ 其它
  // 接收方按顺序尝试，第一个就能连上，避免先试虚拟地址卡住
  const prio = (a) => /^10\.1\./.test(a) ? 0 : /^192\.168\./.test(a) ? 1 : /^10\./.test(a) ? 2 : 3;
  out.sort((a, b) => prio(a) - prio(b));
  return out.slice(0, 4);
}
function safeFileName(n) {
  return String(n || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 200);
}
function startP2PHost() {
  if (p2pHttpServer) return p2pHttpServer;
  p2pHttpServer = http.createServer((req, res) => {
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const m = /^\/p2p\/([A-Za-z0-9]{16,64})\/(manifest|file\/(\d+))$/.exec(u.pathname);
      if (!m) { res.writeHead(404); res.end(); return; }
      const token = m[1];
      const files = p2pHosts.get(token);
      if (!files || !files.length) { res.writeHead(404); res.end('no such transfer'); return; }
      if (m[2] === 'manifest') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ files: files.map((f) => ({ name: f.name, size: f.size })) }));
        return;
      }
      const idx = Number(m[3]);
      const f = files[idx];
      if (!f || !f.absPath || !fs.existsSync(f.absPath)) { res.writeHead(404); res.end('gone'); return; }
      const st = fs.statSync(f.absPath);
      // 断点续传：支持 Range: bytes=N- 请求，从指定字节开始发送（206 Partial Content）
      let start = 0;
      const rm = /^bytes=(\d+)-/.exec(String(req.headers.range || '').trim());
      if (rm) {
        start = Number(rm[1]) || 0;
        if (start >= st.size) start = 0; // 越界则从头发，避免 416 让接收方卡住
      }
      const headers = {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(safeFileName(f.name)),
        'Access-Control-Allow-Origin': '*',
        'Accept-Ranges': 'bytes',
      };
      if (start > 0) {
        headers['Content-Length'] = st.size - start;
        headers['Content-Range'] = 'bytes ' + start + '-' + (st.size - 1) + '/' + st.size;
        res.writeHead(206, headers);
      } else {
        headers['Content-Length'] = st.size;
        res.writeHead(200, headers);
      }
      const rs = fs.createReadStream(f.absPath, start > 0 ? { start } : {});
      rs.on('error', () => { try { res.end(); } catch (e) {} });
      rs.pipe(res);
    } catch (e) {
      try { res.writeHead(500); res.end(); } catch (e2) {}
    }
  });
  p2pHttpServer.on('error', (err) => { p2pHttpServer = null; p2pBoundPort = 0; });
  p2pHttpServer.listen(P2P_HOST_PORT, '0.0.0.0', () => {
    try { p2pBoundPort = p2pHttpServer.address().port; } catch (e) {}
  });
  return p2pHttpServer;
}
// 注册一批本机文件对外提供（发送方用）
ipcMain.handle('p2p-host', (e, payload) => {
  const p = payload || {};
  const token = String(p.token || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64);
  const raw = Array.isArray(p.files) ? p.files : [];
  // 注意：必须与清单 entries 一一对应（顺序即索引），文件缺失不能过滤，否则索引会错位
  const files = raw.map((f) => ({ absPath: String(f && f.absPath || ''), name: safeFileName(f && f.name), size: Number(f && f.size) || 0 }));
  const missing = files.filter((f) => !f.absPath || !fs.existsSync(f.absPath)).length;
  if (!token || !files.length) return { ok: false, error: '没有可共享的本机文件' };
  if (missing) return { ok: false, error: '有 ' + missing + ' 个文件在本机找不到' };
  p2pHosts.set(token, files);
  startP2PHost();
  setTimeout(() => { p2pHosts.delete(token); }, 6 * 60 * 60 * 1000); // 6 小时后自动失效
  return { ok: true, port: p2pBoundPort || P2P_HOST_PORT, ips: localIPv4s(), count: files.length };
});
ipcMain.handle('p2p-host-stop', (e, token) => {
  const t = String(token || '');
  if (t) p2pHosts.delete(t);
  return true;
});

// 直连下载的半成品暂存目录：路径只跟传输 id 绑定，重试时能找到上次下到一半的文件续传。
// 文件先下到这里，收齐并校验大小后再落到下载目录的最终位置，避免 uniqueFilePath 每次换新名导致无法续传。
function p2pPartialDir(id) {
  const key = String(id || 'x').replace(/[^A-Za-z0-9_-]/g, '');
  const dir = path.join(app.getPath('temp'), 'changlian-p2p-partial', key);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  return dir;
}
function clearPartialDir(id) {
  const key = String(id || 'x').replace(/[^A-Za-z0-9_-]/g, '');
  const dir = path.join(app.getPath('temp'), 'changlian-p2p-partial', key);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {}
}

// 接收端：直接从发送者拉取（候选 IP 依次尝试），落盘并保留目录结构
ipcMain.handle('p2p-fetch-direct', async (e, payload) => {
  const p = payload || {};
  const bases = (Array.isArray(p.bases) ? p.bases : []).filter((s) => /^https?:\/\//i.test(String(s || '')));
  const entries = Array.isArray(p.entries) ? p.entries : [];
  if (!bases.length || !entries.length) return { ok: false, error: '缺少传输参数' };
  const folderName = safeFolderName(p.folderName || '畅联接收');
  const baseDir = readDownloadDir() || app.getPath('downloads');
  const destRoot = p.isFolder ? path.join(baseDir, folderName) : baseDir;
  const post = (extra) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('p2p-progress', Object.assign({ id: p.id || '' }, extra || {}));
  };
  let lastErr = '';
  let lastDest = '';
  for (const base of bases) {
    // 先快速探活：这个地址 3 秒内不通就换下一个，别在不可达的虚拟网卡地址上干等 180 秒
    // （这正是"卡 0%"的根因：接收方挨个试 IP，第一个不通就一直等到超时）
    const alive = await probeP2PHost(base, 3000);
    if (!alive) { lastErr = '直连地址不可达'; continue; }
    try {
      fs.mkdirSync(destRoot, { recursive: true });
      let done = 0, bytes = 0;
      const total = entries.length;
      // 按字节算整体进度：先前只能按"文件个数"，单个大文件会长时间停在 0%。
      // totalBytes 用清单里的 size 之和；单个文件下载中由 onProgress 报已收字节。
      const totalBytes = entries.reduce((s, it) => s + (Number(it && it.size) || 0), 0);
      let doneBytes = 0, lastPct = -1, lastAt = 0;
      const report = (force) => {
        if (!totalBytes) return;
        const pct = Math.min(99, Math.floor(doneBytes / totalBytes * 100));
        const now = Date.now();
        // 节流：百分比没变、或距上次不足 120ms 就不发，避免刷屏
        if (!force && pct === lastPct) return;
        if (!force && now - lastAt < 120) return;
        lastPct = pct; lastAt = now;
        post({ percent: pct, done, total, bytes: doneBytes });
      };
      const partialDir = p2pPartialDir(p.id);
      for (let i = 0; i < entries.length; i++) {
        const it = entries[i] || {};
        const rel = String(it.path || it.name || '').replace(/^[\\/]+/, '');
        const segs = rel.split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..');
        if (!segs.length) { done++; continue; }
        const finalName = safeFileName(it.name || segs[segs.length - 1]);
        const relDest = p.isFolder ? path.join(destRoot, segs.join(path.sep)) : path.join(destRoot, finalName);
        fs.mkdirSync(path.dirname(relDest), { recursive: true });
        // 稳定暂存路径（只跟 id+索引 绑定），重试用同一份半成品续传
        const tmp = path.join(partialDir, i + '_' + finalName);
        const expect = Number(it.size) || 0;
        // 落盘幂等：最终位置已有同大小文件就直接复用，避免重试时生成一堆带时间戳的副本
        let dest = '';
        try { if (fs.existsSync(relDest) && fs.statSync(relDest).size === expect) dest = relDest; } catch (e) {}
        let have = 0;
        try { have = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0; } catch (e) {}
        // 暂存已完成（大小达标）或目标已在：直接落到最终位置，不再重下
        if ((expect > 0 && have >= expect) || (dest && expect > 0)) {
          if (!dest) { dest = uniqueFilePath(relDest); try { fs.copyFileSync(tmp, dest); } catch (e) {} }
          doneBytes += expect; bytes += expect; done++; lastDest = dest; report(true);
          continue;
        }
        const url = base.replace(/\/+$/, '') + '/file/' + i;
        const fileStart = doneBytes;
        await httpDownloadTo(url, tmp, (got) => {
          doneBytes = fileStart + (got || 0);
          report(false);
        }, { resumeFrom: have, expectSize: expect });
        doneBytes = fileStart + expect; // 收尾对齐到清单大小，避免累计误差
        bytes += expect;
        done++;
        // 暂存 → 最终位置（下载目录），不覆盖用户已有文件
        dest = uniqueFilePath(relDest);
        try { fs.copyFileSync(tmp, dest); } catch (e) {}
        lastDest = dest;
        report(true);
      }
      clearPartialDir(p.id); // 全部收齐，清掉半成品
      // 接收完成不自动打开文件夹：由用户在卡片上点击后再打开
      return { ok: true, path: p.isFolder ? destRoot : (lastDest || (destRoot + path.sep + safeFileName((entries[0] || {}).name || ''))) };
    } catch (err) {
      lastErr = String(err && err.message || err);
    }
  }
  return { ok: false, error: lastErr || '直连失败' };
});

// 接收端：服务端内存中转兜底 —— 分片写入暂存区
const p2pStage = new Map(); // id -> { dir, handles:Map }
function p2pStageDir(id) {
  const key = String(id || 'x').replace(/[^A-Za-z0-9_-]/g, '');
  let st = p2pStage.get(key);
  if (!st) {
    const dir = path.join(app.getPath('temp'), 'changlian-p2p', key);
    fs.mkdirSync(dir, { recursive: true });
    st = { dir, handles: new Map() };
    p2pStage.set(key, st);
  }
  return st;
}
ipcMain.handle('p2p-stage-write', (e, payload) => {
  const p = payload || {};
  const st = p2pStageDir(p.id);
  const idx = String(p.index === undefined ? 0 : p.index).replace(/[^0-9]/g, '');
  const name = safeFileName(p.name || ('part' + idx));
  const file = path.join(st.dir, idx + '_' + name);
  let fd = st.handles.get(idx);
  if (fd === undefined) {
    // 断点续传：app 重启后句柄丢失但暂存文件还在，用 r+ 打开保留已有字节，不能清空
    fd = fs.openSync(file, fs.existsSync(file) ? 'r+' : 'w');
    st.handles.set(idx, fd);
  }
  const buf = Buffer.from(p.data);
  fs.writeSync(fd, buf, 0, buf.length, Number(p.offset) || 0);
  return { ok: true, received: Number(p.offset || 0) + buf.length };
});
// 查询暂存区每个文件已收到的字节数（传输中断后重试，据此从断点续传）
ipcMain.handle('p2p-stage-progress', (e, payload) => {
  const p = payload || {};
  const key = String(p.id || '').replace(/[^A-Za-z0-9_-]/g, '');
  const entries = Array.isArray(p.entries) ? p.entries : [];
  const dir = path.join(app.getPath('temp'), 'changlian-p2p', key);
  const resume = entries.map((it, i) => {
    const name = safeFileName((it && it.name) || ('part' + i));
    const f = path.join(dir, i + '_' + name);
    try { return fs.existsSync(f) ? fs.statSync(f).size : 0; } catch (e) { return 0; }
  });
  return { ok: true, resume };
});
ipcMain.handle('p2p-stage-finish', (e, payload) => {
  const p = payload || {};
  const st = p2pStageDir(p.id);
  const entries = Array.isArray(p.entries) ? p.entries : [];
  const folderName = safeFolderName(p.folderName || '畅联接收');
  const baseDir = readDownloadDir() || app.getPath('downloads');
  const destRoot = p.isFolder ? path.join(baseDir, folderName) : baseDir;
  try {
    fs.mkdirSync(destRoot, { recursive: true });
    let lastDest = '';
    for (let i = 0; i < entries.length; i++) {
      const it = entries[i] || {};
      const rel = String(it.path || it.name || '').replace(/^[\\/]+/, '');
      const segs = rel.split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..');
      if (!segs.length) continue;
      const src = path.join(st.dir, i + '_' + safeFileName(it.name || segs[segs.length - 1]));
      if (!fs.existsSync(src)) continue;
      // 断点续传收尾：暂存文件大小必须等于清单大小，否则说明没收齐，跳过并记为失败
      const want = Number(it.size) || 0;
      if (want > 0) {
        let have = 0;
        try { have = fs.statSync(src).size; } catch (e) {}
        if (have !== want) {
          // 故意保留暂存文件：下次点重试时从已收字节续传，不删
          try { st.handles.forEach((fd) => { try { fs.closeSync(fd); } catch (e) {} }); } catch (e) {}
          st.handles.clear();
          return { ok: false, error: '文件未收齐，请点重试续传' };
        }
      }
      const dest = p.isFolder ? uniqueFilePath(path.join(destRoot, segs.join(path.sep)))
        : uniqueFilePath(path.join(destRoot, safeFileName(it.name || segs[segs.length - 1])));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      lastDest = dest;
    }
    // 接收完成不自动打开文件夹：由用户在卡片上点击后再打开
    return { ok: true, path: p.isFolder ? destRoot : (lastDest || destRoot) };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});
ipcMain.handle('p2p-stage-clear', (e, id) => {
  const st = p2pStage.get(String(id || ''));
  if (st) {
    st.handles.forEach((fd) => { try { fs.closeSync(fd); } catch (e) {} });
    p2pStage.delete(String(id || ''));
    try { fs.rmSync(st.dir, { recursive: true, force: true }); } catch (e) {}
  }
  return true;
});

ipcMain.handle('show-in-folder', (e, p) => {
  try { if (p && typeof p === 'string') { shell.showItemInFolder(p); return true; } } catch (err) {}
  return false;
});
// 直接打开一个目录（管理后台「打开文件位置」用）：用 openPath 打开文件夹本身，
// 比 showItemInFolder 更适合目录。目录不存在时返回错误信息。
// 使用说明窗口的「知道了」按钮：由渲染进程请求关闭这个独立窗口
ipcMain.on('close-help', () => { if (helpWin && !helpWin.isDestroyed()) helpWin.close(); });
ipcMain.handle('open-dir', async (e, p) => {
  try {
    if (!p || typeof p !== 'string') return '路径无效';
    if (!fs.existsSync(p)) return '目录不存在：' + p;
    const err = await shell.openPath(p);
    return err || ''; // 空字符串表示成功
  } catch (err) { return String(err && err.message || err); }
});
// ---------- 文件夹自动解压：传输的文件夹在对方电脑上还原成真正的文件夹 ----------
// 传输时文件夹会被打包成 ZIP，这里在打开时自动解压成同名目录，再用资源管理器打开
function isNetworkPath(p) {
  const s = String(p || '');
  return s.startsWith('\\\\') || s.startsWith('//');
}
function safeFolderName(name) {
  let s = String(name || '').replace(/[\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
  if (!s) s = '解压文件夹';
  if (s.length > 80) s = s.slice(0, 80);
  return s;
}
function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
function runCmd(cmd, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: timeout || 300000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message || err).trim().slice(0, 300)));
      else resolve({ stdout, stderr });
    });
  });
}
async function extractZipTo(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const tarBin = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  try {
    await runCmd(tarBin, ['-xf', zipPath, '-C', destDir]);   // Win10 自带 bsdtar，速度快
    return;
  } catch (e1) {
    const ps = 'Expand-Archive -LiteralPath ' + psQuote(zipPath) + ' -DestinationPath ' + psQuote(destDir) + ' -Force';
    await runCmd('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', ps]);
  }
}
// ---------- 真实文件夹传输：按目录结构逐个文件落盘，不打包压缩包 ----------
// 直接用 Node 流下载到指定路径（服务端 /uploads 免鉴权），并保留原有目录层级
// 直连前快速探测：3 秒内连不上就换下一个地址，避免卡在不可达 IP 上干等 httpDownloadTo 的长超时
// 发送方本机文件服务支持 /p2p/<token>/manifest，探测它即可确认这个地址是否真的可用
function probeP2PHost(baseUrl, ms) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(!!ok); } };
    let u;
    try { u = new URL(String(baseUrl || '').replace(/\/+$/, '') + '/manifest'); }
    catch (e) { return finish(false); }
    const mod = u.protocol === 'https:' ? require('https') : require('http');
    let req;
    try {
      req = mod.get(u.toString(), (res) => { try { res.resume(); } catch (e) {} finish(res.statusCode === 200); });
    } catch (e) { return finish(false); }
    req.setTimeout(ms || 3000, () => { try { req.destroy(); } catch (e) {} finish(false); });
    req.on('error', () => finish(false));
  });
}
function httpDownloadTo(urlStr, destPath, onProgress, opts) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { return reject(new Error('下载地址无效')); }
    const mod = u.protocol === 'https:' ? require('https') : require('http');
    const o = opts || {};
    const expectSize = Number(o.expectSize) || 0;
    // 断点续传：本地已有部分文件时，先确认它是不是同一份文件的半截（大小 < 期望且 >0）。
    // 满足则从该字节追加；否则从头覆盖。server 不支持 Range 时会回 200，此时也必须从头写。
    let resumeFrom = Number(o.resumeFrom) || 0;
    if (resumeFrom > 0 && expectSize > 0 && resumeFrom >= expectSize) resumeFrom = 0;
    const reqOpts = resumeFrom > 0 ? { headers: { Range: 'bytes=' + resumeFrom + '-' } } : {};
    const req = mod.get(urlStr, reqOpts, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        const next = new URL(res.headers.location, urlStr).toString();
        return httpDownloadTo(next, destPath, onProgress, opts).then(resolve, reject);
      }
      // 接受 200（全量）与 206（断点续传）；重定向下可能只回 200
      if (res.statusCode !== 200 && res.statusCode !== 206) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const useResume = resumeFrom > 0 && res.statusCode === 206;
      const ws = fs.createWriteStream(destPath, { flags: useResume ? 'a' : 'w' });
      // 字节级进度：onProgress(已收字节, 总字节)。断点续传时已收字节要含先前落盘的部分。
      if (typeof onProgress === 'function') {
        const total = (Number(res.headers['content-length']) || 0) + (useResume ? resumeFrom : 0);
        let got = useResume ? resumeFrom : 0;
        res.on('data', (chunk) => {
          got += chunk.length;
          try { onProgress(got, total); } catch (e) {}
        });
      }
      res.pipe(ws);
      ws.on('finish', () => {
        try { ws.close(); } catch (e) {}
        // 收齐后核对大小，防止半截文件被误判为完成
        if (expectSize > 0) {
          try {
            if (fs.statSync(destPath).size !== expectSize) return reject(new Error('文件大小不符，可能传输中断'));
          } catch (e) { return reject(e); }
        }
        resolve(destPath);
      });
      ws.on('error', (e) => reject(e));
      res.on('error', (e) => reject(e));
    });
    req.on('error', (e) => reject(e));
    req.setTimeout(180000, () => { try { req.destroy(); } catch (e) {} reject(new Error('下载超时')); });
  });
}
// 目标文件已存在时不覆盖，改用带时间戳的新名，避免动用户原有文件
function uniqueFilePath(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p), base = path.basename(p, ext);
  return path.join(path.dirname(p), base + '_' + Date.now() + ext);
}
ipcMain.handle('download-folder', async (e, payload) => {
  const p = payload || {};
  const entries = Array.isArray(p.entries) ? p.entries : [];
  if (!entries.length) return { ok: false, error: '文件夹内容为空' };
  const folderName = safeFolderName(p.folderName || '文件夹');
  const baseDir = readDownloadDir() || app.getPath('downloads');
  const destRoot = path.join(baseDir, folderName);
  const post = (extra) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('folder-dl-progress', Object.assign({ folder: folderName }, extra || {}));
  };
  try {
    fs.mkdirSync(destRoot, { recursive: true });
    let done = 0, bytes = 0;
    const total = entries.length;
    for (const it of entries) {
      if (!it || !it.url) { done++; continue; }
      const rel = String(it.path || it.name || '').replace(/^[\\/]+/, '');
      const segs = rel.split(/[\\/]+/).filter((s) => s && s !== '.' && s !== '..');
      if (!segs.length) { done++; continue; }
      const dest = uniqueFilePath(path.join(destRoot, segs.join(path.sep)));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      await httpDownloadTo(it.url, dest);
      bytes += Number(it.size) || 0;
      done++;
      post({ percent: Math.floor(done / total * 100), done, total, bytes });
    }
    // 下载完成只落盘，不自动打开（由用户点卡片展开操作行后决定）
    return { ok: true, path: destRoot, error: '' };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err).slice(0, 200), path: destRoot };
  }
});
// 打开聊天里的文件 / 文件夹：
// 把 ZIP 解压成同名真实文件夹（只落盘，不打开）；返回 {ok, path, error}
async function unzipToFolder(target, name, folderName) {
  if (!target || !fs.existsSync(target)) return { ok: false, error: '文件已不在本机，请重新下载' };
  if (isNetworkPath(target)) return { ok: false, error: '该存储位置是网络共享，为安全起见不自动解压，请手动解压 ZIP 包', path: target };
  const fn = safeFolderName(folderName || String(name || '').replace(/\.zip$/i, ''));
  const parent = path.dirname(target);
  const dest = path.join(parent, fn);
  const tmp = path.join(app.getPath('temp'), 'cl_unzip_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6));
  try {
    await extractZipTo(target, tmp);
    // ZIP 内通常含同名顶层目录 → 取它作为内容；否则整包内容就是文件
    let src = tmp;
    try {
      const hit = fs.readdirSync(tmp).filter((x) => x === fn);
      if (hit.length === 1 && fs.statSync(path.join(tmp, hit[0])).isDirectory()) src = path.join(tmp, hit[0]);
    } catch (e) {}
    if (fs.existsSync(dest)) {
      // 目标文件夹已存在：合并覆盖，绝不删除用户原有内容
      fs.cpSync(src, dest, { recursive: true, force: true });
    } else {
      try { fs.renameSync(src, dest); } catch (e) { fs.cpSync(src, dest, { recursive: true, force: true }); }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    return { ok: true, path: dest, folderPath: dest };
  } catch (err) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    return { ok: false, error: '解压失败：' + String(err && err.message || err).slice(0, 200), path: target };
  }
}
// 只解压成真实文件夹，不打开（文件卡片下载完成时用）
ipcMain.handle('unzip-folder', async (e, payload) => {
  const p = payload || {};
  return unzipToFolder(p.path || '', p.name || '', p.folderName || '');
});
//  - 普通文件 → 系统默认程序打开
//  - 文件夹（ZIP）→ 解压成同名文件夹并打开（用户主动点「打开文件夹」时）
ipcMain.handle('open-item', async (e, payload) => {
  const p = payload || {};
  let target = (typeof p.path === 'string' && path.isAbsolute(p.path)) ? p.path : '';
  if (!target && p.name) {
    const dir = app.getPath('downloads');
    const n = String(p.name).trim();
    if (n && fs.existsSync(path.join(dir, n))) target = path.join(dir, n);
    else if (n) {
      // 文件夹卡片显示名没有 .zip，下载下来的文件带 .zip，这里补一次
      const withZip = /\.zip$/i.test(n) ? n : n + '.zip';
      if (fs.existsSync(path.join(dir, withZip))) target = path.join(dir, withZip);
    }
  }
  if (!target || !fs.existsSync(target)) return { ok: false, error: '文件已不在本机，请重新下载' };
  if (!p.isFolder) {
    const err = await shell.openPath(target);
    return err ? { ok: false, error: String(err) } : { ok: true, path: target };
  }
  const un = await unzipToFolder(target, p.name || '', p.folderName || '');
  if (!un.ok) return un;
  const err = await shell.openPath(un.path);
  return err ? { ok: false, error: String(err), path: un.path } : { ok: true, path: un.path, folderPath: un.path };
});
// 打开已下载的本机文件：exe 直接运行、文档用系统默认程序打开；返回 '' 表示成功
// p 为空或不是绝对路径时，按文件名在「下载」目录里找（兼容旧记录没存路径的情况）
ipcMain.handle('open-file', async (e, p, name) => {
  try {
    let target = (typeof p === 'string' && path.isAbsolute(p)) ? p : '';
    if (!target) {
      const dir = app.getPath('downloads');
      const n = String(name || (typeof p === 'string' ? path.basename(p) : '') || '').trim();
      if (n && fs.existsSync(path.join(dir, n))) target = path.join(dir, n);
      else if (n) {
        const ext = path.extname(n), base = path.basename(n, ext).replace(/_\d{10,}$/, '');
        const hit = fs.readdirSync(dir).filter((x) => x.startsWith(base) && (!ext || x.endsWith(ext)))
          .map((x) => ({ x, t: fs.statSync(path.join(dir, x)).mtimeMs })).sort((a, b) => b.t - a.t)[0];
        if (hit) target = path.join(dir, hit.x);
      }
    }
    if (!target || !fs.existsSync(target)) return '文件已不在本机，请重新下载';
    const err = await shell.openPath(target);
    return err || '';
  } catch (err) { return String(err && err.message || err); }
});
// 独立图片查看窗口：点聊天里的图片弹出一个可单独缩放/拖动的看图窗口（像系统看图软件）
// 独立媒体查看窗口：图片/视频/音频统一走这里（浅色工具栏 + 左右切换，仿看图器）
function ensureMediaWin() {
  if (imageWin && !imageWin.isDestroyed()) return imageWin;
  imageWin = new BrowserWindow({
    width: 1000, height: 720, minWidth: 420, minHeight: 340,
    title: '查看', backgroundColor: '#f0f0f0',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    webPreferences: {
      nodeIntegration: false, contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  imageWin.setMenu(null);
  imageWin.on('closed', () => { imageWin = null; });
  return imageWin;
}
function loadMediaViewer(items, index) {
  const w = ensureMediaWin();
  const payload = encodeURIComponent(JSON.stringify({ items, index: index || 0 }));
  w.loadFile(path.join(__dirname, 'media-viewer.html'), { query: { d: payload } });
  w.focus();
  return true;
}
// 新版：媒体列表 + 当前索引，窗口内可切换上一个/下一个
ipcMain.handle('open-media-window', (e, items, index) => {
  if (!Array.isArray(items) || !items.length) return false;
  const clean = items.filter((x) => x && typeof x.url === 'string' && /^https?:\/\//i.test(x.url))
    .map((x) => ({ url: x.url, name: String(x.name || '媒体文件'), mime: String(x.mime || '') }));
  if (!clean.length) return false;
  const i = Math.max(0, Math.min(clean.length - 1, Number(index) || 0));
  try { return loadMediaViewer(clean, i); } catch (err) { return false; }
});
// 兼容旧调用：单张图片
ipcMain.handle('open-image-window', (e, url, name) => {
  if (!url || typeof url !== 'string') return false;
  try { return loadMediaViewer([{ url, name: String(name || '图片'), mime: 'image/*' }], 0); } catch (err) { return false; }
});
// 查看器里的「下载到本地」走原生下载通道（带进度、按规则命名）
ipcMain.handle('media-download', async (e, url) => {
  try {
    if (!/^https?:\/\//i.test(String(url || ''))) return false;
    if (!win || win.isDestroyed()) return false;
    win.webContents.downloadURL(url);
    return true;
  } catch (err) { return false; }
});
// 聊天记录备份：把渲染层给的文本保存到用户选的本地文件（另存为）
ipcMain.handle('chat-backup-save', async (e, payload) => {
  const p = payload || {};
  const content = typeof p.content === 'string' ? p.content : '';
  const defaultName = String(p.defaultName || '畅联聊天记录备份.json');
  const parent = BrowserWindow.getFocusedWindow() || win;
  try {
    const r = await dialog.showSaveDialog(parent, {
      title: '保存聊天记录备份',
      defaultPath: path.join(app.getPath('downloads'), defaultName),
      filters: [{ name: 'JSON 备份文件', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, content, 'utf8');
    return { ok: true, filePath: r.filePath };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
// 聊天记录备份：从用户选的本地文件读取文本（导入恢复）
ipcMain.handle('chat-backup-open', async () => {
  const parent = BrowserWindow.getFocusedWindow() || win;
  try {
    const r = await dialog.showOpenDialog(parent, {
      title: '选择聊天记录备份文件',
      properties: ['openFile'],
      filters: [{ name: 'JSON 备份文件', extensions: ['json'] }, { name: '所有文件', extensions: ['*'] }],
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
    const fp = r.filePaths[0];
    const stat = fs.statSync(fp);
    if (stat.size > 64 * 1024 * 1024) return { ok: false, error: '备份文件超过 64MB，无法导入' };
    const content = fs.readFileSync(fp, 'utf8');
    return { ok: true, filePath: fp, content };
  } catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});

ipcMain.handle('pick-download-dir', async () => {
  if (!win || win.isDestroyed()) return '';
  try {
    const r = await dialog.showOpenDialog(win, { title: '选择下载到哪个文件夹', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return '';
    oneShotDownloadDir = r.filePaths[0];
    return oneShotDownloadDir;
  } catch (err) { return ''; }
});
// 文件默认保存位置：读取 / 持久化设置（传给渲染层显示与修改）
ipcMain.handle('get-download-dir', async () => {
  return readDownloadDir() || app.getPath('downloads');
});
ipcMain.handle('set-download-dir', async (e, dir) => {
  if (typeof dir === 'string' && dir) writeDownloadDir(dir);
  return readDownloadDir() || app.getPath('downloads');
});
// 设置面板里「更改」：选目录后立刻持久化为默认保存位置
ipcMain.handle('pick-and-set-download-dir', async () => {
  if (!win || win.isDestroyed()) return '';
  try {
    const r = await dialog.showOpenDialog(win, { title: '选择文件默认保存位置', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return '';
    writeDownloadDir(r.filePaths[0]);
    return r.filePaths[0];
  } catch (err) { return ''; }
});

// 设置里「打开存储位置」：在系统文件管理器中打开默认保存目录（目录不存在则先创建）
ipcMain.handle('open-download-dir', async () => {
  try {
    const dir = readDownloadDir() || app.getPath('downloads');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const r = await shell.openPath(dir);
    return r || ''; // 空字符串表示成功
  } catch (err) { return String(err && err.message || err); }
});
// 设置里「空间管理」：只读扫描保存目录，统计占用与磁盘余量；绝不删除/移动/改名任何文件
ipcMain.handle('get-storage-info', async () => {
  const dir = readDownloadDir() || app.getPath('downloads');
  const out = { dir: dir, exists: false, count: 0, size: 0, files: [], diskTotal: 0, diskFree: 0 };
  try {
    if (fs.existsSync(dir)) {
      out.exists = true;
      fs.readdirSync(dir).forEach((name) => {
        try {
          const p = path.join(dir, name);
          const st = fs.statSync(p);
          if (!st.isFile()) return;
          out.count += 1;
          out.size += st.size;
          out.files.push({ name: name, size: st.size, mtime: st.mtimeMs, path: p });
        } catch (e) {}
      });
      out.files.sort((a, b) => b.mtime - a.mtime);
      out.files = out.files.slice(0, 300); // 最多列 300 个，避免卡顿
    }
    try {
      const st = fs.statfsSync ? fs.statfsSync(dir) : null;
      if (st) { out.diskTotal = st.blocks * st.bsize; out.diskFree = st.bavail * st.bsize; }
    } catch (e) {}
  } catch (err) {}
  return out;
});

// 空间管理「清理」：把指定文件移入系统回收站（可恢复，非永久删除）。
// 安全约束：只接受纯文件名、只允许保存目录的直属文件，杜绝路径穿越 / 子目录 / 外部文件。
ipcMain.handle('trash-storage-files', async (e, names) => {
  const dir = readDownloadDir() || app.getPath('downloads');
  const ok = [], failed = [];
  // 铁律：绝不碰 NAS / 网络共享位置的文件（UNC \\ 或 // 开头）
  if (dir.indexOf('\\\\') === 0 || dir.indexOf('//') === 0) return { ok, failed: (names || []).map(String), network: true };
  if (!Array.isArray(names)) return { ok, failed };
  for (const n of names) {
    try {
      if (typeof n !== 'string' || !n || n !== path.basename(n)) { failed.push(String(n)); continue; }
      const p = path.join(dir, n);
      if (path.dirname(p) !== path.normalize(dir)) { failed.push(n); continue; }
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) { failed.push(n); continue; }
      await shell.trashItem(p);
      ok.push(n);
    } catch (err) { failed.push(n); }
  }
  return { ok, failed };
});

// 独立空间管理窗口：脱离主程序，四角四边都能拖动缩放，可移到任意位置
function ensureSpaceWin() {
  if (spaceWin && !spaceWin.isDestroyed()) return spaceWin;
  spaceWin = new BrowserWindow({
    width: 760, height: 560, minWidth: 420, minHeight: 320,
    title: '空间管理', backgroundColor: '#f7f9fc',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    resizable: true,
    webPreferences: {
      nodeIntegration: false, contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  spaceWin.setMenu(null);
  spaceWin.on('closed', () => { spaceWin = null; });
  return spaceWin;
}
ipcMain.handle('open-space-window', () => {
  try {
    const w = ensureSpaceWin();
    w.loadFile(path.join(__dirname, 'space-viewer.html'));
    w.focus();
    return true;
  } catch (err) { return false; }
});

// 独立设置窗口：脱离主程序，四角四边都能拖动缩放，可移到任意位置
function ensureSettingsWin() {
  if (settingsWin && !settingsWin.isDestroyed()) return settingsWin;
  settingsWin = new BrowserWindow({
    width: 460, height: 620, minWidth: 360, minHeight: 420,
    title: '设置', backgroundColor: '#f7f9fc',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    resizable: true,
    webPreferences: {
      nodeIntegration: false, contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  settingsWin.setMenu(null);
  settingsWin.on('closed', () => { settingsWin = null; });
  return settingsWin;
}
ipcMain.handle('open-settings-window', () => {
  try {
    const w = ensureSettingsWin();
    w.loadFile(path.join(__dirname, 'settings-viewer.html'));
    w.focus();
    return true;
  } catch (err) { return false; }
});

// 设置窗口 → 主窗口的通用动作转发（通知/提示音开关、换服务器、跳管理后台等）
ipcMain.on('settings-action', (e, action, payload) => {
  if (action === 'messages-restored') {
    // 从备份恢复完成：清掉本机「清空水位线」并重载主界面，
    // 否则恢复回来的旧消息会被水位线过滤掉而看不到。主进程闭环，不依赖服务端前端更新。
    if (win && !win.isDestroyed()) {
      try {
        win.webContents.executeJavaScript(
          "try{localStorage.removeItem('chat_cleared_watermark');}catch(e){} 'ok'"
        ).then(() => { try { win.reload(); } catch (err) {} })
          .catch(() => { try { win.reload(); } catch (err) {} });
      } catch (err) { try { win.reload(); } catch (e2) {} }
    }
    return;
  }
  if (win && !win.isDestroyed()) win.webContents.send('settings-action', action, payload);
});

// ---------- 独立查找聊天内容窗口 ----------
function ensureSearchWin() {
  if (searchWin && !searchWin.isDestroyed()) return searchWin;
  searchWin = new BrowserWindow({
    width: 780, height: 620, minWidth: 460, minHeight: 380,
    title: '查找聊天内容', backgroundColor: '#f7f9fc',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    resizable: true,
    webPreferences: {
      nodeIntegration: false, contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  searchWin.setMenu(null);
  searchWin.on('closed', () => { searchWin = null; });
  return searchWin;
}
// 主窗口把当前会话消息等数据传进来，打开独立搜索窗口
ipcMain.handle('open-search-window', (e, payload) => {
  try {
    searchPayload = payload || {};
    const w = ensureSearchWin();
    w.loadFile(path.join(__dirname, 'search-viewer.html'));
    w.focus();
    return true;
  } catch (err) { return false; }
});
ipcMain.handle('get-search-data', () => searchPayload || {});
// 搜索窗口点结果 → 转发到主窗口定位到那条消息
ipcMain.on('search-jump', (e, id) => {
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.focus();
    win.webContents.send('search-jump', id);
  }
});

// ---------- 独立新建群聊窗口 ----------
// 与主程序完全分离的原生窗口：可拖到屏幕任意位置（包括主窗口外），四边四角都能调节大小。
function ensureGroupWin() {
  if (groupWin && !groupWin.isDestroyed()) return groupWin;
  groupWin = new BrowserWindow({
    width: 560, height: 680, minWidth: 460, minHeight: 440,
    title: '新建群聊', backgroundColor: '#f7f9fc',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    resizable: true,
    webPreferences: {
      nodeIntegration: false, contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  groupWin.setMenu(null);
  groupWin.on('closed', () => { groupWin = null; });
  return groupWin;
}
ipcMain.handle('open-group-window', () => {
  try {
    const w = ensureGroupWin();
    w.loadFile(path.join(__dirname, 'group-viewer.html'));
    if (w.isMinimized()) w.restore();
    w.focus();
    return true;
  } catch (err) { return false; }
});
ipcMain.handle('close-group-window', () => {
  try { if (groupWin && !groupWin.isDestroyed()) groupWin.close(); } catch (err) {}
  return true;
});
// 群聊在独立窗口创建成功后，直接让主窗口进入这个群（服务端 ws 也会推 group_created，前端做幂等处理）
ipcMain.on('group-created', (e, g) => {
  showMainWindow();
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('group-created', g || {}); } catch (err) {}
  }
});

// ---------- 独立添加群成员窗口 ----------
function ensureGroupAddWin() {
  if (groupAddWin && !groupAddWin.isDestroyed()) return groupAddWin;
  groupAddWin = new BrowserWindow({
    width: 560, height: 620, minWidth: 460, minHeight: 400,
    title: '添加群成员', backgroundColor: '#f7f9fc',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    resizable: true,
    webPreferences: {
      nodeIntegration: false, contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  groupAddWin.setMenu(null);
  groupAddWin.on('closed', () => { groupAddWin = null; });
  return groupAddWin;
}
ipcMain.handle('open-group-add-window', (e, payload) => {
  try {
    groupAddPayload = payload || {};
    const w = ensureGroupAddWin();
    w.loadFile(path.join(__dirname, 'group-add-viewer.html'));
    if (w.isMinimized()) w.restore();
    w.focus();
    return true;
  } catch (err) { return false; }
});
ipcMain.handle('get-group-add-data', () => groupAddPayload || {});
ipcMain.handle('close-group-add-window', () => {
  try { if (groupAddWin && !groupAddWin.isDestroyed()) groupAddWin.close(); } catch (err) {}
  return true;
});
// 添加完成：主窗口更新群成员与详情面板，不重复弹窗
ipcMain.on('group-members-added', (e, payload) => {
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('group-members-added', payload || {}); } catch (err) {}
  }
});

// ---------- 独立发起私聊窗口 ----------
// 与主程序完全分离的原生窗口：可拖到屏幕任意位置（包括主窗口外），四边四角都能调节大小。
function ensurePrivateWin() {
  if (privateWin && !privateWin.isDestroyed()) return privateWin;
  privateWin = new BrowserWindow({
    width: 520, height: 640, minWidth: 440, minHeight: 400,
    title: '发起私聊', backgroundColor: '#f7f9fc',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    resizable: true,
    webPreferences: {
      nodeIntegration: false, contextIsolation: false,
      sandbox: false,
      webSecurity: false,
      preload: path.join(__dirname, 'preload.js'),
    },
  });
  privateWin.setMenu(null);
  privateWin.on('closed', () => { privateWin = null; });
  return privateWin;
}
ipcMain.handle('open-private-window', () => {
  try {
    const w = ensurePrivateWin();
    w.loadFile(path.join(__dirname, 'private-viewer.html'));
    if (w.isMinimized()) w.restore();
    w.focus();
    return true;
  } catch (err) { return false; }
});
ipcMain.handle('close-private-window', () => {
  try { if (privateWin && !privateWin.isDestroyed()) privateWin.close(); } catch (err) {}
  return true;
});
// 独立窗口选中同事后，直接让主窗口进入该私聊会话
ipcMain.on('private-started', (e, payload) => {
  showMainWindow();
  if (win && !win.isDestroyed()) {
    try { win.webContents.send('private-started', payload || {}); } catch (err) {}
  }
});

// 单实例锁：始终只保留一个畅联进程/一个托盘图标，重复双击桌面图标只唤起已有窗口
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) showMainWindow();
    else if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
}

app.whenReady().then(() => {
  if (!gotLock) return;
  Menu.setApplicationMenu(null); // 去掉顶部菜单栏；帮助/使用说明在托盘右键菜单和设置面板里

  // 升级兼容：任何一次启动都把旧版（1.9.26 及以前）写下的「无参数」自启项迁移为带参数版本。
  // 旧项不带 --start-minimized，导致新版无法识别自启、每次仍弹窗；这里无条件修好，换装后开一次即生效。
  try {
    const legacy = app.getLoginItemSettings && app.getLoginItemSettings();
    if (legacy && legacy.openAtLogin) {
      // 旧项开着 → 删掉 Electron 生成的无参数项，改写成自己的带参数项
      try { app.setLoginItemSettings({ openAtLogin: false }); } catch (e) {}
      const exe = app.getPath('exe');
      try { execFileSync('reg', ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', '"' + exe + '" ' + START_MINimized_FLAG, '/f'], { windowsHide: true }); } catch (e) {}
    }
  } catch (e) {}

  // 开机自启：静默在托盘运行，不弹主窗口（自动登录后保持后台，有消息托盘闪烁提示）
  // 优先认自启项带的 --start-minimized 参数（Windows 上最可靠），wasOpenedAtLogin 兜底
  let openedAtLogin = process.argv.indexOf(START_MINimized_FLAG) >= 0;
  if (!openedAtLogin) { try { openedAtLogin = !!(app.getLoginItemSettings && app.getLoginItemSettings().wasOpenedAtLogin); } catch (e) {} }
  createWindow(!openedAtLogin);
  createTray(); // 右下角托盘常驻
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
    else showMainWindow();
  });

});

// 最小化 / 关闭窗口只是隐藏到托盘，所以 window-all-closed 不再退出；退出统一走 before-quit（托盘菜单/任务管理器）
app.on('before-quit', () => { isQuitting = true; stopTrayBlink(); });
app.on('window-all-closed', () => {
  if (isQuitting && process.platform !== 'darwin') app.quit();
});
