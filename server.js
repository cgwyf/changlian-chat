/**
 * 畅联 · 自托管团队沟通工具
 * - 账号密码登录（users.json + token 鉴权）
 * - 群聊（公共频道）+ 一对一私聊
 * - 文本消息 + 文件传输（图片预览 / 其他文件下载）
 * - 消息撤回（发送者 5 分钟内）
 * - 私聊已读回执
 * - @提醒（前端）
 * - 组织架构（部门 / 成员，org.json）
 * - 消息历史持久化 + 文件存储 uploads/
 * - 管理后台 API（admin 角色）
 * - 绑 0.0.0.0，局域网可访问
 */
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const multer = require('multer');

const PORT = process.env.PORT || 4000;
// 版本号统一从 package.json 读取，避免界面显示的版本写死滞后
let APP_VERSION = '1.4.1';
try {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8'));
  if (pkg && pkg.version) APP_VERSION = pkg.version;
} catch (e) { /* 读不到就用默认值 */ }
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const UPLOAD_DIR = path.join(ROOT, 'uploads');
const DATA_DIR = path.join(ROOT, 'data');
const UPDATE_DIR = path.join(ROOT, 'updates'); // 客户端安装包（在线更新用，只读下发）
const UPDATE_MANIFEST = path.join(UPDATE_DIR, 'manifest.json');
const MSG_FILE = path.join(DATA_DIR, 'messages.json');
const MSG_BACKUP_DIR = path.join(DATA_DIR, 'msg-backups');
const USER_FILE = path.join(DATA_DIR, 'users.json');
const GROUP_FILE = path.join(DATA_DIR, 'groups.json');
const RECALL_WINDOW = 5 * 60 * 1000; // 撤回时限：5 分钟

[PUBLIC_DIR, UPLOAD_DIR, DATA_DIR, MSG_BACKUP_DIR].forEach((d) => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
});

// ---------- 用户系统 ----------
function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}
function loadUsers() {
  if (!fs.existsSync(USER_FILE)) {
    const def = [{ username: 'admin', password: sha256('admin123'), displayName: '管理员', role: 'admin', active: true }];
    fs.writeFileSync(USER_FILE, JSON.stringify(def, null, 2));
    console.log('[初始化] 已创建默认管理员账号  admin / admin123  （请尽快登录后修改）');
    return def;
  }
  try {
    const u = JSON.parse(fs.readFileSync(USER_FILE, 'utf8'));
    return Array.isArray(u) ? u : [];
  } catch (e) {
    return [];
  }
}
let users = loadUsers();
function saveUsers() {
  fs.writeFileSync(USER_FILE, JSON.stringify(users, null, 2));
}

// ---------- 组织架构 ----------
const ORG_FILE = path.join(DATA_DIR, 'org.json');
const DEFAULT_DEPTS = ['总经办', '行政部', '人力资源部', '财务部', '技术部', '研发部', '产品部', '市场部', '销售部', '客服部', '运营部'];
function loadOrg() {
  const def = { company: '示例公司', departments: DEFAULT_DEPTS.map((n, i) => ({ id: 'd' + (i + 1), name: n })) };
  if (!fs.existsSync(ORG_FILE)) { fs.writeFileSync(ORG_FILE, JSON.stringify(def, null, 2)); return def; }
  try {
    const o = JSON.parse(fs.readFileSync(ORG_FILE, 'utf8'));
    if (!o || !Array.isArray(o.departments)) return def;
    o.company = o.company || '示例公司';
    return o;
  } catch (e) { return def; }
}
let org = loadOrg();
function saveOrg() { fs.writeFileSync(ORG_FILE, JSON.stringify(org, null, 2)); }

// ---------- 公共频道发言权限（全员禁言 + 白名单）----------
// 配置存 data/public-config.json：{ enabled: 是否开启全员禁言, whitelist: 允许发言的用户名数组 }
// 只有 enabled=true 时才拦截；白名单内用户（及 admin）在任何情况下都能发。
const PUBLIC_CONFIG_FILE = path.join(DATA_DIR, 'public-config.json');
function loadPublicConfig() {
  const def = { enabled: false, whitelist: [] };
  if (!fs.existsSync(PUBLIC_CONFIG_FILE)) { fs.writeFileSync(PUBLIC_CONFIG_FILE, JSON.stringify(def, null, 2)); return def; }
  try {
    const c = JSON.parse(fs.readFileSync(PUBLIC_CONFIG_FILE, 'utf8'));
    return {
      enabled: !!c.enabled,
      whitelist: Array.isArray(c.whitelist) ? c.whitelist.filter(Boolean).map(String) : [],
    };
  } catch (e) { return def; }
}
let publicConfig = loadPublicConfig();
function savePublicConfig() {
  fs.writeFileSync(PUBLIC_CONFIG_FILE, JSON.stringify(publicConfig, null, 2));
}
// 某用户是否可以在公共频道发言：admin 永远可发；未开启禁言时人人可发；
// 开启禁言时仅白名单内用户可发。
function canPostPublic(u) {
  if (!u) return false;
  if (u.role === 'admin') return true;
  if (!publicConfig.enabled) return true;
  return publicConfig.whitelist.includes(u.username);
}
function onlineUsernames() {
  const set = new Set();
  clients.forEach((u) => set.add(u.username));
  return set;
}

const tokens = new Map(); // token -> { username, name, color, role }
function genToken() {
  return crypto.randomBytes(24).toString('hex');
}
function authToken(req) {
  const h = req.headers['authorization'] || '';
  const t = h.startsWith('Bearer ') ? h.slice(7) : req.query.token || '';
  const info = tokens.get(t);
  if (!info) return null;
  // 账号已被删除或停用：旧 token 立即失效（防止删号后凭旧 token 继续调接口）
  if (!users.some((x) => x.username === info.username && x.active)) return null;
  return info;
}

const COLORS = ['#e74c3c', '#3498db', '#2ecc71', '#f39c12', '#9b59b6', '#1abc9c', '#e67e22', '#16a085', '#c0392b', '#2980b9'];
let colorIdx = 0;

// ---------- 消息存储 ----------
let messages = [];
if (fs.existsSync(MSG_FILE)) {
  try {
    messages = JSON.parse(fs.readFileSync(MSG_FILE, 'utf8'));
    if (!Array.isArray(messages)) messages = [];
  } catch (e) {
    messages = [];
  }
}
let saveTimer = null;
function saveMessages() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.writeFile(MSG_FILE, JSON.stringify(messages), () => {});
  }, 500);
}

// ---------- 聊天记录备份 ----------
// 设计：每份备份是带时间戳的 JSON（{ts, count, messages}），存 data/msg-backups/。
// 生成时机：① 每天自动一次（可配）② 换机部署/恢复等"覆盖前"强制留底 ③ 管理员手动。
// 只增不覆盖历史备份，按保留份数裁剪最旧的。
const MSG_BACKUP_CONFIG_FILE = path.join(DATA_DIR, 'msg-backup-config.json');
const DEFAULT_MSG_BACKUP_CONFIG = { enabled: true, keep: 10, intervalHours: 24, lastBackupAt: 0 };
function loadMsgBackupConfig() {
  if (!fs.existsSync(MSG_BACKUP_CONFIG_FILE)) {
    try { fs.writeFileSync(MSG_BACKUP_CONFIG_FILE, JSON.stringify(DEFAULT_MSG_BACKUP_CONFIG, null, 2)); } catch (e) {}
    return { ...DEFAULT_MSG_BACKUP_CONFIG };
  }
  try {
    const c = JSON.parse(fs.readFileSync(MSG_BACKUP_CONFIG_FILE, 'utf8')) || {};
    const keep = Number(c.keep);
    const hours = Number(c.intervalHours);
    return {
      enabled: c.enabled !== false,
      keep: Number.isFinite(keep) && keep >= 1 && keep <= 200 ? Math.floor(keep) : 10,
      intervalHours: Number.isFinite(hours) && hours >= 1 && hours <= 720 ? Math.floor(hours) : 24,
      lastBackupAt: Number(c.lastBackupAt) || 0,
    };
  } catch (e) { return { ...DEFAULT_MSG_BACKUP_CONFIG }; }
}
let msgBackupConfig = loadMsgBackupConfig();
function saveMsgBackupConfig() {
  try { fs.writeFileSync(MSG_BACKUP_CONFIG_FILE, JSON.stringify(msgBackupConfig, null, 2)); } catch (e) {}
}
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function backupStamp(ts) {
  const d = new Date(ts);
  // 带毫秒：避免同一秒内的多次备份（立即备份/导入前留底/恢复前留底）覆盖同一个文件
  return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '-' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds()) + '-' + String(d.getMilliseconds()).padStart(3, '0');
}
// 生成一份聊天记录备份，返回 { ok, name, count }；reason 记入备份元信息
function backupMessages(reason) {
  try {
    if (!fs.existsSync(MSG_BACKUP_DIR)) fs.mkdirSync(MSG_BACKUP_DIR, { recursive: true });
    const ts = Date.now();
    const name = 'messages-' + backupStamp(ts) + '.json';
    const payload = { ts, time: new Date(ts).toLocaleString('zh-CN'), reason: reason || '手动备份', count: messages.length, messages };
    fs.writeFileSync(path.join(MSG_BACKUP_DIR, name), JSON.stringify(payload, null, 2));
    msgBackupConfig.lastBackupAt = ts;
    saveMsgBackupConfig();
    // 裁剪：只保留最近 keep 份
    const list = fs.readdirSync(MSG_BACKUP_DIR).filter((f) => /^messages-.*\.json$/.test(f)).sort();
    const keep = msgBackupConfig.keep;
    if (list.length > keep) {
      for (const f of list.slice(0, list.length - keep)) {
        try { fs.unlinkSync(path.join(MSG_BACKUP_DIR, f)); } catch (e) {}
      }
    }
    console.log('[聊天备份] 已生成 ' + name + '（' + messages.length + ' 条，' + payload.reason + '）');
    return { ok: true, name, count: messages.length };
  } catch (e) {
    console.error('[聊天备份] 失败：' + e.message);
    return { ok: false, error: e.message };
  }
}
function listMsgBackups() {
  try {
    if (!fs.existsSync(MSG_BACKUP_DIR)) return [];
    return fs.readdirSync(MSG_BACKUP_DIR)
      .filter((f) => /^messages-.*\.json$/.test(f))
      .map((f) => {
        try {
          const st = fs.statSync(path.join(MSG_BACKUP_DIR, f));
          const meta = JSON.parse(fs.readFileSync(path.join(MSG_BACKUP_DIR, f), 'utf8'));
          return { name: f, size: st.size, mtime: st.mtimeMs, ts: meta.ts || st.mtimeMs, count: meta.count || 0, reason: meta.reason || '' };
        } catch (e) { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.ts - a.ts);
  } catch (e) { return []; }
}

// ---------- 群聊存储 ----------
let groups = [];
if (fs.existsSync(GROUP_FILE)) {
  try {
    groups = JSON.parse(fs.readFileSync(GROUP_FILE, 'utf8'));
    if (!Array.isArray(groups)) groups = [];
  } catch (e) { groups = []; }
}
let groupSaveTimer = null;
function saveGroups() {
  if (groupSaveTimer) return;
  groupSaveTimer = setTimeout(() => {
    groupSaveTimer = null;
    fs.writeFile(GROUP_FILE, JSON.stringify(groups), () => {});
  }, 500);
}
function isGroupMember(g, username) { return g && Array.isArray(g.members) && g.members.includes(username); }

// ---------- 文件保留期 / 自动清理（两段式：超期先进回收站，回收站再到期才真删） ----------
// 设计要点：① 绝不直接 unlink 用户文件，先 rename 到 _trash 且可一键恢复；
// ② 移入回收站时刷新 mtime，让回收站计时从移入那一刻开始；③ 同步把历史消息标记 expired，避免死链。
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const CLEAN_LOG_FILE = path.join(DATA_DIR, 'cleanup-log.json');
// 撤回诊断日志：记录每次 recall 的来源账号/IP/消息，用于排查「莫名被撤回」问题
const RECALL_LOG_FILE = path.join(DATA_DIR, 'recall-log.json');
function appendRecallLog(entry) {
  try {
    let arr = [];
    try { arr = JSON.parse(fs.readFileSync(RECALL_LOG_FILE, 'utf8')); if (!Array.isArray(arr)) arr = []; } catch (e) {}
    arr.push(Object.assign({ ts: Date.now(), time: new Date().toLocaleString('zh-CN') }, entry));
    if (arr.length > 200) arr = arr.slice(-200);
    fs.writeFileSync(RECALL_LOG_FILE, JSON.stringify(arr, null, 2));
  } catch (e) {}
}
const TRASH_DIR = path.join(UPLOAD_DIR, '_trash');
const DEFAULT_STORAGE_CONFIG = { fileRetentionDays: 30, trashDays: 7, autoCleanFiles: true, lastCleanAt: 0 };
function clampDays(v, def, min, max) {
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? Math.floor(n) : def;
}
function loadStorageConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULT_STORAGE_CONFIG, null, 2)); } catch (e) {}
    return { ...DEFAULT_STORAGE_CONFIG };
  }
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) || {};
    return {
      fileRetentionDays: clampDays(c.fileRetentionDays, 30, 1, 3650),
      trashDays: clampDays(c.trashDays, 7, 0, 365),
      autoCleanFiles: c.autoCleanFiles !== false,
      lastCleanAt: Number(c.lastCleanAt) || 0,
    };
  } catch (e) { return { ...DEFAULT_STORAGE_CONFIG }; }
}
let storageConfig = loadStorageConfig();
function saveStorageConfig() {
  try { fs.writeFileSync(CONFIG_FILE, JSON.stringify(storageConfig, null, 2)); } catch (e) {}
}
function readCleanLog() {
  try { const a = JSON.parse(fs.readFileSync(CLEAN_LOG_FILE, 'utf8')); return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
function appendCleanLog(items) {
  if (!items || !items.length) return;
  const log = readCleanLog().concat(items).slice(-200);
  try { fs.writeFileSync(CLEAN_LOG_FILE, JSON.stringify(log, null, 2)); } catch (e) {}
}
function scanFiles(dir) {
  let out = [];
  try {
    out = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && !d.name.startsWith('.'))
      .map((d) => {
        const p = path.join(dir, d.name), st = fs.statSync(p);
        return { name: d.name, size: st.size, mtime: st.mtimeMs, path: p };
      });
  } catch (e) { /* 目录不存在时视为空 */ }
  return out;
}
function sumSize(list) { return list.reduce((s, f) => s + f.size, 0); }
function fileNameFromUrl(url) {
  const raw = String(url || '').split('/').pop();
  try { return decodeURIComponent(raw); } catch (e) { return raw; }
}
function markMessages(names, expired) {
  const set = new Set(names);
  let changed = 0;
  messages.forEach((m) => {
    if (!m.file) return;
    // 普通文件看 file.url；文件夹消息（保留目录结构的那种）看里面每个文件的 url
    const urls = [];
    if (m.file.url) urls.push(m.file.url);
    if (Array.isArray(m.file.entries)) m.file.entries.forEach((e) => { if (e && e.url) urls.push(e.url); });
    if (!urls.length) return;
    if (!urls.some((u) => set.has(fileNameFromUrl(u)))) return;
    if (expired && !m.file.expired) { m.file.expired = true; changed++; }
    if (!expired && m.file.expired) { delete m.file.expired; changed++; }
  });
  if (changed) saveMessages();
  return changed;
}
function runCleanup(force) {
  if (!force && !storageConfig.autoCleanFiles) return { ok: true, skipped: true };
  if (!fs.existsSync(TRASH_DIR)) { try { fs.mkdirSync(TRASH_DIR, { recursive: true }); } catch (e) {} }
  const now = Date.now();
  const files = scanFiles(UPLOAD_DIR);
  const trash = scanFiles(TRASH_DIR);
  const logs = [], moved = [];
  let trashed = 0, trashedSize = 0, purged = 0, purgedSize = 0;
  files.forEach((f) => {
    if (now - f.mtime < storageConfig.fileRetentionDays * 86400000) return;
    const dest = path.join(TRASH_DIR, f.name);
    if (fs.existsSync(dest)) {
      logs.push({ ts: now, action: 'skip', name: f.name, size: f.size, reason: '回收站已有同名文件，暂不处理' });
      return;
    }
    try {
      fs.renameSync(f.path, dest);
      const t = now / 1000;
      try { fs.utimesSync(dest, t, t); } catch (e) {} // 回收站计时从移入时刻起算
      trashed++; trashedSize += f.size; moved.push(f.name);
      logs.push({ ts: now, action: 'trash', name: f.name, size: f.size, reason: '超过保留期 ' + storageConfig.fileRetentionDays + ' 天' });
    } catch (e) {
      logs.push({ ts: now, action: 'skip', name: f.name, size: f.size, reason: '移动失败：' + e.message });
    }
  });
  trash.forEach((f) => {
    if (now - f.mtime < storageConfig.trashDays * 86400000) return;
    try {
      fs.unlinkSync(f.path);
      purged++; purgedSize += f.size;
      logs.push({ ts: now, action: 'purge', name: f.name, size: f.size, reason: '回收站保留期 ' + storageConfig.trashDays + ' 天已满' });
    } catch (e) {}
  });
  const marked = moved.length ? markMessages(moved, true) : 0;
  appendCleanLog(logs);
  storageConfig.lastCleanAt = now;
  saveStorageConfig();
  if (trashed || purged) console.log('[文件清理] 移入回收站 ' + trashed + ' 个，彻底删除 ' + purged + ' 个');
  return { ok: true, trashed, trashedSize, purged, purgedSize, marked, at: now };
}
function storageStats() {
  const files = scanFiles(UPLOAD_DIR), trash = scanFiles(TRASH_DIR), now = Date.now();
  return {
    config: { ...storageConfig },
    uploads: {
      count: files.length, size: sumSize(files),
      expiring: files.filter((f) => now - f.mtime >= storageConfig.fileRetentionDays * 86400000).length,
      path: UPLOAD_DIR, // 供桌面客户端「打开文件位置」用（服务端以 SYSTEM 跑，无法自己弹窗口）
    },
    trash: {
      count: trash.length, size: sumSize(trash),
      items: trash.sort((a, b) => b.mtime - a.mtime).slice(0, 20).map((f) => ({ name: f.name, size: f.size, mtime: f.mtime })),
    },
    log: readCleanLog().slice(-30).reverse(),
  };
}

// ---------- P2P 直传：信令 + 内存中转，服务端不落盘 ----------
// 目标：文件本体从「发送者电脑」直接流向「接收者电脑」，服务端既不存文件也不中转字节，
// 只有当直连不可用时才启用「内存中转」兜底（字节只在内存里过一下，绝不写硬盘）。
//
// 1) 发送方把「传输清单」（文件名、大小、目录结构、自己的内网地址）登记到服务端；
// 2) 接收方点「下载」→ 先按清单里的候选地址直连发送方，失败再向服务端申请中转；
// 3) 中转时服务端只在两条 WebSocket 之间转发二进制帧，自己不落盘。
const TRANSFER_TTL = 24 * 60 * 60 * 1000;             // 清单保留 24 小时
const transfers = new Map();                        // id -> { id, from, chatType, to, groupId, name, size, isFolder, folderName, fileCount, entries, host, ts }
const pullWaiters = new Map();                      // id -> Set<ws>  正在等这个传输的接收方
const streaming = new Set();                        // id            发送方正在推流（避免重复推）
const P2P_FILE = path.join(DATA_DIR, 'p2p.json');   // 清单持久化（只有元数据，绝不存文件字节）

// 清单落盘：服务端重启后仍能查到发送方的内网地址（只存清单，不存文件本体）
function loadTransfers() {
  try {
    if (!fs.existsSync(P2P_FILE)) return;
    const obj = JSON.parse(fs.readFileSync(P2P_FILE, 'utf8'));
    const now = Date.now();
    Object.keys(obj || {}).forEach((k) => {
      const t = obj[k];
      if (!t || !t.id) return;
      if (now - (t.ts || 0) > TRANSFER_TTL) return;
      transfers.set(t.id, t);
    });
  } catch (e) { /* 读不到就当没有清单 */ }
}
function saveTransfers() {
  try {
    const obj = {};
    transfers.forEach((t, k) => { obj[k] = t; });
    fs.writeFileSync(P2P_FILE, JSON.stringify(obj));
  } catch (e) { /* 写失败不影响功能 */ }
}
loadTransfers();

function cleanTransfers() {
  const now = Date.now();
  let dirty = false;
  for (const [k, v] of transfers) {
    if (now - v.ts > TRANSFER_TTL) { transfers.delete(k); pullWaiters.delete(k); streaming.delete(k); dirty = true; }
  }
  if (dirty) saveTransfers();
}
setInterval(cleanTransfers, 10 * 60 * 1000);

// 二进制帧格式（30 字节头 + 数据）
// [0]=0xF1 [1]=版本 [2..17]=传输ID(16字节) [18..21]=条目序号 [22..25]=条目内偏移 [26..29]=数据长度
const P2P_FRAME_HEAD = 30;
const P2P_MAGIC = 0xf1;
function parseP2PFrame(buf) {
  if (!buf || buf.length < P2P_FRAME_HEAD) return null;
  if (buf[0] !== P2P_MAGIC) return null;
  return {
    id: buf.slice(2, 18).toString('hex'),
    index: buf.readUInt32BE(18),
    offset: buf.readUInt32BE(22),
    length: buf.readUInt32BE(26),
    payload: buf.slice(P2P_FRAME_HEAD),
  };
}
function p2pId() { return crypto.randomBytes(16).toString('hex'); }
function canAccessTransfer(t, username) {
  if (!t) return false;
  if (t.chatType === 'public') return true;
  if (t.chatType === 'private') return t.from === username || t.to === username;
  const g = groups.find((x) => x.id === t.groupId);
  return !!(g && isGroupMember(g, username));
}

// ---------- Express ----------
const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
// ---- CORS（允许客户端跨域连服务端，如 Electron 桌面端 / 调试页）----
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
// 聊天记录导入可能一次上传数千条消息，放宽 body 上限到 64MB（其余接口不受影响）
app.use(express.json({ limit: '64mb' }));
// 免重装架构：前端界面由服务端实时下发，必须禁止客户端（含 Electron）缓存，
// 否则 Electron 会一直复用旧 app.js / index.html，导致后端改了前端却“不生效”。
app.use(express.static(PUBLIC_DIR, {
  etag: false,
  lastModified: false,
  setHeaders: (res, filePath) => {
    // Service Worker 脚本不能用 no-store（浏览器会告警、影响更新检查），
    // 用 no-cache 让它每次校验但可以正常注册/更新；其余前端仍强制不缓存以保证实时下发。
    if (/(^|[\\/])sw\.js$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, must-revalidate, max-age=0');
      return;
    }
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    // manifest 需要正确的 MIME 类型才能被浏览器识别为 PWA
    if (/(^|[\\/])manifest\.webmanifest$/i.test(filePath)) {
      res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    }
  },
}));
// 回收站与隐藏文件不允许通过 HTTP 下载（文件清理后聊天里只显示「文件已过期」）
app.use('/uploads', (req, res, next) => {
  if (/^\/(?:_trash(?:\/|$)|\.)/i.test(req.path)) return res.status(404).end();
  next();
}, express.static(UPLOAD_DIR, { maxAge: 0 }));

// ---- 健康检查（无需登录，供客户端/管理员排查连通性）----
// 实时读取版本号：前端「自动更新」检测依赖 health 返回的版本变化。
// 若用启动时缓存的 APP_VERSION，改了 package.json 不重启服务端就永远检测不到更新。
function currentVersion() {
  try {
    let s = fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8');
    if (s.charCodeAt(0) === 0xFEFF) s = s.slice(1); // 兼容带 BOM 的 JSON
    const pkg = JSON.parse(s);
    if (pkg && pkg.version) return pkg.version;
  } catch (e) {}
  return APP_VERSION;
}
// 当前用户在公共频道的发言权限（客户端据此禁用/启用发送框）
app.get('/api/public-permission', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  res.json({ canPost: canPostPublic(u), muted: !!publicConfig.enabled });
});

app.get('/api/health', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.json({ ok: true, version: currentVersion(), online: wss.clients.size, time: Date.now() });
});

// ---- 客户端在线更新（原生能力变更时，用户自己下载安装，不用人工发安装包）----
// manifest.json 由 tools/publish-client-update.js 生成；服务端每次现读，发布新版无需重启。
function readClientUpdate() {
  try {
    let raw = fs.readFileSync(UPDATE_MANIFEST, 'utf8');
    if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);
    const m = JSON.parse(raw);
    if (!m || !m.version || !m.file) return null;
    const file = path.basename(String(m.file).replace(/\\/g, '/'));
    if (!/^[^\\/:*?"<>|]+\.exe$/i.test(file) || file.indexOf('..') >= 0) return null; // 防目录穿越
    const fp = path.join(UPDATE_DIR, file);
    if (!fs.existsSync(fp) || !fs.statSync(fp).isFile()) return null;
    return {
      ok: true,
      version: String(m.version),
      // 老壳 preload 里 clientVersion 可能读不到，本机版本未知时按这个基线判断
      baseline: String(m.baseline || ''),
      file,
      size: fs.statSync(fp).size,
      sha512: String(m.sha512 || ''),
      notes: String(m.notes || ''),
      publishedAt: String(m.publishedAt || ''),
    };
  } catch (e) { return null; }
}
app.get('/api/client-update', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.json(readClientUpdate() || { ok: false });
});
// 只下发 manifest 里登记过的安装包，不接受任意路径参数
app.get('/api/client-update/download', (req, res) => {
  const info = readClientUpdate();
  if (!info) return res.status(404).send('暂无可下载的客户端安装包');
  res.download(path.join(UPDATE_DIR, info.file), info.file);
});

// ---- 登录 ----
app.post('/login', (req, res) => {
  const body = req.body || {};
  const un = (body.username || '').trim();
  const u = users.find((x) => x.username === un);
  if (!u || !u.active || u.password !== sha256(body.password || '')) {
    return res.status(401).json({ error: '账号或密码错误' });
  }
  const token = genToken();
  const color = COLORS[colorIdx++ % COLORS.length];
  // 单点登录：同一账号只保留最新 token，旧 token 立即作废（旧连接的 HTTP 请求会 401，WS 连接会被主动踢下线）
  for (const [t, info] of tokens) if (info.username === u.username) tokens.delete(t);
  tokens.set(token, { username: u.username, name: u.displayName, color, role: u.role });
  res.json({ token, username: u.username, name: u.displayName, color, role: u.role });
});

// ---- 修改自己的密码（需登录） ----
app.put('/api/me/password', (req, res) => {
  const u = authToken(req);
  if (!u) return res.status(401).json({ error: '未登录' });
  const body = req.body || {};
  const oldP = body.oldPassword || '';
  const newP = body.newPassword || '';
  const user = users.find((x) => x.username === u.username);
  if (!user) return res.status(404).json({ error: '账号不存在' });
  if (user.password !== sha256(oldP)) return res.status(400).json({ error: '原密码不正确' });
  if (newP.length < 6) return res.status(400).json({ error: '新密码至少 6 位' });
  user.password = sha256(newP);
  saveUsers();
  res.json({ ok: true });
});

// ---- 文件上传（需登录） ----
// busboy 默认按 latin1 解析 multipart 的 filename，中文文件名会变乱码；此处还原为 UTF-8
function fixFilename(n) {
  if (!n || !/[\u0080-\u00ff]/.test(n)) return n; // 纯 ASCII 或已是正常中文，不要动
  const fixed = Buffer.from(n, 'latin1').toString('utf8');
  return fixed.indexOf('\uFFFD') >= 0 ? n : fixed; // 解不出合法 UTF-8 就保留原值
}
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const orig = fixFilename(file.originalname);
    const ext = path.extname(orig) || '';
    const base = path.basename(orig, ext) || 'file';
    const safe = base.replace(/[^\w一-龥.\-]/g, '_').slice(0, 60);
    cb(null, Date.now() + '_' + safe + ext);
  },
});
const upload = multer({ storage, limits: { fileSize: 2 * 1024 * 1024 * 1024 } }); // 单文件 2GB（局域网内部足够；超大文件建议其他方式）
app.post('/upload', (req, res) => {
  if (!authToken(req)) return res.status(401).json({ error: '未登录' });
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: '上传失败' });
    if (!req.file) return res.status(400).json({ error: '未收到文件' });
    res.json({
      url: '/uploads/' + encodeURIComponent(req.file.filename),
      name: fixFilename(req.file.originalname),
      size: req.file.size,
      mime: req.file.mimetype,
    });
  });
});

// ---- 历史消息 ----
app.get('/api/history', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  const { type, me, with: partner, groupId } = req.query;
  let result;
  if (type === 'private' && me && partner) {
    result = messages.filter(
      (m) =>
        m.type === 'private' &&
        ((m.fromUser === me && m.toUser === partner) || (m.fromUser === partner && m.toUser === me))
    );
  } else if (type === 'group' && groupId) {
    const g = groups.find((x) => x.id === groupId);
    if (!g || !isGroupMember(g, u.username)) return res.status(403).json({ error: '无权查看该群' });
    result = messages.filter((m) => m.type === 'group' && m.groupId === groupId);
  } else {
    result = messages.filter((m) => m.type === 'public');
  }
  res.json(result.slice(-500));
});

// ---- 导出本人可见的全部聊天记录（普通用户可用，供客户端「备份到本地」） ----
// 只导出当前账号有权看到的消息：公共频道 + 与我相关的私聊 + 我所在的群。
// 不落盘、不截断，直接返回 JSON；由客户端主进程写到用户选的本地路径。
app.get('/api/messages/export', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  const me = u.username;
  const myGroupIds = groups.filter((g) => isGroupMember(g, me)).map((g) => g.id);
  const own = messages.filter((m) => {
    if (m.type === 'public') return true;
    if (m.type === 'private') return m.fromUser === me || m.toUser === me;
    if (m.type === 'group') return myGroupIds.includes(m.groupId);
    return false;
  });
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    ok: true,
    format: '畅联聊天记录备份',
    version: 1,
    exportedAt: Date.now(),
    exportedBy: me,
    count: own.length,
    messages: own,
  });
});

// ---- 从备份文件导入聊天记录（普通用户可用） ----
// 语义=合并而非覆盖：按消息 id 去重，只补进服务端还没有的消息。
// 只接受当前账号有权看到的消息（public / 与我相关私聊 / 我所在群），不会因导入看到别人的私聊。
// 请求体可能较大（数千条消息），故单独放宽 body 限制（见 express.json 配置）。
app.post('/api/messages/import', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  const me = u.username;
  const body = req.body || {};
  const incoming = body.messages;
  if (!Array.isArray(incoming)) return res.status(400).json({ error: '备份文件格式不对：缺少消息数组' });
  if (incoming.length === 0) return res.json({ ok: true, added: 0, total: messages.length });
  if (incoming.length > 20000) return res.status(400).json({ error: '备份消息数超过 20000 条，拒绝导入' });

  // 先做一次强制留底：导入前把当前数据备份，避免误导入后无法回退
  backupMessages('导入前自动留底');

  const myGroupIds = groups.filter((g) => isGroupMember(g, me)).map((g) => g.id);
  const existing = new Set(messages.map((m) => m.id));
  let added = 0;
  for (const m of incoming) {
    if (!m || typeof m !== 'object' || !m.id || existing.has(m.id)) continue;
    let allowed = false;
    if (m.type === 'public') allowed = true;
    else if (m.type === 'private') allowed = (m.fromUser === me || m.toUser === me);
    else if (m.type === 'group') allowed = myGroupIds.includes(m.groupId);
    if (!allowed) continue;
    messages.push(m);
    existing.add(m.id);
    added++;
  }
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  fs.writeFileSync(MSG_FILE, JSON.stringify(messages));
  console.log('[聊天备份] ' + me + ' 导入 ' + added + ' 条消息（现有 ' + messages.length + ' 条）');
  res.json({ ok: true, added, total: messages.length });
});

// ---- 管理后台 API（仅 admin） ----
function requireAdmin(req, res, next) {
  const u = authToken(req);
  if (!u || u.role !== 'admin') return res.status(403).json({ error: '无权限' });
  next();
}

// ---- 公共频道发言权限配置（仅 admin）----
app.get('/admin/public-config', requireAdmin, (req, res) => {
  res.json({ enabled: !!publicConfig.enabled, whitelist: publicConfig.whitelist.slice() });
});
app.put('/admin/public-config', requireAdmin, (req, res) => {
  const b = req.body || {};
  const enabled = !!b.enabled;
  const whitelist = Array.isArray(b.whitelist)
    ? b.whitelist.filter(Boolean).map(String).slice(0, 500)
    : publicConfig.whitelist.slice();
  publicConfig.enabled = enabled;
  publicConfig.whitelist = whitelist;
  savePublicConfig();
  // 通知所有在线客户端刷新发言权限（总开关刚被切换时立即生效）
  broadcast({ type: 'public_permission_changed', enabled: publicConfig.enabled });
  res.json({ ok: true, enabled: publicConfig.enabled, whitelist: publicConfig.whitelist.slice() });
});

// 诊断：撤回日志（仅 admin，只读）——排查「文件莫名被撤回」
app.get('/api/diag/recall-log', requireAdmin, (req, res) => {
  try {
    const arr = JSON.parse(fs.readFileSync(RECALL_LOG_FILE, 'utf8'));
    res.json(Array.isArray(arr) ? arr.slice(-100) : []);
  } catch (e) { res.json([]); }
});

// ---- 传输记录中心：汇总所有文件传输流水（普通用户只看自己参与的）----
app.get('/api/transfers', (req, res) => {
  const u = authToken(req);
  if (!u) return res.status(401).json({ error: '未登录' });
  const isAdmin = u.role === 'admin';
  const me = u.username || u.name || '';
  const out = [];
  messages.forEach((m) => {
    if (!m || !m.file) return;
    const f = m.file;
    const from = m.fromUser || m.from || '';
    // 公共频道的消息没有 to 字段（全员可见），统一标成「公共频道」
    const isPublic = m.type === 'public';
    const to = isPublic ? '公共频道' : (m.toUser || m.to || '');
    // 权限：管理员看全部；普通用户只看自己发出或接收的
    if (!isAdmin) {
      const involved = (from && (from === me || from === u.name)) || (!isPublic && to && (to === me || to === u.name));
      if (!involved) return;
    }
    // 状态判定：已下载=完成；对方已读但未下载=已送达未下载；否则=已发送
    const dl = Array.isArray(m.downloadedBy) ? m.downloadedBy : [];
    const rd = Array.isArray(m.readBy) ? m.readBy : [];
    let status = 'sent';
    if (dl.length) status = 'done';
    else if (rd.length) status = 'delivered';
    if (m.recalled) status = 'recalled';
    // 传输通道：文件有 url 说明经服务器中转存储；无 url 说明是纯 P2P 直连
    // （transfers 清单只保留 TTL 内的活跃传输，不能当历史依据）
    const via = f.url ? 'relay' : 'p2p';
    // 跳转用的会话 key（与前端 sessionKey() 规则一致：public / group:<id> / private:<用户名>）
    // 放在服务端算好，前端直接用，避免靠 from/to 猜测导致跳错或跳不动
    const mType = m.type || 'private';
    let sessionKey = 'public';
    if (mType === 'group') sessionKey = 'group:' + (m.groupId || '');
    else if (mType === 'private') {
      // 对方 = 不是自己的那一端（admin 用 name 也认）
      const peerName = (from === me || from === (u.name || '')) ? to : from;
      sessionKey = 'private:' + peerName;
    }
    out.push({
      id: m.id,
      ts: m.ts || 0,
      type: mType,
      sessionKey,
      groupId: m.groupId || '',
      from,
      to,
      name: f.isFolder ? (f.folderName || '文件夹') : (f.name || '未命名文件'),
      isFolder: !!f.isFolder,
      fileCount: f.fileCount || (f.entries && f.entries.length) || 1,
      size: Number(f.size) || 0,
      status,
      via,
      readBy: rd.slice(),
      downloadedBy: dl.slice(),
      transferId: f.transferId || '',
      fileId: f.fileId || m.fileId || ''
    });
  });
  out.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  // 单个用户的传输数量有限，截断到最近 1000 条，防止响应过大
  res.json({ transfers: out.slice(0, 1000), total: out.length, scope: isAdmin ? 'all' : 'self' });
});

// ---- 文件存储 / 保留期设置 / 立即清理 / 回收站恢复（仅 admin） ----
app.get('/admin/storage', requireAdmin, (req, res) => { res.json(storageStats()); });
app.put('/admin/storage/config', requireAdmin, (req, res) => {
  const b = req.body || {};
  if (b.fileRetentionDays !== undefined) storageConfig.fileRetentionDays = clampDays(b.fileRetentionDays, 30, 1, 3650);
  if (b.trashDays !== undefined) storageConfig.trashDays = clampDays(b.trashDays, 7, 0, 365);
  if (b.autoCleanFiles !== undefined) storageConfig.autoCleanFiles = !!b.autoCleanFiles;
  saveStorageConfig();
  res.json({ ok: true, config: { ...storageConfig } });
});
app.post('/admin/storage/cleanup', requireAdmin, (req, res) => { res.json(runCleanup(true)); });
app.post('/admin/storage/restore', requireAdmin, (req, res) => {
  const name = String((req.body && req.body.name) || '');
  if (!name || /[\/\\]/.test(name) || name.indexOf('..') >= 0 || name.startsWith('.')) return res.status(400).json({ error: '文件名不合法' });
  const src = path.join(TRASH_DIR, name), dst = path.join(UPLOAD_DIR, name);
  if (!fs.existsSync(src)) return res.status(404).json({ error: '回收站里没有这个文件' });
  if (fs.existsSync(dst)) return res.status(400).json({ error: '原位置已有同名文件，无法恢复' });
  try {
    fs.renameSync(src, dst);
    const t = Date.now() / 1000;
    try { fs.utimesSync(dst, t, t); } catch (e) {}
    markMessages([name], false);
    appendCleanLog([{ ts: Date.now(), action: 'restore', name, size: fs.statSync(dst).size, reason: '管理员手动恢复' }]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: '恢复失败：' + e.message }); }
});

// ---- 聊天记录备份 / 恢复 / 下载（仅 admin） ----
app.get('/admin/msg-backup', requireAdmin, (req, res) => {
  res.json({ ok: true, config: { ...msgBackupConfig }, currentCount: messages.length, backups: listMsgBackups() });
});
app.put('/admin/msg-backup/config', requireAdmin, (req, res) => {
  const b = req.body || {};
  if (b.enabled !== undefined) msgBackupConfig.enabled = !!b.enabled;
  if (b.keep !== undefined) {
    const n = Number(b.keep);
    if (Number.isFinite(n) && n >= 1 && n <= 200) msgBackupConfig.keep = Math.floor(n);
  }
  if (b.intervalHours !== undefined) {
    const h = Number(b.intervalHours);
    if (Number.isFinite(h) && h >= 1 && h <= 720) msgBackupConfig.intervalHours = Math.floor(h);
  }
  saveMsgBackupConfig();
  // 改了保留份数后立即按新值裁剪一次
  const list = fs.readdirSync(MSG_BACKUP_DIR).filter((f) => /^messages-.*\.json$/.test(f)).sort();
  if (list.length > msgBackupConfig.keep) {
    for (const f of list.slice(0, list.length - msgBackupConfig.keep)) {
      try { fs.unlinkSync(path.join(MSG_BACKUP_DIR, f)); } catch (e) {}
    }
  }
  res.json({ ok: true, config: { ...msgBackupConfig } });
});
// 下载：manifest 里的备份文件名白名单校验，不接受路径穿越
app.get('/admin/msg-backup/download/:name', requireAdmin, (req, res) => {
  const name = String(req.params.name || '');
  if (!/^messages-.*\.json$/.test(name) || /[\/\\]/.test(name) || name.indexOf('..') >= 0) {
    return res.status(400).send('文件名不合法');
  }
  const file = path.join(MSG_BACKUP_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).send('备份不存在');
  res.download(file, name);
});
// 立即备份
app.post('/admin/msg-backup/now', requireAdmin, (req, res) => {
  const reason = String((req.body && req.body.reason) || '管理员手动备份').slice(0, 60);
  res.json(backupMessages(reason));
});
// 恢复：先把当前消息自动留一份（防止误恢复），再用备份整体替换 messages
app.post('/admin/msg-backup/restore', requireAdmin, (req, res) => {
  const name = String((req.body && req.body.name) || '');
  if (!/^messages-.*\.json$/.test(name) || /[\/\\]/.test(name) || name.indexOf('..') >= 0) {
    return res.status(400).json({ error: '文件名不合法' });
  }
  const file = path.join(MSG_BACKUP_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: '备份不存在' });
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { return res.status(400).json({ error: '备份文件损坏，无法解析' }); }
  const arr = data && data.messages;
  if (!Array.isArray(arr)) return res.status(400).json({ error: '备份里没有消息数组' });
  // 恢复前留底：当前数据存一份，命名带"恢复前"标记
  backupMessages('恢复前自动留底');
  messages = arr.slice();
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  fs.writeFileSync(MSG_FILE, JSON.stringify(messages));
  console.log('[聊天备份] 已从 ' + name + ' 恢复 ' + messages.length + ' 条消息');
  res.json({ ok: true, count: messages.length, from: name });
});
// 清理聊天记录（仅 admin）：按范围清空服务端消息，影响所有成员。
// 安全策略：清理前强制留底一份完整快照；留底失败则拒绝清理（绝不允许无备份的不可逆删除）。
// 清理后广播 messages_cleared，所有在线客户端即时清空本地视图与水位线。
app.post('/admin/messages/clear', requireAdmin, (req, res) => {
  const scope = String((req.body && req.body.scope) || 'all');
  if (['all', 'public', 'private', 'group'].indexOf(scope) < 0) {
    return res.status(400).json({ error: '清理范围不合法（all/public/private/group）' });
  }
  const before = messages.length;
  if (before === 0) return res.json({ ok: true, scope: scope, before: 0, removed: 0, remain: 0, backup: null });

  // 强制留底：reason 标记"清理前"，便于事后在备份列表里找到并恢复
  const bk = backupMessages('清理前自动留底');
  if (!bk.ok) return res.status(500).json({ error: '清理前留底失败，已取消清理：' + bk.error });

  if (scope === 'all') messages = [];
  else messages = messages.filter((m) => !m || m.type !== scope);
  const removed = before - messages.length;
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  fs.writeFileSync(MSG_FILE, JSON.stringify(messages));
  console.log('[聊天清理] 管理员清理 ' + scope + '：' + before + ' → ' + messages.length + ' 条（留底 ' + bk.name + '）');
  broadcast({ type: 'messages_cleared', scope: scope, at: Date.now() });
  res.json({ ok: true, scope: scope, before: before, removed: removed, remain: messages.length, backup: bk.name });
});

// 删除单份备份
app.delete('/admin/msg-backup/:name', requireAdmin, (req, res) => {
  const name = String(req.params.name || '');
  if (!/^messages-.*\.json$/.test(name) || /[\/\\]/.test(name) || name.indexOf('..') >= 0) {
    return res.status(400).json({ error: '文件名不合法' });
  }
  const file = path.join(MSG_BACKUP_DIR, name);
  if (!fs.existsSync(file)) return res.status(404).json({ error: '备份不存在' });
  try { fs.unlinkSync(file); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: '删除失败：' + e.message }); }
});

app.get('/admin/users', requireAdmin, (req, res) => {
  res.json(users.map((u) => ({ username: u.username, displayName: u.displayName, role: u.role, active: u.active, department: u.department || '', gender: u.gender || '' })));
});
app.post('/admin/users', requireAdmin, (req, res) => {
  const body = req.body || {};
  const un = (body.username || '').trim();
  if (!un) return res.status(400).json({ error: '账号必填' });
  if (users.some((x) => x.username === un)) return res.status(400).json({ error: '账号已存在' });
  const initPwd = body.password && String(body.password).trim() ? String(body.password).trim() : '123456';
  const deptId = body.department && org.departments.some((d) => d.id === body.department) ? body.department : '';
  users.push({
    username: un,
    password: sha256(initPwd),
    displayName: body.displayName || un,
    role: body.role === 'admin' ? 'admin' : 'user',
    gender: body.gender === 'female' ? 'female' : body.gender === 'male' ? 'male' : '',
    active: true,
    department: deptId,
  });
  saveUsers();
  res.json({ ok: true });
});
app.delete('/admin/users/:username', requireAdmin, (req, res) => {
  const un = req.params.username;
  if (un === 'admin') return res.status(400).json({ error: '不能删除默认管理员' });
  users = users.filter((x) => x.username !== un);
  saveUsers();
  // 删号即下线：作废该账号所有 token + 踢掉所有在线连接，防止凭旧凭据继续使用
  revokeUserTokens(un);
  kickUser(un, '账号已被管理员删除，请重新登录');
  res.json({ ok: true });
});
app.put('/admin/users/:username', requireAdmin, (req, res) => {
  const u = users.find((x) => x.username === req.params.username);
  if (!u) return res.status(404).json({ error: '账号不存在' });
  const body = req.body || {};
  if (body.password) u.password = sha256(body.password);
  if (body.displayName != null) u.displayName = body.displayName;
  const wasActive = u.active;
  if (body.active != null) u.active = !!body.active;
  if (body.gender !== undefined) u.gender = body.gender === 'female' ? 'female' : body.gender === 'male' ? 'male' : '';
  if (body.department !== undefined) {
    const dep = body.department === '' ? '' : org.departments.find((d) => d.id === body.department);
    u.department = dep ? dep.id : '';
  }
  saveUsers();
  // 从启用变为停用：立即作废 token + 踢下线（与删号一致）
  if (wasActive && !u.active) {
    revokeUserTokens(u.username);
    kickUser(u.username, '账号已被管理员停用，请重新登录');
  }
  res.json({ ok: true });
});

// ---- 公司 Logo（后台上传，界面实时显示新图） ----
// 存成固定文件名，前端用 /brand-logo?t=时间戳 破缓存；不存 DB，直接落盘 data 目录
const LOGO_MIME_FILE = path.join(DATA_DIR, 'brand-logo.mime');
function brandLogoPath() {
  try {
    const mime = fs.readFileSync(LOGO_MIME_FILE, 'utf8').trim();
    const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/svg+xml' ? 'svg' : mime.replace(/^image\//, '').replace('+xml', '') || 'png';
    const p = path.join(DATA_DIR, 'brand-logo.' + ext);
    return fs.existsSync(p) ? { path: p, mime } : null;
  } catch (e) { return null; }
}
const logoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });
app.get('/brand-logo', (req, res) => {
  const logo = brandLogoPath();
  if (!logo) return res.status(404).end();
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  res.setHeader('Content-Type', logo.mime);
  res.sendFile(logo.path);
});
app.post('/admin/logo', requireAdmin, (req, res) => {
  logoUpload.single('logo')(req, res, (err) => {
    if (err) return res.status(400).json({ error: '上传失败（图片限 5MB）' });
    if (!req.file) return res.status(400).json({ error: '未收到图片' });
    let mime = String(req.file.mimetype || '').toLowerCase();
    if (!/^image\/(png|jpeg|jpg|gif|webp|bmp|svg\+xml)$/.test(mime)) return res.status(400).json({ error: '请上传图片格式' });
    if (mime === 'image/jpg') mime = 'image/jpeg';
    const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/svg+xml' ? 'svg' : mime.replace(/^image\//, '').replace('+xml', '');
    try {
      // 先删旧后缀文件（仅本程序自己生成的 brand-logo.*，不碰用户任何文件）
      ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].forEach((x) => {
        const p = path.join(DATA_DIR, 'brand-logo.' + x);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      });
      fs.writeFileSync(path.join(DATA_DIR, 'brand-logo.' + ext), req.file.buffer);
      fs.writeFileSync(LOGO_MIME_FILE, mime);
      res.json({ ok: true, url: '/brand-logo?t=' + Date.now() });
    } catch (e) { res.status(500).json({ error: '保存失败' }); }
  });
});
app.delete('/admin/logo', requireAdmin, (req, res) => {
  try {
    ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'].forEach((x) => {
      const p = path.join(DATA_DIR, 'brand-logo.' + x);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    });
    if (fs.existsSync(LOGO_MIME_FILE)) fs.unlinkSync(LOGO_MIME_FILE);
  } catch (e) {}
  res.json({ ok: true });
});

// ---- 组织架构 API（仅 admin 写，登录用户可读） ----
app.get('/api/org', (req, res) => {
  if (!authToken(req)) return res.status(401).json({ error: '未登录' });
  const online = onlineUsernames();
  const inOrg = (u) => u.active !== false && u.role !== 'admin' && u.username !== 'admin'; // 通讯录不显示管理员账号
  const departments = org.departments.map((d) => ({
    id: d.id, name: d.name,
    members: users.filter((u) => inOrg(u) && u.department === d.id).map((u) => ({ username: u.username, name: u.displayName, online: online.has(u.username), gender: u.gender || '' })),
  }));
  const ungrouped = users.filter((u) => inOrg(u) && !u.department).map((u) => ({ username: u.username, name: u.displayName, online: online.has(u.username), gender: u.gender || '' }));
  if (ungrouped.length) departments.push({ id: '', name: '未分组', members: ungrouped });
  const hasLogo = !!brandLogoPath();
  res.json({ company: org.company, departments, logoUrl: hasLogo ? ('/brand-logo?t=' + Date.now()) : '' });
});
// 与我发生过私聊的同事（登录后自动恢复私聊会话，离线消息上线可见）
app.get('/api/peers', (req, res) => {
  const me = authToken(req);
  if (!me) return res.status(401).json({ error: '未登录' });
  const map = new Map();
  messages.forEach((m) => {
    if (m.type !== 'private') return;
    const other = m.fromUser === me.username ? m.toUser : (m.toUser === me.username ? m.fromUser : null);
    if (!other || other === me.username) return;
    const known = users.find((u) => u.username === other);
    const name = (m.fromUser === other ? m.from : '') || (known && known.displayName) || other;
    const prev = map.get(other);
    if (!prev || (m.ts || 0) > (prev.ts || 0)) map.set(other, { username: other, name, ts: m.ts || 0 });
  });
  res.json([...map.values()].sort((a, b) => b.ts - a.ts));
});
app.put('/admin/company', requireAdmin, (req, res) => {
  const v = (req.body && req.body.company || '').trim();
  if (!v) return res.status(400).json({ error: '公司名不能为空' });
  org.company = v; saveOrg(); broadcast({ type: 'org_changed' }); res.json({ ok: true });
});
app.post('/admin/departments', requireAdmin, (req, res) => {
  const v = (req.body && req.body.name || '').trim();
  if (!v) return res.status(400).json({ error: '部门名不能为空' });
  if (org.departments.some((d) => d.name === v)) return res.status(400).json({ error: '部门已存在' });
  const id = 'd' + Date.now().toString(36);
  org.departments.push({ id, name: v }); saveOrg(); broadcast({ type: 'org_changed' }); res.json({ ok: true, id });
});
// 调整部门顺序：接收完整 id 顺序数组，按此重排（漏掉的部门保持原序追加，绝不丢失）
app.post('/admin/departments/reorder', requireAdmin, (req, res) => {
  const ids = (req.body && req.body.ids) || [];
  if (!Array.isArray(ids)) return res.status(400).json({ error: '参数错误' });
  const byId = {};
  org.departments.forEach((d) => { byId[d.id] = d; });
  const next = [];
  ids.forEach((id) => { if (byId[id] && next.indexOf(byId[id]) < 0) { next.push(byId[id]); delete byId[id]; } });
  org.departments.forEach((d) => { if (byId[d.id]) { next.push(d); delete byId[d.id]; } });
  org.departments = next;
  saveOrg(); broadcast({ type: 'org_changed' }); res.json({ ok: true });
});
app.put('/admin/departments/:id', requireAdmin, (req, res) => {
  const d = org.departments.find((x) => x.id === req.params.id);
  if (!d) return res.status(404).json({ error: '部门不存在' });
  const v = (req.body && req.body.name || '').trim();
  if (!v) return res.status(400).json({ error: '部门名不能为空' });
  d.name = v; saveOrg(); broadcast({ type: 'org_changed' }); res.json({ ok: true });
});
app.delete('/admin/departments/:id', requireAdmin, (req, res) => {
  const id = req.params.id;
  org.departments = org.departments.filter((x) => x.id !== id);
  users.forEach((u) => { if (u.department === id) u.department = ''; });
  saveUsers(); saveOrg(); broadcast({ type: 'org_changed' }); res.json({ ok: true });
});

// ---- 群聊 API ----
app.get('/api/groups', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  const my = groups.filter((g) => isGroupMember(g, u.username)).map((g) => ({ id: g.id, name: g.name, announcement: g.announcement || '', owner: g.owner, members: g.members, createdAt: g.createdAt }));
  res.json(my);
});
app.post('/api/groups', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  const body = req.body || {};
  const name = (body.name || '').trim();
  if (!name) return res.status(400).json({ error: '群名不能为空' });
  let members = Array.isArray(body.members) ? body.members.map(String).filter(Boolean) : [];
  members = [...new Set([u.username, ...members])].slice(0, 200);
  const id = 'g' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const g = { id, name, announcement: '', owner: u.username, members, createdAt: Date.now() };
  groups.push(g); saveGroups();
  // 只通知群成员：被拉进群的人客户端即时出现群聊入口；无关的人收不到（离线的人下次登录靠 /api/groups 拉到）
  const createdEvt = { type: 'group_created', group: { id: g.id, name: g.name, announcement: '', owner: g.owner, members: g.members, createdAt: g.createdAt } };
  g.members.forEach((m) => findWsByUser(m).forEach((cws) => send(cws, createdEvt)));
  res.json({ ok: true, group: { id: g.id, name: g.name, announcement: '', owner: g.owner, members: g.members, createdAt: g.createdAt } });
});
app.post('/api/groups/:id/members', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  const g = groups.find((x) => x.id === req.params.id); if (!g) return res.status(404).json({ error: '群不存在' });
  if (!isGroupMember(g, u.username) && u.role !== 'admin') return res.status(403).json({ error: '无权限' });
  const add = (req.body && req.body.username) || ''; if (!add) return res.status(400).json({ error: '用户名必填' });
  if (!g.members.includes(add)) g.members.push(add);
  saveGroups();
  broadcast({ type: 'group_members_changed', groupId: g.id, members: g.members });
  res.json({ ok: true, members: g.members });
});
app.delete('/api/groups/:id/members/:username', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  const g = groups.find((x) => x.id === req.params.id); if (!g) return res.status(404).json({ error: '群不存在' });
  if (g.owner !== u.username && u.role !== 'admin') return res.status(403).json({ error: '仅群主或管理员可移除成员' });
  const target = req.params.username;
  if (target === g.owner) return res.status(400).json({ error: '不能移除群主' });
  g.members = g.members.filter((m) => m !== target);
  saveGroups();
  broadcast({ type: 'group_members_changed', groupId: g.id, members: g.members });
  res.json({ ok: true, members: g.members });
});
// 修改群资料：群聊名称 / 群公告（群主或管理员）
app.patch('/api/groups/:id', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  const g = groups.find((x) => x.id === req.params.id); if (!g) return res.status(404).json({ error: '群不存在' });
  if (!isGroupMember(g, u.username)) return res.status(403).json({ error: '无权限' });
  const b = req.body || {};
  if ((b.name !== undefined || b.announcement !== undefined) && g.owner !== u.username && u.role !== 'admin') return res.status(403).json({ error: '仅群主或管理员可修改群资料' });
  if (b.name !== undefined) {
    const name = String(b.name || '').trim();
    if (!name) return res.status(400).json({ error: '群聊名称不能为空' });
    g.name = name.slice(0, 60);
  }
  if (b.announcement !== undefined) g.announcement = String(b.announcement || '').trim().slice(0, 2000);
  saveGroups();
  broadcast({ type: 'group_members_changed', groupId: g.id, members: g.members, name: g.name, announcement: g.announcement || '' });
  res.json({ ok: true, group: { id: g.id, name: g.name, announcement: g.announcement || '', owner: g.owner, members: g.members } });
});
// 退出群聊（群主退出则自动转让给第一位成员）
app.post('/api/groups/:id/quit', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  const g = groups.find((x) => x.id === req.params.id); if (!g) return res.status(404).json({ error: '群不存在' });
  if (!isGroupMember(g, u.username)) return res.json({ ok: true });
  g.members = g.members.filter((m) => m !== u.username);
  if (g.owner === u.username) g.owner = g.members[0] || '';
  if (!g.members.length) groups = groups.filter((x) => x.id !== g.id);
  saveGroups();
  broadcast({ type: 'group_members_changed', groupId: g.id, members: g.members, name: g.name, announcement: g.announcement || '', owner: g.owner });
  res.json({ ok: true });
});
// 解散群聊（仅群主/管理员）：群资料与群内聊天记录一并移除，先把快照写入 data/dissolved-groups 以便恢复
app.delete('/api/groups/:id', (req, res) => {
  const u = authToken(req); if (!u) return res.status(401).json({ error: '未登录' });
  const id = req.params.id;
  const g = groups.find((x) => x.id === id); if (!g) return res.status(404).json({ error: '群不存在' });
  if (g.owner !== u.username && u.role !== 'admin') return res.status(403).json({ error: '仅群主可以解散群聊' });
  const removedMsgs = messages.filter((m) => m.type === 'group' && m.groupId === id);
  // 留一份可恢复快照（不删任何历史文件内容，只额外写备份）
  try {
    const dir = path.join(DATA_DIR, 'dissolved-groups');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + '_' + Date.now() + '.json'),
      JSON.stringify({ group: g, dissolvedBy: u.username, dissolvedAt: Date.now(), messages: removedMsgs }, null, 2));
  } catch (e) { /* 备份失败不阻断解散，但记录到日志方便事后追查 */ console.error('群解散备份失败', e && e.message); }
  groups = groups.filter((x) => x.id !== id);
  messages = messages.filter((m) => !(m.type === 'group' && m.groupId === id));
  for (const [k, t] of transfers) { if (t.groupId === id) { transfers.delete(k); pullWaiters.delete(k); streaming.delete(k); } }
  saveTransfers();
  saveGroups(); saveMessages();
  // 只通知原群成员，避免无关用户收到解散提示
  const dissolvedEvt = { type: 'group_dissolved', groupId: id, name: g.name };
  g.members.forEach((m) => findWsByUser(m).forEach((cws) => send(cws, dissolvedEvt)));
  res.json({ ok: true });
});

// ---- 在线用户 ----
const clients = new Map(); // ws -> { username, name, color, role }
function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}
function broadcast(obj, except) {
  clients.forEach((u, ws) => {
    if (ws !== except) send(ws, obj);
  });
}
function onlineList() {
  return [...clients.values()].map((u) => ({ username: u.username, name: u.name, color: u.color }));
}
function broadcastOnline() {
  broadcast({ type: 'online', users: onlineList() });
}
function findWsByUser(username) {
  const arr = [];
  clients.forEach((u, ws) => {
    if (u.username === username) arr.push(ws);
  });
  return arr;
}
// 作废某账号的所有 token（HTTP 请求随即 401）
function revokeUserTokens(username) {
  for (const [t, info] of tokens) if (info.username === username) tokens.delete(t);
}
// 踢掉某账号所有在线连接，并通知前端原因
function kickUser(username, reason) {
  findWsByUser(username).forEach((ws) => {
    try { send(ws, { type: 'kicked', reason: reason || '账号已被管理员停用' }); } catch (e) {}
    try { ws.close(); } catch (e) {}
  });
}

// ---- WebSocket ----
// 二进制帧中继（仅在直连失败时启用）：发送端 → 服务端 → 接收端，字节只在内存中过一下。
function handleBinaryFrame(ws, raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  const f = parseP2PFrame(buf);
  if (!f) return;
  const waiters = pullWaiters.get(f.id);
  if (!waiters || !waiters.size) return;
  // 不在服务端做丢帧式限速：WebSocket 自身有流控，发送方已做 4MB 背压。
  // 这里若按 bufferedAmount 丢弃帧会直接造成接收方数据缺失，反而更糟。
  waiters.forEach((w) => { if (w && w.readyState === 1) w.send(buf, { binary: true }); });
}

wss.on('connection', (ws) => {
  ws.on('message', (raw, isBinary) => {
    // 二进制帧：P2P 直传的中继数据（发送端 → 服务端 → 接收端），服务端只转发不落盘
    if (isBinary) {
      try { handleBinaryFrame(ws, raw); } catch (e) {}
      return;
    }
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (e) {
      return;
    }

    if (msg.type === 'auth') {
      const u = tokens.get(msg.token);
      if (!u) {
        send(ws, { type: 'auth_fail' });
        ws.close();
        return;
      }
      // 单点登录：同账号只留一个在线连接，新连接认证成功就踢掉旧连接
      findWsByUser(u.username).forEach((old) => {
        if (old === ws) return;
        try { send(old, { type: 'kicked', reason: '账号已在其他设备登录' }); } catch (e) {}
        try { old.close(); } catch (e) {}
      });
      clients.set(ws, { ...u });
      send(ws, { type: 'welcome', username: u.username, name: u.name, color: u.color, role: u.role });
      broadcastOnline();
      return;
    }

    const me = clients.get(ws);
    if (!me) return; // 未认证

    // ---- P2P 直传：登记传输清单（只存元信息，不存文件字节）----
    if (msg.type === 'p2p_register') {
      // 公共频道全员禁言时，非白名单用户连文件也不能登记传输
      if (msg.chatType === 'public' && !canPostPublic(me)) {
        send(ws, { type: 'public_post_denied', reason: '公共频道已开启全员禁言，仅指定人员可发言' });
        return;
      }
      const id = String(msg.id || '').slice(0, 64);
      if (!id) return;
      // 上限从 5000 提到 60000：支持几万文件的超大文件夹（实测 48891 文件）。
      // 直连模式下接收方靠这份清单逐文件下载，截断会导致只收到前 5000 个。
      const entries = Array.isArray(msg.entries) ? msg.entries.slice(0, 60000).map((e) => ({
        path: String(e && e.path || '').slice(0, 400),
        name: String(e && e.name || '').slice(0, 240),
        size: Math.max(0, Number(e && e.size) || 0),
      })) : [];
      const host = (msg.host && typeof msg.host === 'object') ? {
        port: Math.max(0, Number(msg.host.port) || 0),
        ips: (Array.isArray(msg.host.ips) ? msg.host.ips : []).map((s) => String(s).slice(0, 60)).filter(Boolean).slice(0, 8),
        token: String(msg.host.token || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64),
      } : null;
      transfers.set(id, {
        id,
        from: me.username,
        fromName: me.name,
        chatType: ['private', 'group', 'public'].indexOf(msg.chatType) >= 0 ? msg.chatType : 'private',
        to: String(msg.to || '').slice(0, 40),
        groupId: String(msg.groupId || '').slice(0, 64),
        name: String(msg.name || '').slice(0, 240),
        size: Math.max(0, Number(msg.size) || 0),
        isFolder: !!msg.isFolder,
        folderName: String(msg.folderName || '').slice(0, 240),
        fileCount: Math.max(0, Number(msg.fileCount) || 0),
        entries,
        host,
        ts: Date.now(),
      });
      saveTransfers();
      return;
    }

    // ---- P2P 直传：接收方查询传输清单（拿发送方的内网地址）----
    if (msg.type === 'p2p_query') {
      const id = String(msg.id || '').slice(0, 64);
      const t = transfers.get(id);
      if (!t || !canAccessTransfer(t, me.username)) { send(ws, { type: 'p2p_info', id, ok: false, error: '传输已过期或无权查看' }); return; }
      send(ws, {
        type: 'p2p_info', id, ok: true,
        name: t.name, size: t.size, isFolder: t.isFolder, folderName: t.folderName,
        fileCount: t.fileCount, entries: t.entries, host: t.host, from: t.from, fromName: t.fromName,
      });
      return;
    }

    // ---- P2P 直传：接收方申请中转（直连失败后的兜底）----
    if (msg.type === 'p2p_pull') {
      const id = String(msg.id || '').slice(0, 64);
      const t = transfers.get(id);
      if (!t || !canAccessTransfer(t, me.username)) { send(ws, { type: 'p2p_error', id, error: '传输已过期或无权拉取' }); return; }
      const senderWss = findWsByUser(t.from);
      if (!senderWss.length) { send(ws, { type: 'p2p_error', id, error: '对方已离线，无法传输' }); return; }
      if (!pullWaiters.has(id)) pullWaiters.set(id, new Set());
      pullWaiters.get(id).add(ws);
      if (!streaming.has(id)) {
        streaming.add(id);
        // 断点续传：把接收方已收到的字节数透传给发送方，让其从断点推，已收部分不重传
        // 断点续传数组上限同步放宽到 60000，避免超大文件夹续传时后面的文件被丢掉
        const resume = Array.isArray(msg.resume) ? msg.resume.slice(0, 60000).map((n) => Math.max(0, Number(n) || 0)) : [];
        senderWss.forEach((sws) => send(sws, { type: 'p2p_push', id, requester: me.username, resume }));
      }
      return;
    }

    // ---- P2P 直传：发送方推流结束 ----
    if (msg.type === 'p2p_done') {
      const id = String(msg.id || '').slice(0, 64);
      streaming.delete(id);
      const waiters = pullWaiters.get(id);
      if (waiters) waiters.forEach((w) => { if (w && w.readyState === 1) send(w, { type: 'p2p_complete', id }); });
      pullWaiters.delete(id);
      return;
    }

    // ---- P2P 直传：发送方报告无法推送（如文件已不在本机）----
    if (msg.type === 'p2p_error') {
      const id = String(msg.id || '').slice(0, 64);
      const t = transfers.get(id);
      if (!t || t.from !== me.username) return;
      const waiters = pullWaiters.get(id);
      if (waiters) waiters.forEach((w) => { if (w && w.readyState === 1) send(w, { type: 'p2p_error', id, error: String(msg.error || '对方无法提供文件').slice(0, 120) }); });
      pullWaiters.delete(id);
      streaming.delete(id);
      return;
    }

    // ---- P2P 直传：接收方回报结果（发送方可显示"对方已收到"）----
    if (msg.type === 'p2p_ack') {
      const id = String(msg.id || '').slice(0, 64);
      const t = transfers.get(id);
      if (!t) return;
      const target = t.from === me.username ? me.username : t.from;
      findWsByUser(target).forEach((cws) => { if (cws !== ws) send(cws, { type: 'p2p_ack', id, ok: !!msg.ok, by: me.username }); });
      return;
    }

    // 文件传输进度：只转发给会话内其他成员，不落盘（临时事件）
    if (msg.type === 'file_progress') {
      const chatType = (msg.chatType === 'private' || msg.chatType === 'group') ? msg.chatType : 'public';
      const evt = {
        type: 'file_progress',
        fileId: String(msg.fileId || '').slice(0, 60),
        name: String(msg.name || '').slice(0, 200),
        size: Math.max(0, Number(msg.size) || 0),
        percent: Math.max(0, Math.min(100, Number(msg.percent) || 0)),
        phase: ['start', 'progress', 'done', 'error'].indexOf(msg.phase) >= 0 ? msg.phase : 'progress',
        chatType,
        to: String(msg.to || '').slice(0, 40),
        groupId: String(msg.groupId || '').slice(0, 60),
        fromUser: me.username, from: me.name, fromColor: me.color, ts: Date.now(),
      };
      if (!evt.fileId) return;
      if (chatType === 'public') broadcast(evt, ws);
      else if (chatType === 'private') findWsByUser(evt.to).forEach((cws) => { if (cws !== ws) send(cws, evt); });
      else {
        const g = groups.find((x) => x.id === evt.groupId);
        if (g && isGroupMember(g, me.username)) {
          g.members.forEach((m) => { if (m !== me.username) findWsByUser(m).forEach((cws) => send(cws, evt)); });
        }
      }
      return;
    }

    if (msg.type === 'public' || msg.type === 'private' || msg.type === 'group') {
      // 公共频道全员禁言：非白名单用户禁止发送（服务端强校验，不依赖前端）
      if (msg.type === 'public' && !canPostPublic(me)) {
        send(ws, { type: 'public_post_denied', reason: '公共频道已开启全员禁言，仅指定人员可发言' });
        return;
      }
      const isGroup = msg.type === 'group';
      const g = isGroup ? groups.find((x) => x.id === msg.groupId) : null;
      if (isGroup && (!g || !isGroupMember(g, me.username))) return; // 非群成员不能发
      const record = {
        id: Date.now() + '_' + Math.random().toString(36).slice(2, 7),
        type: msg.type,
        fromUser: me.username,
        from: me.name,
        fromColor: me.color,
        groupId: isGroup ? msg.groupId : undefined,
        groupName: isGroup ? g.name : undefined,
        toUser: msg.type === 'private' ? (msg.to || '').slice(0, 40) : undefined,
        to: msg.type === 'private' ? (msg.to || '').slice(0, 40) : undefined,
        text: (msg.text || '').slice(0, 2000),
        groupNick: msg.type === 'group' ? String(msg.groupNick || '').slice(0, 40) : undefined,
        file: msg.file || null,
        fileId: msg.fileId ? String(msg.fileId).slice(0, 60) : undefined,
        recalled: false,
        readBy: [],
        downloadedBy: [],   // 文件下载回执：哪些人已把该文件下载完成
        ts: Date.now(),
      };
      if (!record.text && !record.file) return;
      // 防重复发送：对方误点两次发送（回车+按钮 / 双击）会产生两条同名同大小文件。
      // 同一人给同一会话、60 秒内、同名同大小的文件视为重复，只保留第一条。
      if (record.file && record.file.name) {
        const recent = messages.slice(-20).reverse().find((x) =>
          x.fromUser === record.fromUser && x.type === record.type &&
          (x.toUser || '') === (record.toUser || '') && (x.groupId || '') === (record.groupId || '') &&
          x.file && x.file.name === record.file.name && x.file.size === record.file.size &&
          (record.ts - x.ts) < 60000
        );
        if (recent) return;
      }
      messages.push(record);
      if (messages.length > 8000) messages = messages.slice(-8000);
      saveMessages();
      if (msg.type === 'public') {
        broadcast(record);
      } else if (msg.type === 'private') {
        send(ws, record);
        findWsByUser(record.toUser).forEach((cws) => send(cws, record));
      } else {
        send(ws, record);
        g.members.forEach((m) => { if (m !== me.username) findWsByUser(m).forEach((cws) => send(cws, record)); });
      }
      return;
    }

    if (msg.type === 'recall') {
      const m = messages.find((x) => x.id === msg.id);
      // 诊断日志：无论成功失败都记一条，定位「莫名被撤回」是谁发的
      try {
        let ip = '';
        try { ip = String(ws._socket && ws._socket.remoteAddress || ''); } catch (e) {}
        appendRecallLog({
          account: me.username, name: me.name, ip,
          targetId: String(msg.id || ''),
          found: !!m,
          targetFrom: m ? m.fromUser : '',
          targetFile: m && m.file ? m.file.name : '',
          denied: m ? (m.fromUser !== me.username ? '非本人消息' : (m.recalled ? '已撤回' : (Date.now() - m.ts > RECALL_WINDOW ? '超时' : ''))) : '无此消息',
        });
      } catch (e) {}
      if (!m || m.fromUser !== me.username || m.recalled) return;
      if (Date.now() - m.ts > RECALL_WINDOW) {
        send(ws, { type: 'recall_denied', id: m.id, reason: '超过撤回时限（5分钟）' });
        return;
      }
      m.recalled = true;
      const evt = { type: 'recalled', id: m.id };
      if (m.type === 'public') broadcast(evt);
      else if (m.type === 'private') {
        send(ws, evt);
        findWsByUser(m.toUser).forEach((cws) => send(cws, evt));
      } else if (m.type === 'group') {
        send(ws, evt);
        const g = groups.find((x) => x.id === m.groupId);
        if (g) g.members.forEach((mb) => { if (mb !== me.username) findWsByUser(mb).forEach((cws) => send(cws, evt)); });
      }
      saveMessages();
      return;
    }

    if (msg.type === 'read') {
      const ids = Array.isArray(msg.ids) ? msg.ids : [];
      const senders = new Set();
      ids.forEach((id) => {
        const m = messages.find((x) => x.id === id && x.type === 'private');
        if (m && m.fromUser !== me.username && !m.readBy.includes(me.username)) {
          m.readBy.push(me.username);
          senders.add(m.fromUser);
        }
      });
      if (senders.size) {
        const evt = { type: 'readReceipt', ids, by: me.username };
        senders.forEach((su) => findWsByUser(su).forEach((cws) => send(cws, evt)));
        saveMessages();
      }
      return;
    }

    // ---- 文件下载回执：接收方下载完成后上报，发送方消息下方显示「已下载」----
    if (msg.type === 'file_downloaded') {
      const ids = Array.isArray(msg.ids) ? msg.ids : [];
      const senders = new Set();
      ids.forEach((id) => {
        const m = messages.find((x) => x.id === id && x.file);
        if (m && m.fromUser !== me.username) {
          if (!Array.isArray(m.downloadedBy)) m.downloadedBy = [];
          if (m.downloadedBy.indexOf(me.username) < 0) {
            m.downloadedBy.push(me.username);
            senders.add(m.fromUser);
          }
        }
      });
      if (senders.size) {
        const evt = { type: 'fileDownloaded', ids, by: me.username };
        senders.forEach((su) => findWsByUser(su).forEach((cws) => send(cws, evt)));
        saveMessages();
      }
      return;
    }
  });

  ws.on('close', () => {
    clients.delete(ws);
    broadcastOnline();
  });
});

// ---- 每天自动清理一次过期文件（启动 5 秒后先跑一次） ----
setTimeout(() => { try { runCleanup(false); } catch (e) { console.error('[文件清理] 启动检查失败：', e.message); } }, 5000);
setInterval(() => { try { runCleanup(false); } catch (e) { console.error('[文件清理] 失败：', e.message); } }, 24 * 60 * 60 * 1000);

// ---- 聊天记录自动备份：按配置的间隔定期检查（启动 8 秒后先跑一次） ----
function autoBackupTick() {
  if (!msgBackupConfig.enabled) return;
  const intervalMs = msgBackupConfig.intervalHours * 3600 * 1000;
  if (Date.now() - (msgBackupConfig.lastBackupAt || 0) < intervalMs) return;
  // 空消息不备份（避免换机全新服务区生成一堆空备份）
  if (!messages.length) return;
  backupMessages('自动备份');
}
setTimeout(() => { try { autoBackupTick(); } catch (e) { console.error('[聊天备份] 启动检查失败：', e.message); } }, 8000);
setInterval(() => { try { autoBackupTick(); } catch (e) { console.error('[聊天备份] 失败：', e.message); } }, 60 * 60 * 1000);

// ---- 启动（绑 0.0.0.0，局域网可访问）----
const os = require('os');
server.listen(PORT, '0.0.0.0', () => {
  const ips = [];
  Object.values(os.networkInterfaces()).forEach((arr) => (arr || []).forEach((n) => {
    if (n.family === 'IPv4' && !n.internal && !n.address.startsWith('169.254')) ips.push(n.address);
  }));
  console.log('');
  console.log('==================================================');
  console.log('  畅联 · 公司服务端  v' + APP_VERSION + '  已启动');
  console.log('==================================================');
  console.log('  本机预览   : http://localhost:' + PORT);
  ips.forEach((ip) => console.log('  同事填这个 : http://' + ip + ':' + PORT));
  console.log('  健康检查   : http://localhost:' + PORT + '/api/health');
  console.log('--------------------------------------------------');
  console.log('  * 请保持本窗口开启，关掉窗口 = 全员离线');
  console.log('  * 默认管理员 admin / admin123，请尽快修改密码');
  console.log('  * 同事连不上时，用管理员身份运行「放行防火墙4000端口.bat」');
  console.log('  * 文件保留 ' + storageConfig.fileRetentionDays + ' 天 → 超期进回收站再留 ' + storageConfig.trashDays + ' 天（管理后台可调整）');
  console.log('==================================================');
  console.log('');
});
