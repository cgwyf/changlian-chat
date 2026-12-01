/* 畅联 - 桌面客户端前端 */
(function () {
  'use strict';

  // ---------- 基础 ----------
  function normalizeBase(v) {
    let s = String(v == null ? '' : v).trim().replace(/\/+$/, '');
    if (!s) return '';
    if (!/^https?:\/\//i.test(s)) s = 'http://' + s; // 忘写 http:// 时自动补上
    // 未带端口时默认补服务端口 4000（员工只需记 IP，例如 192.168.1.100）
    if (!/:\d+/.test(s.replace(/^https?:\/\//, ''))) s = s.replace(/^(https?:\/\/)([^/]+)(.*)$/, '$1$2:4000$3');
    return s;
  }
  // BASE：从服务端实时加载时（Electron loadURL / 网页版同源）直接用页面 origin；
  // 仅在本地 file:// 开发态才回退到 localStorage 里手填的地址。
  let BASE;
  if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
    BASE = window.location.origin;
  } else {
    BASE = normalizeBase(localStorage.getItem('chat_server'));
  }
  let token = localStorage.getItem('chat_token') || '';
  let me = null;                 // { username, name, color, role }
  let ws = null;
  let lastOnline = [];
  const RECALL_MS = 5 * 60 * 1000;

  // 头像配色：男士统一蓝色、女士统一橙色（性别来自组织架构 /api/org；未知性别回退到稳定哈希色）
  const MALE_COLOR = '#2e86de';     // 男士蓝
  const FEMALE_COLOR = '#e8821c';   // 女士橙
  const AVATAR_COLORS = ['#2e86de', '#16a085', '#8e44ad', '#d35400', '#2980b9', '#27ae60', '#c0392b', '#7f8c8d', '#e67e22', '#1abc9c', '#5d6d7e', '#a04060'];
  // 公共频道头像色：青绿色系，刻意避开男士蓝(#2e86de)与女士橙(#e8821c)，防止和真人头像混淆
  const PUBLIC_AVATAR_BG = 'linear-gradient(135deg,#17c3b2,#0e8f86)';
  let nameGender = {};
  try { nameGender = JSON.parse(localStorage.getItem('chat_gender_map') || '{}') || {}; } catch (e) { nameGender = {}; }
  function nameColor(name) {
    const s = String(name || '?');
    const g = nameGender[s];
    if (g === 'male') return MALE_COLOR;
    if (g === 'female') return FEMALE_COLOR;
    // 未知性别：按姓名稳定哈希兜底，同一人仍保持同色
    let h = 0;
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return AVATAR_COLORS[h % AVATAR_COLORS.length];
  }
  // 从组织架构数据提取性别映射（姓名 + 账号两个键都存），缓存到本地
  function applyGender(data) {
    if (!data || !data.departments) return;
    const map = {};
    data.departments.forEach((d) => (d.members || []).forEach((m) => {
      if (!m.gender) return;
      if (m.name) map[m.name] = m.gender;
      if (m.username) map[m.username] = m.gender;
    }));
    const changed = JSON.stringify(map) !== JSON.stringify(nameGender);
    nameGender = map;
    try { localStorage.setItem('chat_gender_map', JSON.stringify(map)); } catch (e) {}
    return changed;
  }

  const sessions = {};           // key -> session
  let current = 'public';
  let orgCache = null;           // 最近一次拉到的组织架构（用于按账号查姓名）
  let windowVisible = true;      // 窗口是否可见（藏到托盘时为 false，此时消息一律计未读）
  let lastIncomingKey = '';      // 最近一条「他人消息」所在会话，点开窗口时自动跳过去看内容
  let pendingRead = [];
  let readTimer = null;
  let sessionOwner = '';         // 当前内存会话属于哪个账号：切换账号时清空，避免看到上一账号的私聊/群聊
  let publicCanPost = true;      // 当前账号能否在公共频道发言（服务端权限，禁言时非白名单为 false）
  let publicMuted = false;       // 公共频道是否处于全员禁言状态

  // 切换账号后彻底清空上一账号的内存状态（会话、未读、下载、P2P、多选等），防止串号
  function resetSessionState() {
    Object.keys(sessions).forEach((k) => delete sessions[k]);
    current = 'public';
    lastIncomingKey = '';
    pendingRead = [];
    if (readTimer) { clearTimeout(readTimer); readTimer = null; }
    orgCache = null;
    try { dlStates.clear(); dlKeyToMsg.clear(); inlineVideoWaiters.clear(); } catch (e) {}
    try { p2pSources.clear(); } catch (e) {}
    try { selectedFiles.clear(); fileMultiMode = false; } catch (e) {}
    sessionOwner = me && me.username ? me.username : '';
  }

  // ---------- DOM ----------
  const $ = (id) => document.getElementById(id);
  const setupEl = $('setup'), loginEl = $('login'), appEl = $('app');
  const serverInput = $('serverInput'), serverBtn = $('serverBtn');
  const serverLabel = $('serverLabel'), changeServer = $('changeServer');
  const userInput = $('userInput'), passInput = $('passInput'), loginBtn = $('loginBtn'), loginErr = $('loginErr');
  const meAvatar = $('meAvatar'), meName = $('meName');
  const sidebar = $('sidebar'), menuBtn = $('menuBtn'), aboutBtn = $('aboutBtn'), adminBtn = $('adminBtn'), changePwdBtn = $('changePwdBtn');
  const sessionList = $('sessionList'), onlineList = $('onlineList');
  const orgCompany = $('orgCompany'), orgList = $('orgList');
  const chatTitle = $('chatTitle'), chatSub = $('chatSub'), chatPresence = $('chatPresence');
  const messagesEl = $('messages');

  // ---------- 消息区滚动定位 ----------
  // 新消息到达后把视图钉到这条消息；图片/视频缩略图异步加载会撑高列表，
  // 所以渲染瞬间滚一次还不够，后面再补几次，直到布局稳定。
  let scrollPin = null, scrollPinTimers = [];
  function clearScrollPinTimers() { scrollPinTimers.forEach(clearTimeout); scrollPinTimers = []; }
  function stopScrollPin() { scrollPin = null; clearScrollPinTimers(); }
  function applyScrollPin() {
    if (!scrollPin) return;
    const el = scrollPin.id
      ? messagesEl.querySelector('[data-id="' + (window.CSS && CSS.escape ? CSS.escape(scrollPin.id) : scrollPin.id) + '"]')
      : null;
    if (!el) { messagesEl.scrollTop = messagesEl.scrollHeight; return; }
    const box = messagesEl.getBoundingClientRect(), r = el.getBoundingClientRect();
    if (r.bottom > box.bottom - 12) messagesEl.scrollTop += r.bottom - box.bottom + 12;
    else if (r.top < box.top + 12) messagesEl.scrollTop += r.top - box.top - 12;
  }
  function pinScrollTo(id) {
    clearScrollPinTimers();
    scrollPin = { id: id || '' };
    applyScrollPin();
    [0, 80, 250, 700, 1500, 2600].forEach((ms) => { scrollPinTimers.push(setTimeout(applyScrollPin, ms)); });
  }
  // 用户主动往上翻就放弃自动滚动，不抢他的位置
  messagesEl.addEventListener('wheel', (e) => { if (e.deltaY < 0) stopScrollPin(); }, { passive: true });
  messagesEl.addEventListener('touchmove', () => stopScrollPin(), { passive: true });
  messagesEl.addEventListener('keydown', (e) => {
    if (e.key === 'PageUp' || e.key === 'Home' || e.key === 'ArrowUp') stopScrollPin();
  });

  const msgInput = $('msgInput'), sendBtn = $('sendBtn');
  const fileBtn = $('fileBtn'), fileInput = $('fileInput');
  const dropZone = $('dropZone');
  const mentionPanel = $('mentionPanel');
  const lightbox = $('lightbox'), lightboxImg = $('lightboxImg');

  // ---------- 工具 ----------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function fmtTime(ts) { const d = new Date(ts); const p = (n) => (n < 10 ? '0' + n : n); return `${p(d.getHours())}:${p(d.getMinutes())}`; }
  function fmtSize(b) { if (b < 1024) return b + ' B'; if (b < 1048576) return (b / 1024).toFixed(1) + ' KB'; return (b / 1048576).toFixed(1) + ' MB'; }
  function sessionKey(type, peer) {
    if (type === 'public') return 'public';
    if (type === 'group') return 'group:' + peer;
    return 'private:' + peer;
  }
  function getSession(type, peer, name) {
    const key = sessionKey(type, peer);
    if (!sessions[key]) sessions[key] = { key, type, peer: peer || '', name: name || (type === 'public' ? '公共频道' : peer), unread: 0, unreadMention: 0, loaded: false, messages: [] };
    return sessions[key];
  }
  // 发起一对一私聊：必须先创建会话对象再切换（旧 bug：只传 key，switchSession 里 s 为 undefined 直接抛错）
  function openPrivate(username, name) {
    if (!username || (me && username === me.username)) return;
    const s = getSession('private', username, name || username);
    unhideSession(s.key); // 主动发起私聊 → 取消隐藏
    switchTab('chat'); // 从通讯录发起私聊后回到会话列表
    switchSession(s.key);
  }
  // 登录后恢复与我有关的私聊会话（离线消息上线可见）
  function loadPrivatePeers() {
    api('/api/peers').then((res) => {
      if (!res.ok) return;
      (res.data || []).forEach((p) => {
        if (p.username === 'admin' || p.role === 'admin') return; // 管理员账号不在会话列表显示（与通讯录一致）
        getSession('private', p.username, p.name);
      });
      renderSessions();
    }).catch(() => {});
  }
  // 「＋ 发起私聊」：桌面端用独立原生窗口（可拖出主程序、自由缩放，按通讯录组织架构选人）
  function openPrivateModal() {
    if (window.api && window.api.openPrivateWindow) {
      Promise.resolve(window.api.openPrivateWindow()).then((ok) => { if (!ok) fallbackPrivateModal(); }).catch(fallbackPrivateModal);
      return;
    }
    fallbackPrivateModal();
  }
  // 网页版降级：沿用弹窗，但同样按通讯录组织架构分组展示，头像配色一致
  function fallbackPrivateModal() {
    const m = $('privateModal'); if (!m) return;
    const list = $('privateMemberList'); list.innerHTML = '';
    api('/api/org').then((res) => {
      if (!res.ok || !res.data) return;
      applyGender(res.data);
      const seen = new Set();
      let total = 0;
      (res.data.departments || []).forEach((d) => {
        const people = (d.members || []).filter((u) => {
          if (u.username === 'admin' || u.role === 'admin') return false;
          if (me && u.username === me.username) return false;
          if (seen.has(u.username)) return false;
          seen.add(u.username); return true;
        });
        // 与通讯录一致：空部门也照常显示
        const head = document.createElement('div'); head.className = 'private-dept';
        head.textContent = (d.name || '未分组') + ' · ' + people.length + '人';
        list.appendChild(head);
        total += people.length;
        people.forEach((u) => {
          const row = document.createElement('div'); row.className = 'private-item';
          const av = document.createElement('span'); av.className = 'avatar';
          av.style.width = '26px'; av.style.height = '26px'; av.style.fontSize = '12px';
          av.style.background = nameColor(u.name || u.username); av.textContent = (u.name || u.username).slice(0, 1);
          const tx = document.createElement('span'); tx.textContent = u.name || u.username;
          row.appendChild(av); row.appendChild(tx);
          if (!u.online) { const off = document.createElement('span'); off.className = 'p-off'; off.textContent = '离线'; row.appendChild(off); }
          row.onclick = () => { closePrivateModal(); openPrivate(u.username, u.name); };
          list.appendChild(row);
        });
      });
      if (!total) {
        const tip = document.createElement('div'); tip.className = 'private-empty';
        tip.textContent = '目前还没有其他同事账号。请先到「管理 → 新增员工账号」添加，再回来发起私聊。';
        list.appendChild(tip);
      }
    }).catch(() => {});
    m.classList.remove('hidden');
  }
  function closePrivateModal() { const m = $('privateModal'); if (m) m.classList.add('hidden'); }
  if ($('newPrivateBtn')) $('newPrivateBtn').onclick = openPrivateModal;
  if ($('privateClose')) $('privateClose').onclick = closePrivateModal;
  // 独立窗口选中同事：直接回到主窗口并进入对应私聊
  if (window.api && window.api.onPrivateStarted) {
    window.api.onPrivateStarted((p) => { if (p && p.username) openPrivate(p.username, p.name); });
  }
  function api(path, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (token) opts.headers['Authorization'] = 'Bearer ' + token;
    let timer = null;
    if (typeof AbortController !== 'undefined') {
      const ctrl = new AbortController();
      opts.signal = ctrl.signal;
      timer = setTimeout(() => ctrl.abort(), 8000); // 8 秒连不上就快速报错
    }
    return fetch(BASE + path, opts)
      .then((r) => r.json().then((d) => ({ ok: r.ok, status: r.status, data: d })))
      .finally(() => { if (timer) clearTimeout(timer); });
  }
  function wsURL() {
    const base = BASE.replace(/\/+$/, '');
    return base.replace(/^http/, 'ws');
  }

  // ---------- 初始化界面流向 ----------
  // 内置品牌 Logo：登录页/设置页浅底用蓝色版；软件左上角标题栏的 Logo 由壳层自绘
  function applyBuiltinBrand() {
    const v = '?v=1.9.34';
    document.querySelectorAll('.brand-slot').forEach((slot) => {
      const img = slot.querySelector('.brand-img'), text = slot.querySelector('.brand-text');
      if (img) { img.src = 'company-logo.png' + v; img.classList.remove('hidden'); }
      if (text) text.classList.add('hidden');
    });
  }
  function initFlow() {
    applyBuiltinBrand();
    if (!BASE) { setupEl.classList.remove('hidden'); loginEl.classList.add('hidden'); appEl.classList.add('hidden'); return; }
    setupEl.classList.add('hidden');
    serverLabel.textContent = BASE;
    loginEl.classList.remove('hidden');
    appEl.classList.add('hidden');
    // 先按本机凭据回填登录框：即使自动登录正在进行，失败后也能直接看到已记住的密码
    restoreLoginForm(true);
    tryAutoLogin();
    checkClientUpdate(false); // 登录页也能提示客户端新版，避免新版不兼容导致进不去
  }
  serverBtn.onclick = () => {
    const v = normalizeBase(serverInput.value);
    if (!v) { serverInput.focus(); return; }
    BASE = v;
    localStorage.setItem('chat_server', BASE);
    initFlow();
  };
  // 供 Electron 中文菜单「文件 → 重新登录」/ 界面「更改」调用
  window.__chatChangeServer = () => {
    localStorage.removeItem('chat_token');
    localStorage.removeItem('chat_me');
    try { localStorage.removeItem('chat_auto_login'); } catch (e) {}
    token = ''; me = null;
    if (ws) { try { ws.close(); } catch (e) {} }
    ws = null;
    // 地址改由主进程管理：交回「设置服务器地址」引导页
    if (window.api && window.api.openSettings) window.api.openSettings();
    else initFlow();
  };
  window.__chatLogout = () => { logout(); };
  changeServer.onclick = (e) => { e.preventDefault(); window.__chatChangeServer(); };

  // ---------- 登录 ----------
  const AUTO_KEY = 'chat_auto_login';   // 存本机账号密码：启动即自动登录（服务端 token 重启失效，必须用凭据重登）
  const REMEMBER_KEY = 'chat_remember'; // 只记住账号密码：回填登录框，但不自动登录
  function readCred(key) { try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v && v.username && v.password ? v : null; } catch (e) { return null; } }
  function autoCred() { return readCred(AUTO_KEY); }
  function rememberCred() { return readCred(REMEMBER_KEY); }
  // 把记住的账号密码回填到登录框；force=true 用于打开软件/登录失败等场景
  function restoreLoginForm(force) {
    const rem = rememberCred(), auto = autoCred(), cred = rem || auto;
    const cbAuto = $('autoLogin'), cbRem = $('rememberPwd');
    if (cbAuto) cbAuto.checked = !!auto;
    if (cbRem) cbRem.checked = !!auto || !!rem;
    if (cred) {
      if (force || !userInput.value) userInput.value = cred.username;
      if (force || !passInput.value) passInput.value = cred.password;
    } else if (force) { userInput.value = ''; passInput.value = ''; }
  }
  function doLogin(opts) {
    opts = opts || {};
    const username = (opts.username || userInput.value).trim();
    const password = opts.password || passInput.value;
    if (!username || !password) { loginErr.textContent = '请输入账号和密码'; return; }
    loginErr.textContent = '登录中…';
    api('/login', { method: 'POST', body: JSON.stringify({ username, password }) }).then((res) => {
      if (!res.ok) {
        loginErr.textContent = (res.data && res.data.error) || '登录失败';
        if (opts.auto) {
          // 自动登录失败：关掉自动登录，但保留"记住密码"并把账号密码回填，避免每次还要手输
          try { localStorage.removeItem(AUTO_KEY); } catch (e) {}
          restoreLoginForm(true);
        }
        return;
      }
      token = res.data.token;
      localStorage.setItem('chat_token', token);
      me = { username: res.data.username, name: res.data.name, color: res.data.color, role: res.data.role };
      localStorage.setItem('chat_me', JSON.stringify(me));
      // 手动登录：按勾选框保存凭据。自动登录凭据单独存，且与"记住密码"联动。
      if (!opts.auto) {
        const wantAuto = !!($('autoLogin') && $('autoLogin').checked);
        const wantRemember = wantAuto || !!($('rememberPwd') && $('rememberPwd').checked);
        const cred = JSON.stringify({ username, password });
        try {
          if (wantRemember) localStorage.setItem(REMEMBER_KEY, cred); else localStorage.removeItem(REMEMBER_KEY);
          if (wantAuto) localStorage.setItem(AUTO_KEY, cred); else localStorage.removeItem(AUTO_KEY);
        } catch (e) {}
      }
      if (notifyEnabled) requestNotifyPermission();
      enterApp();
    }).catch(() => {
      loginErr.innerHTML = '连不上服务端：' + esc(BASE) +
        '<br>请确认服务端电脑已运行「启动服务端.bat」，且防火墙已放行 4000 端口';
      if (opts.auto) restoreLoginForm(true);
    });
  }
  loginBtn.onclick = () => doLogin();
  // 勾选项联动：自动登录隐含记住密码；取消记住密码则一并取消自动登录
  if ($('autoLogin')) $('autoLogin').addEventListener('change', () => {
    if ($('autoLogin').checked && $('rememberPwd')) $('rememberPwd').checked = true;
  });
  if ($('rememberPwd')) $('rememberPwd').addEventListener('change', () => {
    if (!$('rememberPwd').checked && $('autoLogin')) $('autoLogin').checked = false;
  });
  // 密码显示/隐藏切换
  const pwdToggle = $('pwdToggle');
  if (pwdToggle) {
    pwdToggle.onclick = () => {
      const show = passInput.type === 'password';
      passInput.type = show ? 'text' : 'password';
      pwdToggle.querySelector('.eye-open').classList.toggle('hidden', show);
      pwdToggle.querySelector('.eye-closed').classList.toggle('hidden', !show);
      pwdToggle.title = show ? '隐藏密码' : '显示密码';
      pwdToggle.setAttribute('aria-label', pwdToggle.title);
      passInput.focus();
    };
  }
  // 启动自动登录：有保存的凭据就直接登录，失败自动回到登录页
  function tryAutoLogin() {
    const c = autoCred(); if (!c) return false;
    doLogin({ username: c.username, password: c.password, auto: true });
    return true;
  }
  passInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doLogin(); });
  userInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') passInput.focus(); });

  function enterApp() {
    // 账号切换保护：内存里的私聊/群聊是上一账号的，必须先清空再按新账号重建
    if (sessionOwner && me && sessionOwner !== me.username) resetSessionState();
    if (!sessionOwner && me) sessionOwner = me.username;
    loginEl.classList.add('hidden');
    appEl.classList.remove('hidden');
    // 系统通知点击后跳到对应会话（桌面客户端）
    if (window.api && window.api.onNotifyJump) {
      window.api.onNotifyJump((key) => {
        if (key && sessions[key]) { switchTab(sessions[key].type === 'group' ? 'group' : 'chat'); switchSession(key); }
      });
    }
    // 窗口可见性：藏到托盘时来的消息也算未读；回到前台时若正看着当前会话则清掉它的未读
    if (window.api && window.api.onWinVisible) {
      window.api.onWinVisible((v) => {
        windowVisible = !!v;
        if (windowVisible) {
          // 点开窗口 = 看消息：自动跳到最近来消息的会话，立刻呈现内容
          const jumpKey = lastIncomingKey && sessions[lastIncomingKey] ? lastIncomingKey : '';
          if (jumpKey) {
            lastIncomingKey = '';
            switchTab(sessions[jumpKey].type === 'group' ? 'group' : 'chat');
            switchSession(jumpKey); // 内部清未读并重绘消息列表
            if (sessions[jumpKey].type === 'private') {
              sessions[jumpKey].messages.forEach((m) => { if (m.fromUser !== me.username) scheduleRead(m.id); });
            }
          } else if (current && sessions[current]) {
            // 没有新会话可跳：至少把当前会话的消息重绘一遍（隐藏期间 push 的消息此前没渲染）
            sessions[current].unread = 0;
            sessions[current].unreadMention = 0;
            renderSessions();
            renderMessages({ bottom: true });
            updateRailBadges();
          }
          resetInputState();
        }
      });
    }
    // 注意：不能再监听 window focus 来重置输入——中文输入法候选框弹出/关闭会让窗口
    // 反复 focus/blur，在此刻 blur()+focus() 会打断正在输入的拼音，反而造成"打不出字"。
    // 输入自愈只在"窗口从托盘恢复"这一明确的安全时机做（见 onWinVisible）。
    meName.textContent = me.name;
    meAvatar.textContent = me.name.slice(0, 1);
    meAvatar.style.background = nameColor(me.name);
    adminBtn.classList.toggle('hidden', me.role !== 'admin');
    getSession('public');
    switchSession('public');
    renderOrg();
    loadMyGroups();
    loadPrivatePeers();
    connect();
    showVersionInfo();
    startVersionCheck();
    checkClientUpdate(false); // 启动时检查一次，有新版弹横幅，用户可自助下载安装
  }

  function logout() {
    localStorage.removeItem('chat_token');
    try { localStorage.removeItem(AUTO_KEY); } catch (e) {} // 主动退出 → 同时关闭自动登录
    token = '';
    if (ws) { try { ws.close(); } catch (e) {} }
    ws = null; me = null;
    publicCanPost = true; publicMuted = false; restoreComposer();
    initFlow();
  }
  // 界面不再提供退出登录入口（左下角改为「关于 / 版本」）；logout() 保留给登录失效等内部流程
  aboutBtn.onclick = () => {
    const serverV = window.__serverVersion || serverVersion || '—';
    const rows = [
      ['服务端版本', serverV && serverV !== '—' ? 'v' + serverV : '—'],
      ['服务器地址', BASE || '—'],
    ];
    $('aboutRows').innerHTML = rows.map((r) => '<div class="about-row"><span class="k">' + esc(r[0]) + '</span><span class="v">' + esc(r[1]) + '</span></div>').join('');
    $('aboutModal').classList.remove('hidden');
  };
  $('aboutClose').onclick = () => $('aboutModal').classList.add('hidden');
  $('aboutModal').addEventListener('click', (e) => { if (e.target === $('aboutModal')) $('aboutModal').classList.add('hidden'); });
  adminBtn.onclick = () => { location.href = 'admin.html?server=' + encodeURIComponent(BASE) + '&t=' + encodeURIComponent(token); };

  // ---------- 左上角头像菜单：更换账号 / 退出登录 / 设置 / 关于 ----------
  const meMenu = $('meMenu');
  const railMe = document.querySelector('.rail-me');
  function closeMeMenu() { if (meMenu) meMenu.classList.add('hidden'); }
  function openMeMenu() {
    if (!meMenu || !me) return;
    const name = me.name || me.username || '我';
    $('meMenuName').textContent = name;
    $('meMenuAvatar').textContent = name.slice(0, 1);
    $('meMenuAvatar').style.background = nameColor(name);
    $('meMenuRole').textContent = me.role === 'admin' ? '管理员' : '普通成员';
    meMenu.classList.remove('hidden');
    const r = meAvatar.getBoundingClientRect();
    const mw = meMenu.offsetWidth || 214, mh = meMenu.offsetHeight || 220;
    let left = r.right + 8;
    if (left + mw > window.innerWidth - 8) left = Math.max(8, r.left);
    let top = r.bottom + 6;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
    meMenu.style.left = left + 'px';
    meMenu.style.top = top + 'px';
  }
  function toggleMeMenu() {
    if (!meMenu || !me) return;
    if (meMenu.classList.contains('hidden')) openMeMenu(); else closeMeMenu();
  }
  if (railMe) railMe.addEventListener('click', (e) => { e.stopPropagation(); toggleMeMenu(); });
  if (meMenu) {
    document.addEventListener('click', (e) => { if (!meMenu.contains(e.target)) closeMeMenu(); });
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMeMenu(); });
    const miSwitch = $('meMenuSwitch'), miLogout = $('meMenuLogout');
    if (miSwitch) miSwitch.onclick = () => {
      closeMeMenu();
      // 换账号：旧账号的"记住密码"也要清掉，否则登录页会显示旧密码、勾选状态还对不上
      try { localStorage.removeItem(REMEMBER_KEY); } catch (e) {}
      logout();
      try {
        userInput.value = ''; passInput.value = '';
        if ($('rememberPwd')) $('rememberPwd').checked = false;
        if ($('autoLogin')) $('autoLogin').checked = false;
        userInput.focus();
      } catch (e) {}
      toast('已清除登录状态，请用其他账号登录');
    };
    if (miLogout) miLogout.onclick = () => {
      closeMeMenu();
      logout(); // 退出保留"记住密码"：登录页直接回填账号密码，不用再手输
      try { userInput.focus(); } catch (e) {}
      toast('已退出登录');
    };
  }

  // ---- 修改密码 ----
  function openChangePwd() {
    $('oldPwdInput').value = '';
    $('newPwdInput').value = '';
    $('newPwdInput2').value = '';
    $('changePwdErr').textContent = '';
    $('changePwdModal').classList.remove('hidden');
    $('oldPwdInput').focus();
  }
  function closeChangePwd() { $('changePwdModal').classList.add('hidden'); }
  function submitChangePwd() {
    const oldP = $('oldPwdInput').value;
    const newP = $('newPwdInput').value;
    const newP2 = $('newPwdInput2').value;
    const err = $('changePwdErr');
    if (!oldP || !newP || !newP2) { err.textContent = '请填写完整'; return; }
    if (newP.length < 6) { err.textContent = '新密码至少 6 位'; return; }
    if (newP !== newP2) { err.textContent = '两次新密码不一致'; return; }
    err.textContent = '提交中…';
    api('/api/me/password', { method: 'PUT', body: JSON.stringify({ oldPassword: oldP, newPassword: newP }) })
      .then((res) => {
        if (res.ok) { appAlert('密码修改成功，下次登录请使用新密码'); closeChangePwd(); }
        else err.textContent = res.data.error || '修改失败';
      })
      .catch(() => { err.textContent = '网络错误，请重试'; });
  }
  if (changePwdBtn) changePwdBtn.onclick = openChangePwd; // 标题栏改密入口已去掉，改密走底部设置齿轮
  $('changePwdClose').onclick = closeChangePwd;
  $('changePwdSubmit').onclick = submitChangePwd;
  $('changePwdModal').addEventListener('click', (e) => { if (e.target === $('changePwdModal')) closeChangePwd(); });

  // ---------- WebSocket ----------
  // 会话副标题：群聊带上成员人数，成员增减/重连后都能重算
  function sessionSub(s) {
    if (!s) return '';
    if (s.type === 'public') return '全员可见';
    if (s.type === 'group') {
      const n = Array.isArray(s.members) ? s.members.length : 0;
      return '群聊' + (n ? ' · ' + n + ' 人' : '');
    }
    return '仅你与对方可见';
  }
  function refreshChatSub() {
    const s = sessions[current];
    if (s && chatSub) chatSub.textContent = sessionSub(s);
  }
  function setConnStatus(offline) {
    const s = sessions[current];
    if (!s) return;
    if (offline) { chatSub.textContent = '⚠ 连接断开，正在重连…'; chatSub.style.color = '#e74c3c'; }
    else { chatSub.textContent = sessionSub(s); chatSub.style.color = ''; }
  }
  function connect() {
    if (!BASE) return;
    ws = new WebSocket(wsURL());
    try { ws.binaryType = 'arraybuffer'; } catch (e) {}
    ws.onopen = () => { setConnStatus(false); if (token) ws.send(JSON.stringify({ type: 'auth', token })); };
    ws.onmessage = (ev) => {
      // 二进制帧：P2P 直传的服务端内存中转数据（不是 JSON 文本）
      if (typeof ev.data !== 'string') {
        try { p2pOnFrame(new Uint8Array(ev.data)); } catch (e) {}
        return;
      }
      let m; try { m = JSON.parse(ev.data); } catch (e) { return; } handle(m);
    };
    ws.onclose = () => { setConnStatus(true); if (token) setTimeout(connect, 2000); };
    ws.onerror = () => setConnStatus(true);
  }
  // 传输记录缓存（需在 ws 消息处理之前声明，避免暂时性死区）
  let transferCache = [];
  let transfersLoaded = false;

  function handle(msg) {
    switch (msg.type) {
      case 'auth_fail': logout(); return;
      case 'kicked':
        // 单点登录：同一账号在其他设备登录，本机被踢下线。
        // 必须清掉自动登录凭据，否则回到登录页又自动登录，会把新设备反踢，形成来回互踢。
        logout();
        try { loginErr.textContent = msg.reason || '账号已在其他设备登录'; } catch (e) {}
        toast(msg.reason || '账号已在其他设备登录，请重新登录');
        return;
      case 'welcome':
        me = { username: msg.username, name: msg.name, color: msg.color, role: msg.role };
        meName.textContent = me.name; meAvatar.textContent = me.name.slice(0, 1); meAvatar.style.background = nameColor(me.name);
        adminBtn.classList.toggle('hidden', me.role !== 'admin');
        loadPublicPermission(); // 拉取公共频道发言权限（禁言/白名单）
        return;
      case 'public_permission_changed':
        // 管理员改了禁言开关/白名单：重新拉取本人权限并刷新发送框
        loadPublicPermission();
        return;
      case 'public_post_denied':
        toast(msg.reason || '公共频道已禁言，仅指定人员可发言');
        loadPublicPermission();
        return;
      case 'messages_cleared': {
        // 管理员在后台清理了服务端聊天记录：本机对应视图必须同步清空，
        // 否则会残留已被删除的旧消息（服务端已无数据，重开软件才会消失）。
        const scope = msg.scope || 'all';
        Object.keys(sessions).forEach((key) => {
          const s = sessions[key];
          if (scope === 'all' || s.type === scope) {
            s.messages = [];
            s.unread = 0;
            s.unreadMention = 0;
            s.loaded = true;   // 标记已加载，避免立刻重新拉取刚清空的历史
            // 不设水位线：服务端已清空，本地无需再挡历史；
            // 且若之后管理员从备份恢复旧消息，水位线会把它们过滤掉导致看不到。
            try { delete clearMarks[key]; } catch (e) {}
          }
        });
        try { localStorage.setItem(CLEAR_KEY, JSON.stringify(clearMarks)); } catch (e) {}
        renderSessions();
        try { updateRailBadges && updateRailBadges(); } catch (e) {}
        if (current) renderMessages({ bottom: true });
        const scopeName = { all: '全部聊天记录', public: '公共频道', private: '私聊', group: '群聊' }[scope] || '聊天记录';
        toast('管理员已清理' + scopeName);
        return;
      }
      case 'online': renderOnline(msg.users || []); return;
      case 'public': case 'private': case 'group':
        // 新消息里带文件时，让传输记录缓存失效（下次切到该 tab 会重新拉取）
        if (msg && msg.file) transfersLoaded = false;
        receiveMessage(msg); return;
      case 'file_progress': remoteProgress(msg); return;
      // ---- P2P 直传信令 ----
      case 'p2p_info': {
        const w = p2pInfoWaiters.get(msg.id);
        if (w) { p2pInfoWaiters.delete(msg.id); w(msg); }
        return;
      }
      case 'p2p_push': p2pPush(msg.id, msg.resume); return;  // 服务端让本机把文件推给接收方（resume 为各文件已收字节）
      case 'p2p_complete': p2pOnComplete(msg.id); return; // 中转结束
      case 'p2p_error': {
        const job = p2pJobs.get(msg.id);
        if (job) { p2pJobs.delete(msg.id); setDl(job.key, { state: 'error', percent: 0 }, false); }
        toast('传输失败：' + (msg.error || '未知错误'));
        return;
      }
      case 'p2p_ack': {
        if (msg.ok) toast('对方已接收');
        return;
      }
      case 'recalled': markRecalled(msg.id); return;
      case 'readReceipt': markRead(msg.ids, msg.by); transfersLoaded = false; return;
      case 'fileDownloaded': markDownloaded(msg.ids, msg.by); transfersLoaded = false; return;
      case 'org_changed': renderOrg(); return;
      case 'group_created': {
        // 别人新建群并把我拉进去：立刻从服务端拉群列表，群聊入口马上出现
        const g = msg.group || {};
        const members = Array.isArray(g.members) ? g.members : [];
        if (me && members.indexOf(me.username) >= 0) {
          loadMyGroups();
          // 自己从独立窗口创建：不弹「你被拉进群聊」，直接由 IPC/这里的幂等逻辑进入新群
          if (g.owner === me.username) activateCreatedGroup(g);
          else toast('你被拉进群聊「' + (g.name || '') + '」');
        }
        return;
      }
      case 'group_members_changed': {
        // 成员增减：先就地更新本地会话，再刷新列表与详情面板（群里其他人操作也能立刻看到）
        const gid = msg.groupId;
        const gs = sessions['group:' + gid];
        if (gs) {
          if (msg.members) gs.members = msg.members;
          if (msg.owner) gs.owner = msg.owner;
          if (msg.name) gs.name = msg.name;
          if (msg.announcement !== undefined) gs.announcement = msg.announcement || '';
        }
        loadMyGroups();
        return;
      }
      case 'group_dissolved': {
        // 群主解散群：其他成员的客户端即时移除该会话，避免残留一个发不出消息的空群
        const key = 'group:' + msg.groupId;
        if (giSession && giSession.key === key) closeGroupInfo();
        if (current === key) switchSession('public');
        delete sessions[key];
        renderSessions(); renderGroups(); updateRailBadges();
        // 只清这一个群的本地资料（备注/昵称/公告缓存），不动其他群
        try {
          if (groupMeta && groupMeta[msg.groupId]) { delete groupMeta[msg.groupId]; saveGm(); }
        } catch (e) {}
        toast('群聊「' + (msg.name || '') + '」已被群主解散');
        return;
      }
    }
  }

  // ---------- 版本检测（免重装：服务端更新时提示刷新界面） ----------
  function showVersionInfo() {
    const vi = $('verInfo'); if (!vi) return;
    const cv = (window.api && window.api.clientVersion) || '';
    vi.textContent = cv ? '畅联 v' + cv : '';
  }
  let serverVersion = '';
  let versionTimer = null;
  function startVersionCheck() {
    checkVersion();
    if (versionTimer) clearInterval(versionTimer);
    versionTimer = setInterval(checkVersion, 60000);
  }
  function checkVersion() {
    if (!BASE) return;
    fetch(BASE + '/api/health?t=' + Date.now(), { cache: 'no-store' }).then((r) => r.json()).then((d) => {
      if (!d || !d.version) return;
      const vi = $('verInfo');
      if (vi) vi.textContent = '畅联 v' + d.version;
      if (serverVersion && d.version !== serverVersion) showUpdateBanner();
      serverVersion = d.version;
      window.__serverVersion = d.version;
    }).catch(() => {});
  }
  function showUpdateBanner() {
    const b = $('updateBanner'); if (b) b.classList.remove('hidden');
  }
  function hideUpdateBanner() {
    const b = $('updateBanner'); if (b) b.classList.add('hidden');
    if (ws) { try { ws.close(); } catch (e) {} }
    location.reload(); // 重新加载即拉取服务端最新前端
  }
  if ($('updateNow')) $('updateNow').onclick = hideUpdateBanner;

  // ---------- 客户端在线更新（原生能力变更时，用户自己下载安装） ----------
  let clientUpdateInfo = null, clientUpdatePath = '', clientUpdateChecking = false;
  function updateBannerText(html) {
    const b = $('clientUpdateBanner'), t = $('clientUpdateText');
    if (!b || !t) return;
    if (html) { t.innerHTML = html; b.classList.remove('hidden'); }
    else { b.classList.add('hidden'); t.innerHTML = ''; }
  }
  function versionGreater(a, b) {
    const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
    const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] || 0, y = pb[i] || 0;
      if (x > y) return true;
      if (x < y) return false;
    }
    return false;
  }
  // 本机壳版本：优先 preload 提供的 clientVersion；老壳读不到时用上次安装记录，
  // 再退到服务端清单里的基线版本，不能因此误判成网页版。
  function localClientVersion(d) {
    const api = window.api;
    let v = api && api.clientVersion;
    if (!v) { try { v = localStorage.getItem('chat_client_version') || ''; } catch (e) {} }
    if (!v && d && d.baseline) v = d.baseline;
    return String(v || '');
  }
  function checkClientUpdate(manual) {
    const api = window.api;
    if (!api || !BASE) {
      if (manual) toast('当前是网页版；客户端更新请在桌面客户端里操作');
      return Promise.resolve(false);
    }
    if (clientUpdateChecking) return Promise.resolve(false);
    clientUpdateChecking = true;
    const st = $('aboutUpdateStatus');
    if (manual && st) st.textContent = '正在检查…';
    return fetch(BASE + '/api/client-update?t=' + Date.now(), { cache: 'no-store' })
      .then((r) => r.json()).then((d) => {
        const localV = localClientVersion(d);
        if (!d || !d.ok || !localV || !versionGreater(d.version, localV)) {
          clientUpdateInfo = null;
          if (manual && st) st.textContent = '已是最新版本 v' + (localV || '—');
          // 弹窗内已有状态文字，不再弹 toast，避免被弹窗遮挡或重复提示
          if (!clientUpdatePath) updateBannerText('');
          return false;
        }
        clientUpdateInfo = d;
        // 统一走手动横幅：有新版显示「点击下载安装」，用户自己下载并双击安装。
        // 不后台下载、不静默安装、不自动重启（按王总要求回退到手动更新方式）。
        updateBannerText('🆕 客户端有新版本 <b>v' + esc(d.version) + '</b>，' +
          '<a href="#" id="clientUpdateDownload">点击下载安装</a>' +
          (d.notes ? ' · ' + esc(d.notes) : ''));
        if (manual && st) st.textContent = '发现新版本 v' + d.version;
        return true;
      }).catch(() => {
        if (manual && st) st.textContent = '检查失败，请确认已连接公司服务端';
        return false;
      }).finally(() => { clientUpdateChecking = false; });
  }
  function downloadClientUpdate() {
    const d = clientUpdateInfo;
    if (!d || !BASE) return;
    updateBannerText('⏬ 正在下载客户端 v' + esc(d.version) + ' …');
    const a = document.createElement('a');
    a.href = BASE + '/api/client-update/download?t=' + Date.now();
    a.download = d.file;
    document.body.appendChild(a); a.click(); a.remove();
    toast('正在下载安装包到下载目录…');
  }
  function installClientUpdate() {
    if (!clientUpdatePath) return;
    // 记住本次要装的版本：装完重启后即使 preload 读不到版本号，也不会再提示升级
    if (clientUpdateInfo && clientUpdateInfo.version) {
      try { localStorage.setItem('chat_client_version', clientUpdateInfo.version); } catch (e) {}
    }
    if (window.api && window.api.openFile) {
      Promise.resolve(window.api.openFile(clientUpdatePath)).then((r) => {
        if (r) toast('打开失败：' + r);
        else toast('安装程序已启动，请按提示完成安装');
      }).catch(() => toast('打开失败，请到下载目录双击安装包'));
    } else toast('请到下载目录双击安装包');
  }
  // 复用现有原生下载通道：安装包落盘后给出「立即安装 / 打开所在文件夹」
  if (window.api && window.api.onDownloadEvent) {
    window.api.onDownloadEvent((ch, d) => {
      if (!d || !/api\/client-update\/download/.test(String(d.url || ''))) return;
      if (ch === 'dl-done' && d.state === 'completed') {
        clientUpdatePath = d.savePath || '';
        updateBannerText('✅ 客户端安装包已下载，' +
          '<a href="#" id="clientUpdateInstall">立即安装</a> · ' +
          '<a href="#" id="clientUpdateFolder">打开所在文件夹</a>');
        toast('客户端安装包已下载完成');
      } else if (ch === 'dl-done') {
        updateBannerText('❌ 安装包下载失败，请重试或让管理员检查服务端更新包');
      }
    });
  }
  if ($('clientUpdateBanner')) {
    $('clientUpdateBanner').addEventListener('click', (e) => {
      const id = e.target && e.target.id;
      if (id === 'clientUpdateDownload') { e.preventDefault(); downloadClientUpdate(); }
      else if (id === 'clientUpdateInstall') { e.preventDefault(); installClientUpdate(); }
      else if (id === 'clientUpdateFolder') {
        e.preventDefault();
        if (window.api && window.api.showInFolder) window.api.showInFolder(clientUpdatePath);
      }
    });
  }
  if ($('aboutCheckUpdate')) $('aboutCheckUpdate').onclick = () => checkClientUpdate(true);

  // ---------- 已读上报 ----------
  function scheduleRead(id) {
    if (pendingRead.indexOf(id) < 0) pendingRead.push(id);
    if (readTimer) return;
    readTimer = setTimeout(() => {
      const ids = pendingRead.slice(); pendingRead = []; readTimer = null;
      if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'read', ids }));
    }, 300);
  }

  // ---------- 输入焦点恢复（极简、绝不打断输入法） ----------
  // 重要教训：任何 blur()/disabled 切换/延迟 focus 都会在用户"打字中途"打断中文输入法组合，
  // 导致按键被吞、打不出字（本机程序化键盘测不出，真实 IME 必现）。
  // 因此这里只做一件事：单纯把焦点给输入框。绝不动 disabled、绝不 blur、绝不延迟。
  // 补充：弹窗（如「新建群聊」）打开时绝不能把焦点抢回聊天输入框，
  // 否则用户在弹窗输入框里打的字会跑到聊天框，表现为"群聊名称打不了字"。
  function anyModalOpen() {
    try { return !!document.querySelector('.modal:not(.hidden)'); } catch (e) { return false; }
  }
  function focusMsgInput() {
    if (!msgInput) return;
    if (anyModalOpen()) return;
    try { msgInput.focus(); } catch (e) {}
  }
  function resetInputState() {
    if (!msgInput) return;
    try { msgInput.focus(); } catch (e) {}
  }

  // 弹窗关闭后同步恢复焦点（应用内弹窗不失焦，这里只是确保光标回到输入框）。
  function restoreInputFocus() {
    try { if (window.api && window.api.focusWindow) window.api.focusWindow(); } catch (e) {}
    try { msgInput.focus(); } catch (e) {}
  }

  // ---------- 应用内确认弹窗（替代原生 confirm，避免抢焦点/打断输入法） ----------
  // 原生 confirm()/alert() 会夺走窗口焦点并打断正在进行的输入法组合，
  // 关闭后输入框看着有焦点却打不出字。改为纯 DOM 弹窗，焦点始终在应用内。
  let _confirmResolve = null;
  function appConfirm(message, onOk) {
    let mask = $('appConfirmModal');
    if (!mask) {
      mask = document.createElement('div');
      mask.id = 'appConfirmModal';
      mask.className = 'modal hidden';
      mask.innerHTML = '<div class="modal-card" style="width:360px">' +
        '<div class="modal-head"><span id="appConfirmTitle">请确认</span><button class="modal-x" id="appConfirmX">×</button></div>' +
        '<div class="modal-sub" id="appConfirmMsg" style="white-space:pre-line;margin-bottom:18px"></div>' +
        '<div class="gi-editor-btns"><button id="appConfirmCancel">取消</button><button id="appConfirmOk">确定</button></div>' +
        '</div>';
      document.body.appendChild(mask);
      $('appConfirmX').onclick = () => closeAppConfirm(false);
      $('appConfirmCancel').onclick = () => closeAppConfirm(false);
      $('appConfirmOk').onclick = () => closeAppConfirm(true);
      mask.addEventListener('mousedown', (e) => { if (e.target === mask) closeAppConfirm(false); });
    }
    $('appConfirmMsg').textContent = message;
    mask.classList.remove('hidden');
    _confirmResolve = (ok) => {
      mask.classList.add('hidden');
      if (ok && typeof onOk === 'function') onOk();
      // 关闭后把焦点还给输入框（同步恢复，不禁用、不 blur、不做延迟 IME 重置）
      try { if (window.api && window.api.focusWindow) window.api.focusWindow(); } catch (e) {}
      setTimeout(() => { try { focusMsgInput(); } catch (e) {} }, 0);
    };
    // 让"确定"按钮获得焦点，用户可回车确认
    setTimeout(() => { try { $('appConfirmOk').focus(); } catch (e) {} }, 0);
  }
  function closeAppConfirm(ok) {
    if (typeof _confirmResolve === 'function') { const r = _confirmResolve; _confirmResolve = null; r(ok); }
  }

  // ---------- 应用内提示框（替代原生 alert） ----------
  // 原生 alert() 在 Electron 里会夺走「系统级」窗口焦点：关掉后整个窗口收不到任何按键，
  // 表现为「输入框看着有焦点却打不出字」，且各人机器表现不一致（本机常复现不了）。
  // 因此全部提示都改成纯 DOM 弹窗，焦点始终留在应用内。
  let _alertResolve = null;
  function appAlert(message) {
    let mask = $('appAlertModal');
    if (!mask) {
      mask = document.createElement('div');
      mask.id = 'appAlertModal';
      mask.className = 'modal hidden';
      mask.innerHTML = '<div class="modal-card" style="width:380px">' +
        '<div class="modal-head"><span id="appAlertTitle">提示</span><button class="modal-x" id="appAlertX">×</button></div>' +
        '<div class="modal-sub" id="appAlertMsg" style="white-space:pre-line;margin-bottom:18px;max-height:50vh;overflow:auto"></div>' +
        '<div class="gi-editor-btns"><button id="appAlertOk">知道了</button></div>' +
        '</div>';
      document.body.appendChild(mask);
      $('appAlertX').onclick = () => closeAppAlert();
      $('appAlertOk').onclick = () => closeAppAlert();
      mask.addEventListener('mousedown', (e) => { if (e.target === mask) closeAppAlert(); });
    }
    $('appAlertMsg').textContent = message;
    mask.classList.remove('hidden');
    _alertResolve = () => {
      mask.classList.add('hidden');
      // 关闭后只把焦点还给「当前可见弹窗里的输入框」（若有），否则还给聊天输入框
      try { if (window.api && window.api.focusWindow) window.api.focusWindow(); } catch (e) {}
      setTimeout(() => { try { focusMsgInput(); } catch (e) {} }, 0);
    };
    setTimeout(() => { try { $('appAlertOk').focus(); } catch (e) {} }, 0);
  }
  function closeAppAlert() {
    if (typeof _alertResolve === 'function') { const r = _alertResolve; _alertResolve = null; r(); }
  }

  // ---------- 消息提醒：铃声 + 托盘闪烁（纯前端，免重装） ----------
  let notifyEnabled = true;
  let soundEnabled = true;
  let audioCtx = null;
  try { const v = localStorage.getItem('chat_notify_enabled'); if (v !== null) notifyEnabled = v !== '0'; } catch (e) {}
  try { const v = localStorage.getItem('chat_sound_enabled'); if (v !== null) soundEnabled = v !== '0'; } catch (e) {}

  function ensureAudio() {
    if (audioCtx) return audioCtx;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    } catch (e) {}
    return audioCtx;
  }
  // Web Audio 合成"叮咚"双音，无需音频文件
  function playNotifySound() {
    if (!soundEnabled) return;
    const ctx = ensureAudio(); if (!ctx) return;
    try { if (ctx.state === 'suspended') ctx.resume(); } catch (e) {}
    const now = ctx.currentTime;
    [[880, 0, 0.13], [1174.66, 0.15, 0.28]].forEach(([freq, delay, dur]) => {
      try {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine'; osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, now + delay);
        gain.gain.exponentialRampToValueAtTime(0.18, now + delay + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + delay + dur);
        osc.connect(gain); gain.connect(ctx.destination);
        osc.start(now + delay); osc.stop(now + delay + dur + 0.02);
      } catch (e) {}
    });
  }
  function requestNotifyPermission() {
    // 桌面客户端走原生通知（window.api.nativeNotify），无需网页权限，直接跳过
    if (window.api && window.api.hasNativeNotify) return;
    if (!('Notification' in window)) return;
    if (Notification.permission === 'default') {
      try { const r = Notification.requestPermission(); if (r && r.then) r.then(() => refreshNotifyUI()); } catch (e) { Notification.requestPermission(); }
    }
  }
  function fireNotification(msg, s, title) {
    if (!notifyEnabled) return;
    if (isMuted(s.key)) return; // 该会话设置了消息免打扰
    // 只提醒"别人发来的"，自己发的（服务端回推）不提醒
    if (msg.fromUser && me && msg.fromUser === me.username) return;
    if (msg.recalled) return;
    // 当前正在看的会话，且窗口可见 → 不打扰
    if (s.key === current && !document.hidden && document.hasFocus && document.hasFocus()) return;
    // 桌面客户端（微信式）：不弹系统通知，不显示消息内容——只响铃，并靠托盘图标闪烁 + 未读条数提醒；
    // 用户点托盘图标打开窗口、进入对应会话后才看到消息内容。未读数同步由 updateRailBadges() 负责。
    if (window.api && window.api.hasNativeNotify) {
      playNotifySound();
      return;
    }
    // 网页版没有托盘，仍用网页通知提醒（同样不泄露消息内容）
    if ('Notification' in window && Notification.permission === 'granted') {
      const from = msg.from || msg.fromUser || '同事';
      const content = msg.type === 'group' ? from + ' 在群聊发来一条新消息'
        : msg.type === 'public' ? from + ' 在公共频道发来一条新消息'
        : '发来一条新消息';
      try {
        const n = new Notification(title, { body: content, tag: 'changlian-chat-' + s.key, icon: location.origin + '/favicon.ico' });
        n.onclick = () => { try { window.focus(); } catch (e) {} switchSession(s.key); n.close(); };
        setTimeout(() => { try { n.close(); } catch (e) {} }, 8000);
      } catch (e) {}
    }
    playNotifySound();
  }

  // ---------- 消息收发 ----------
  function receiveMessage(msg) {
    if (msg.fileId) dropTransfer(msg.fileId); // 正式文件消息到达 → 进度条换成文件卡片
    let peer;
    if (msg.type === 'public') peer = '';
    else if (msg.type === 'group') peer = msg.groupId;
    else peer = msg.fromUser === me.username ? msg.toUser : msg.fromUser;
    const title = msg.type === 'public' ? '公共频道' : (msg.type === 'group' ? (msg.groupName || peer) : (msg.fromUser === me.username ? peer : (msg.from || peer)));
    const s = getSession(msg.type, peer, title);
    // 对方又发消息 → 被删除的会话自动重新出现（与微信一致）
    if (!msg.mine && isHiddenSession(s.key)) unhideSession(s.key);
    // 同一 id 的消息不重复入列（多连接/回推等情况下可能收到两次）
    if (msg.id && s.messages.some((x) => x.id === msg.id)) return;
    s.messages.push(msg);
    const mention = !msg.mine && msg.text && msg.text.indexOf('@' + me.name) >= 0;
    // 只有「窗口可见 且 正在看这个会话」才算已读；藏在托盘时即使 current 是这个会话也要计未读
    const isViewing = (s.key === current) && windowVisible && !document.hidden;
    const fromOther = !msg.mine && msg.fromUser !== me.username;
    if (!isViewing) { s.unread += 1; if (mention) s.unreadMention += 1; }
    // 他人消息记下会话：点开窗口时自动跳到这里，确保立刻看到内容（自己发的不跳）
    if (fromOther && !isViewing) lastIncomingKey = s.key;
    if (isViewing && msg.type === 'private' && msg.fromUser !== me.username) scheduleRead(msg.id);
    // 先把未读数推给托盘（IPC 很轻），再做界面重绘；避免界面渲染慢造成提醒延迟
    updateRailBadges();
    renderSessions();
    if (isViewing) renderMessages(msg.id ? { focusId: msg.id } : { bottom: true });
    fireNotification(msg, s, title);
  }
  function markRecalled(id) {
    Object.values(sessions).forEach((s) => { const m = s.messages.find((x) => x.id === id); if (m) m.recalled = true; });
    if (current) renderMessages();
  }
  function markRead(ids, by) {
    const set = new Set(ids);
    Object.values(sessions).forEach((s) => s.messages.forEach((m) => { if (set.has(m.id)) { m._readBy = m._readBy || []; if (m._readBy.indexOf(by) < 0) m._readBy.push(by); } }));
    if (current) renderMessages();
  }
  // 文件下载回执：对方下载完成后，自己发出的文件卡片旁显示「已下载」
  function markDownloaded(ids, by) {
    const set = new Set(ids || []);
    Object.values(sessions).forEach((s) => s.messages.forEach((m) => {
      if (set.has(m.id)) { m._downloadedBy = m._downloadedBy || []; if (m._downloadedBy.indexOf(by) < 0) m._downloadedBy.push(by); }
    }));
    if (current) renderMessages();
  }
  // 接收方下载完成时调用：把自己对这条文件消息的下载上报给服务端（对方 sender 会看到「已下载」）
  function reportFileDownloaded(msg) {
    if (!msg || !msg.id || !ws || ws.readyState !== 1) return;
    try { ws.send(JSON.stringify({ type: 'file_downloaded', ids: [msg.id] })); } catch (e) {}
  }

  // ---------- 渲染会话/在线 ----------
  // 侧栏搜索框：按当前 tab 过滤会话 / 群聊 / 通讯录（保留原有顺序）
  function sideQuery() { const el = $('sideSearch'); return el ? el.value.trim().toLowerCase() : ''; }
  function matchQuery(text) { const q = sideQuery(); return !q || String(text || '').toLowerCase().indexOf(q) >= 0; }
  function renderSideEmpty(list, text) {
    if (list.children.length) return;
    const li = document.createElement('li'); li.className = 'side-empty'; li.textContent = text || '没有匹配的结果';
    list.appendChild(li);
  }

  function renderSessions() {
    sessionList.innerHTML = '';
    const privates = sortedSessions(Object.values(sessions).filter((s) =>
      s.type === 'private' && s.peer !== 'admin' && !isHiddenSession(s.key) && matchQuery(s.name))); // 管理员会话不在列表显示（历史消息仍在服务端）
    const pub = sessions['public'];
    // 置顶的会话排前面（公共频道始终在最前，除非有置顶私聊）
    const pinned = privates.filter((s) => isPinned(s.key));
    const normal = privates.filter((s) => !isPinned(s.key));
    if (pub && matchQuery(pub.name) && !isPinned('public')) sessionList.appendChild(sessionNode(pub));
    pinned.forEach((s) => sessionList.appendChild(sessionNode(s)));
    if (pub && matchQuery(pub.name) && isPinned('public')) sessionList.appendChild(sessionNode(pub));
    // 置顶区与普通区之间加分隔线，让置顶效果一眼可见
    if (pinned.length && normal.length) {
      const sep = document.createElement('li'); sep.className = 'session-sep pinned-sep'; sep.textContent = '其他会话';
      sessionList.appendChild(sep);
    }
    normal.forEach((s) => sessionList.appendChild(sessionNode(s)));
    renderSideEmpty(sessionList, '没有匹配的会话');
    renderGroups(); // 群聊从「会话」中拆出，单独在群聊栏显示
  }
  function sessionNode(s) {
    const li = document.createElement('li');
    li.className = 'session-item' + (s.key === current ? ' active' : '') + (s.type === 'public' ? ' public-item' : '') + (isPinned(s.key) ? ' pinned-item' : '');
    const av = document.createElement('span'); av.className = 'avatar';
    av.textContent = s.name.slice(0, 1); av.style.background = s.type === 'public' ? PUBLIC_AVATAR_BG : s.type === 'group' ? '#9b59b6' : nameColor(s.name);
    const txt = document.createElement('span'); txt.textContent = s.name;
    li.appendChild(av); li.appendChild(txt);
    // 置顶标识：图钉 + 淡色，让"已置顶"一眼可见（会话少时排序变化不明显，必须有静态标识）
    if (isPinned(s.key)) {
      const pin = document.createElement('span');
      pin.className = 'pin-mark'; pin.textContent = '📌';
      pin.title = '已置顶：固定在列表顶部';
      li.appendChild(pin);
    }
    if (s.type === 'public') { const tag = document.createElement('span'); tag.className = 'pub-tag'; tag.textContent = '全员'; li.appendChild(tag); }
    // 免打扰标识：让"这个会话不响铃"一眼可见，避免误以为全局提示音坏了
    if (typeof isMuted === 'function' && isMuted(s.key)) {
      const mute = document.createElement('span');
      mute.className = 'mute-mark'; mute.textContent = '🔕';
      mute.title = '该会话已开启消息免打扰：来消息只闪托盘、不响铃。点会话 → 右上角详情可关闭。';
      li.appendChild(mute);
    }
    if (s.unreadMention > 0) { const b = document.createElement('span'); b.className = 'badge mention'; b.textContent = '@'; li.appendChild(b); }
    else if (s.unread > 0) { const b = document.createElement('span'); b.className = 'badge'; b.textContent = s.unread; li.appendChild(b); }
    li.onclick = () => switchSession(s.key);
    li.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); openSessionCtxMenu(e, s); };
    return li;
  }
  function renderOnline(users) {
    // 在线同事已整合进组织架构：这里只记录一份，然后刷新组织架构让绿点/在线数实时更新
    lastOnline = users || [];
    renderPresence(); // 聊天标题栏在线状态实时刷新
    if (document.getElementById('tab-contact') && !document.getElementById('tab-contact').classList.contains('hidden')) renderOrg();
  }
  // 聊天标题栏的在线状态徽标：私聊显示对方在线/离线，群聊显示在线人数，公共频道隐藏
  function renderPresence() {
    if (!chatPresence) return;
    const s = sessions[current];
    if (!s || s.type === 'public') { chatPresence.classList.add('hidden'); return; }
    chatPresence.classList.remove('hidden');
    if (s.type === 'private') {
      const on = lastOnline.find((x) => x.username === s.peer);
      chatPresence.classList.toggle('online', !!on);
      chatPresence.innerHTML = '<span class="pd"></span><span>' + (on ? '在线' : '离线') + '</span>';
    } else if (s.type === 'group') {
      // 群聊：统计当前群里有多少成员在线（包含自己，与「群聊 · N 人」口径一致）
      // 服务端 online 列表包含当前连接的自己；两人群两个人都在线时应显示「2 人在线」。
      const members = Array.isArray(s.members) ? s.members : [];
      let n = 0;
      members.forEach((u) => {
        const who = typeof u === 'string' ? u : (u.username || u.name);
        if (who && lastOnline.some((x) => x.username === who || x.name === who)) n++;
      });
      chatPresence.classList.toggle('online', n > 0);
      chatPresence.innerHTML = '<span class="pd"></span><span>' + n + ' 人在线</span>';
    }
  }

  // ---------- 组织架构 ----------
  function renderOrg() {
    api('/api/org').then((res) => {
      if (!res.ok) return;
      const data = res.data;
      orgCache = data;
      const genderChanged = applyGender(data);
      if (genderChanged) { try { renderSessions(); renderMessages(); } catch (e) {} }
      orgCompany.textContent = data.company || '';
      orgList.innerHTML = '';
      let totalOnline = 0, totalMembers = 0;
      // 部门顺序保持服务端原有排序，不按在线人数重排；统计显示「在线/总数」
      data.departments.forEach((d) => {
        // 只隐藏管理员账号，部门结构保持原样（空部门也照常显示）
        const noAdmin = (d.members || []).filter((m) => m.username !== 'admin' && m.role !== 'admin');
        const deptHit = matchQuery(d.name);
        const members = deptHit ? noAdmin : noAdmin.filter((m) => matchQuery(m.name) || matchQuery(m.username));
        if (sideQuery() && !members.length) return; // 仅在搜索状态下隐藏无匹配的部门
        const onCount = members.filter((m) => m.online).length;
        totalOnline += onCount; totalMembers += members.length;
        const wrap = document.createElement('div'); wrap.className = 'org-dept';
        const head = document.createElement('div'); head.className = 'org-dept-head';
        // 默认折叠；搜索时命中部门自动展开；展开状态记到 localStorage 下次保持
        const expandedSet = (() => { try { return new Set(JSON.parse(localStorage.getItem('chat_org_expanded') || '[]')); } catch (e) { return new Set(); } })();
        let expanded = sideQuery() ? true : expandedSet.has(d.name);
        const tgl = document.createElement('span'); tgl.className = 'org-toggle'; tgl.textContent = expanded ? '▾' : '▸';
        const nm = document.createElement('span'); nm.className = 'org-dept-name'; nm.textContent = d.name;
        const cnt = document.createElement('span'); cnt.className = 'org-count';
        cnt.textContent = onCount ? (onCount + '/' + members.length) : String(members.length);
        if (onCount) cnt.classList.add('has-online');
        head.appendChild(tgl); head.appendChild(nm); head.appendChild(cnt);
        const ul = document.createElement('ul'); ul.className = 'org-members' + (expanded ? '' : ' hidden');
        members.forEach((m) => {
          const li = document.createElement('li'); li.className = 'org-member' + (m.online ? ' online' : ' offline');
          const dot = document.createElement('span'); dot.className = 'dot' + (m.online ? '' : ' off');
          const av = document.createElement('span'); av.className = 'avatar'; av.style.width = '22px'; av.style.height = '22px'; av.style.fontSize = '11px';
          av.style.background = nameColor(m.name);
          av.textContent = m.name.slice(0, 1);
          const tx = document.createElement('span'); tx.textContent = m.name; // 性别只用头像颜色区分，名字后不再加 ♀/♂
          li.appendChild(dot); li.appendChild(av); li.appendChild(tx);
          if (m.username !== me.username) li.onclick = () => openPrivate(m.username, m.name);
          else { li.style.cursor = 'default'; li.style.opacity = '.6'; }
          ul.appendChild(li);
        });
        head.onclick = () => {
          expanded = ul.classList.toggle('hidden') === false;
          tgl.textContent = expanded ? '▾' : '▸';
          const set = (() => { try { return new Set(JSON.parse(localStorage.getItem('chat_org_expanded') || '[]')); } catch (e) { return new Set(); } })();
          if (expanded) set.add(d.name); else set.delete(d.name);
          try { localStorage.setItem('chat_org_expanded', JSON.stringify([...set])); } catch (e) {}
        };
        wrap.appendChild(head); wrap.appendChild(ul);
        orgList.appendChild(wrap);
      });
      renderSideEmpty(orgList, '没有匹配的同事');
      const sum = $('orgOnlineSummary');
      if (sum) sum.textContent = '· 在线 ' + totalOnline + '/' + totalMembers + ' 人';
    }).catch(() => {});
  }

  // ---------- 群聊 ----------
  function loadMyGroups() {
    return api('/api/groups').then((res) => {
      if (!res.ok) return;
      (res.data || []).forEach((g) => {
        const s = getSession('group', g.id, g.name);
        s.members = g.members; s.owner = g.owner; s.announcement = g.announcement || '';
        const m = gm(g.id);
        if (!m.name && g.name) s.name = g.name;
        if (g.announcement && m.announcement !== g.announcement) { m.announcement = g.announcement; saveGm(); }
      });
      renderGroups();
      refreshChatSub();          // 标题栏群人数跟随成员变化
      refreshGroupInfoPanel();   // 群详情开着时同步刷新成员列表（否则要关掉再打开才看得到）
    }).catch(() => {});
  }
  // 群详情面板开着 → 用最新 session 数据重绘（成员增删、群主变化即时可见）
  function refreshGroupInfoPanel() {
    if (!giSession) return;
    const s = sessions[giSession.key] || giSession;
    giSession = s;
    const modal = $('groupInfoModal');
    if (!modal || modal.classList.contains('hidden')) return;
    renderGroupInfo();
  }
  // 成员姓名：优先在线列表，其次组织架构，最后回退账号名（离线成员也能显示中文姓名）
  function memberName(username) {
    if (!username) return '';
    const on = lastOnline.find((x) => x.username === username);
    if (on && on.name) return on.name;
    if (orgCache && orgCache.departments) {
      for (const d of orgCache.departments) {
        const hit = (d.members || []).find((m) => m.username === username);
        if (hit && hit.name) return hit.name;
      }
    }
    return username;
  }
  // ---------- 传输记录中心 ----------
  function fmtSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }
  function fmtTime(ts) {
    const d = new Date(Number(ts) || 0);
    if (!ts) return '';
    const pad = (x) => String(x).padStart(2, '0');
    const today = new Date();
    const sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    if (sameDay) return pad(d.getHours()) + ':' + pad(d.getMinutes());
    return (d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  const TR_STATUS_TEXT = { done: '已完成', delivered: '已送达', sent: '已发送', recalled: '已撤回' };
  const TR_VIA_TEXT = { p2p: '点对点直连', relay: '服务器中转' };

  async function loadTransfers(force) {
    if (transfersLoaded && !force) { renderTransfers(); return; }
    try {
      const res = await api('/api/transfers');
      if (res && res.ok && res.data) {
        transferCache = Array.isArray(res.data.transfers) ? res.data.transfers : [];
      } else {
        transferCache = [];
      }
      transfersLoaded = true;
    } catch (e) {
      transferCache = [];
      transfersLoaded = true;
    }
    renderTransfers();
  }

  function renderTransfers() {
    const ul = $('transferList'); if (!ul) return;
    ul.innerHTML = '';
    const q = sideQuery();
    const st = ($('trFilterStatus') || {}).value || '';
    const via = ($('trFilterVia') || {}).value || '';
    const mine = (me && me.username) || '';
    const list = transferCache.filter((t) => {
      if (st && t.status !== st) return false;
      if (via && t.via !== via) return false;
      if (!q) return true;
      const hay = [t.name, t.from, t.to, t.type === 'group' ? '群聊' : '私聊'].join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });

    // 顶部汇总
    const sum = $('trSummary');
    if (sum) {
      const total = transferCache.length;
      let bytes = 0, done = 0;
      transferCache.forEach((t) => { bytes += Number(t.size) || 0; if (t.status === 'done') done++; });
      const scopeTxt = (transferCache && transferCache.length && total) ? '' : '';
      sum.innerHTML = '共 <b>' + total + '</b> 条传输 · 累计 <b>' + fmtSize(bytes) + '</b> · 已完成 <b>' + done + '</b> 条';
    }

    const empty = $('trEmpty');
    if (empty) empty.classList.toggle('hidden', list.length > 0);

    list.forEach((t) => {
      const li = document.createElement('li');
      li.className = 'tr-item';
      li.title = '点击定位到这条聊天记录';

      const head = document.createElement('div');
      head.className = 'tr-item-head';
      const mineSent = (mine && t.from === mine);
      const who = document.createElement('span');
      who.className = 'tr-who';
      who.textContent = mineSent ? ('我 → ' + (t.to || '群聊')) : ((t.from || '?') + ' → ' + (mine ? '我' : (t.to || '?')));
      const arrow = document.createElement('span'); arrow.className = 'tr-arrow'; arrow.textContent = '·';
      const typ = document.createElement('span'); typ.textContent = t.type === 'group' ? '群聊' : '私聊';
      const time = document.createElement('span'); time.className = 'tr-time'; time.textContent = fmtTime(t.ts);
      head.appendChild(who); head.appendChild(arrow); head.appendChild(typ); head.appendChild(time);

      const name = document.createElement('div');
      name.className = 'tr-item-name';
      if (t.isFolder) {
        const fi = document.createElement('span'); fi.className = 'tr-folder'; fi.textContent = '📁';
        name.appendChild(fi);
      }
      name.appendChild(document.createTextNode(t.name || '未命名文件'));

      const meta = document.createElement('div');
      meta.className = 'tr-item-meta';
      const sz = document.createElement('span'); sz.textContent = fmtSize(t.size);
      if (t.fileCount > 1) { const fc = document.createElement('span'); fc.textContent = t.fileCount + ' 个文件'; meta.appendChild(fc); }
      const stg = document.createElement('span'); stg.className = 'tr-tag ' + (t.status || 'sent'); stg.textContent = TR_STATUS_TEXT[t.status] || '已发送';
      const vg = document.createElement('span'); vg.className = 'tr-tag via'; vg.textContent = TR_VIA_TEXT[t.via] || '服务器中转';
      meta.appendChild(sz); meta.appendChild(stg); meta.appendChild(vg);

      li.appendChild(head); li.appendChild(name); li.appendChild(meta);
      li.onclick = () => jumpToTransfer(t);
      ul.appendChild(li);
    });
  }

  // 点击传输记录 → 跳回对应会话并定位到那条消息
  function jumpToTransfer(t) {
    // 优先用服务端算好的 sessionKey（public / group:<id> / private:<用户名>），
    // 不再靠 from/to 猜——旧代码用未定义的 mine 变量 + 错误的下划线分隔符，导致点击无反应。
    const myName = (me && me.username) || '';
    let key = t.sessionKey;
    if (!key) { // 兼容旧服务端（没返回 sessionKey）：按 type + 对方名现算
      if (t.type === 'public') key = 'public';
      else {
        const peer = (myName && t.from === myName) ? t.to : t.from;
        if (!peer) { toast('找不到对应的会话'); return; }
        key = sessionKey(t.type === 'group' ? 'group' : 'private', t.type === 'group' ? (t.groupId || peer) : peer);
      }
    }
    const tab = (t.type === 'public') ? 'chat' : (t.type === 'group' ? 'group' : 'chat');
    switchTab(tab);
    switchSession(key); // switchSession 自带兜底：会话不存在会自动补建
    setTimeout(() => {
      const el = document.querySelector('#messages [data-id="' + (window.CSS && CSS.escape ? CSS.escape(t.id) : t.id) + '"]');
      if (el && el.scrollIntoView) { el.scrollIntoView({ block: 'center' }); el.classList.add('tr-flash'); setTimeout(() => el.classList.remove('tr-flash'), 1600); }
      else toast('已打开会话，该条消息不在已加载的记录中');
    }, 300);
  }

  function renderGroups() {
    const gl = $('groupList'); if (!gl) return;
    gl.innerHTML = '';
    const allGroups = Object.values(sessions).filter((s) => s.type === 'group' && !isHiddenSession(s.key) && matchQuery(displayGroupName(s)));
    const folded = allGroups.filter((s) => gm(s.peer).fold);
    const normal = allGroups.filter((s) => !gm(s.peer).fold);
    if (folded.length) {
      const sep = document.createElement('li'); sep.className = 'session-sep';
      sep.textContent = '折叠的群聊（' + folded.length + '）';
      gl.appendChild(sep);
    }
    sortedSessions(normal).concat(sortedSessions(folded)).forEach((s) => {
      if (s.type !== 'group') return;
      const li = document.createElement('li'); li.className = 'session-item' + (s.key === current ? ' active' : '') + (isPinned(s.key) ? ' pinned-item' : '');
      const gname = displayGroupName(s);
      const av = document.createElement('span'); av.className = 'avatar'; av.textContent = (gname || '群').slice(0, 1); av.style.background = '#9b59b6';
      const txt = document.createElement('span'); txt.textContent = gname;
      li.appendChild(av); li.appendChild(txt);
      if (isPinned(s.key)) {
        const pin = document.createElement('span');
        pin.className = 'pin-mark'; pin.textContent = '📌';
        pin.title = '已置顶：固定在列表顶部';
        li.appendChild(pin);
      }
      if (s.unreadMention > 0) { const b = document.createElement('span'); b.className = 'badge mention'; b.textContent = '@'; li.appendChild(b); }
      else if (s.unread > 0) { const b = document.createElement('span'); b.className = 'badge'; b.textContent = s.unread; li.appendChild(b); }
      li.onclick = () => switchSession(s.key);
      li.oncontextmenu = (e) => { e.preventDefault(); e.stopPropagation(); openSessionCtxMenu(e, s); };
      gl.appendChild(li);
    });
    renderSideEmpty(gl, '没有匹配的群聊');
    updateRailBadges();
  }

  // ---------- 微信式三栏导航：会话 / 群聊 / 通讯录 / 传输记录 ----------
  const TAB_TITLES = { chat: '会话', group: '群聊', contact: '通讯录', transfer: '传输记录' };
  let currentTab = 'chat';
  function switchTab(tab) {
    if (!TAB_TITLES[tab]) tab = 'chat';
    currentTab = tab;
    document.querySelectorAll('.rail-btn[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    ['chat', 'group', 'contact', 'transfer'].forEach((t) => { const el = $('tab-' + t); if (el) el.classList.toggle('hidden', t !== tab); });
    if ($('sideTitle')) $('sideTitle').textContent = TAB_TITLES[tab];
    if ($('newPrivateBtn')) $('newPrivateBtn').classList.toggle('hidden', tab !== 'chat');
    if ($('newGroupBtn')) $('newGroupBtn').classList.toggle('hidden', tab !== 'group');
    // 切换 tab 时清空搜索（避免上一个 tab 的关键词把新列表过滤空）
    const searchEl = $('sideSearch');
    if (searchEl) searchEl.value = '';
    const clearBtn = $('sideSearchClear');
    if (clearBtn) clearBtn.classList.add('hidden');
    if (searchEl) {
      searchEl.placeholder = tab === 'contact' ? '搜索部门、同事'
        : tab === 'group' ? '搜索群聊'
        : tab === 'transfer' ? '搜索文件、发送人、接收人'
        : '搜索会话、群聊、同事';
    }
    try { localStorage.setItem('chat_side_tab', tab); } catch (e) {}
    if (tab === 'contact') renderOrg(); // 切到通讯录时刷新在线状态
    else if (tab === 'group') renderGroups();
    else if (tab === 'transfer') loadTransfers();
    else renderSessions();
    // 右侧聊天区跟随左侧切换：会话 tab → 公共频道/私聊；群聊 tab → 某个群；
    // 通讯录没有对应会话，保留当前聊天不动（与微信一致，点同事头像再发起私聊）。
    // 注意：createGroup()/openPrivate()/通知跳转都是先 switchTab 再 switchSession，
    // 这里只做"兜底跟随"，随后显式 switchSession 会覆盖，不会切错。
    if (tab !== 'contact' && me && current) {
      const cur = sessions[current];
      const typeOk = cur && (tab === 'group' ? cur.type === 'group' : cur.type !== 'group');
      if (!typeOk) {
        const pool = Object.values(sessions).filter((s) => tab === 'group' ? s.type === 'group' : s.type !== 'group');
        const pick = pool.find((s) => s.unread) || pool[0];
        if (pick) switchSession(pick.key);
        else if (tab === 'chat') switchSession('public');
      }
    }
    if (window.innerWidth <= 768 && sidebar) sidebar.classList.add('open');
  }
  function setRailBadge(id, count, mention) {
    const el = $(id); if (!el) return;
    if (count > 0) {
      el.textContent = count > 99 ? '99+' : String(count);
      el.classList.remove('hidden');
      el.classList.toggle('mention', !!mention);
    } else { el.textContent = ''; el.classList.add('hidden'); }
  }
  function updateRailBadges() {
    let chatN = 0, chatM = false, groupN = 0, groupM = false, total = 0;
    Object.values(sessions).forEach((s) => {
      // 关键：不能再排除 current。窗口藏到托盘后，来的消息仍然落在 current 会话上，
      // 若在这里过滤掉，托盘永远收到 0，表现为「只有声音、图标不闪」。
      // 是否算未读已在 receiveMessage() 里按窗口可见性判断过，这里只做汇总。
      if (!s.unread) return;
      total += s.unread;
      if (s.type === 'group') { groupN += s.unread; if (s.unreadMention) groupM = true; }
      else { chatN += s.unread; if (s.unreadMention) chatM = true; }
    });
    setRailBadge('railBadgeChat', chatN, chatM);
    setRailBadge('railBadgeGroup', groupN, groupM);
    // 同步未读数到托盘：图标闪烁 + 悬停显示条数
    if (window.api && window.api.setTrayUnread) {
      try { window.api.setTrayUnread(total); } catch (e) {}
    }
  }
  document.querySelectorAll('.rail-btn[data-tab]').forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });
  try { switchTab(localStorage.getItem('chat_side_tab') || 'chat'); } catch (e) { switchTab('chat'); }

  function openGroupModal() {
    // 桌面客户端：打开独立原生窗口，能拖到主程序外、自由缩放；成员按组织结构目录树展示。
    if (window.api && window.api.openGroupWindow) {
      try { window.api.openGroupWindow(); return; } catch (e) {}
    }
    // 网页版降级：没有原生窗口能力时仍用就地弹窗，但成员同样按部门目录分组。
    const m = $('groupModal'); if (!m) return;
    const nameInput = $('groupNameInput');
    nameInput.value = '';
    $('groupNameErr').classList.add('hidden');
    const list = $('groupMemberList'); list.innerHTML = '';
    api('/api/org').then((res) => {
      if (!res.ok) return;
      (res.data.departments || []).forEach((d) => {
        const people = (d.members || []).filter((mm) => mm.username !== me.username);
        if (!people.length) return;
        const head = document.createElement('div'); head.className = 'member-group-head';
        head.textContent = '📁 ' + (d.name || '未分组') + '（' + people.length + ' 人）';
        list.appendChild(head);
        people.forEach((u) => {
          const lab = document.createElement('label'); lab.className = 'member-check';
          const cb = document.createElement('input'); cb.type = 'checkbox'; cb.value = u.username;
          const tx = document.createElement('span'); tx.textContent = u.name;
          lab.appendChild(cb); lab.appendChild(tx); list.appendChild(lab);
        });
      });
    }).catch(() => {});
    m.classList.remove('hidden');
    // 打开后立刻把焦点给名称输入框：部分同事机器上窗口未获得系统焦点时，
    // 首次点击输入框会只激活窗口而不落焦点，表现为「群聊名称打不了字」。
    // 这里只做一次纯 focus（不 blur、不改 disabled、不做延迟），不会打断中文输入法。
    try { if (window.api && window.api.focusWindow) window.api.focusWindow(); } catch (e) {}
    try { nameInput.focus(); } catch (e) {}
  }
  function closeGroupModal() { const m = $('groupModal'); if (m) m.classList.add('hidden'); }

  // 传输记录：状态/通道筛选器
  ['trFilterStatus', 'trFilterVia'].forEach((id) => {
    const el = $(id);
    if (el) el.addEventListener('change', renderTransfers);
  });
  function createGroup() {
    const nameInput = $('groupNameInput');
    const name = nameInput.value.trim();
    if (!name) {
      // 不用原生 alert：原生弹窗会夺走窗口焦点，关闭后输入框看着有焦点却打不出字
      $('groupNameErr').classList.remove('hidden');
      try { nameInput.focus(); } catch (e) {}
      return;
    }
    $('groupNameErr').classList.add('hidden');
    const cbs = $('groupMemberList').querySelectorAll('input[type=checkbox]:checked');
    const members = Array.from(cbs).map((c) => c.value);
    api('/api/groups', { method: 'POST', body: JSON.stringify({ name, members }) }).then((res) => {
      if (!res.ok) { toast((res.data && res.data.error) || '创建失败'); return; }
      closeGroupModal();
      activateCreatedGroup(res.data.group);
    }).catch(() => toast('创建失败'));
  }
  // 创建成功后主窗口进入新群：独立原生窗口通过 IPC 调这里，ws group_created 也走这里（幂等）
  function activateCreatedGroup(g) {
    if (!g || !g.id) return;
    const s = getSession('group', g.id, g.name || '群聊');
    if (Array.isArray(g.members)) s.members = g.members;
    if (g.owner) s.owner = g.owner;
    if (g.announcement) s.announcement = g.announcement;
    renderGroups();
    switchTab('group');
    switchSession(s.key);
    renderPresence();
  }
  if (window.api && window.api.onGroupCreated) {
    window.api.onGroupCreated((g) => activateCreatedGroup(g));
  }
  if ($('newGroupBtn')) $('newGroupBtn').onclick = openGroupModal;
  if ($('groupClose')) $('groupClose').onclick = closeGroupModal;
  if ($('groupCreateBtn')) $('groupCreateBtn').onclick = createGroup;
  // 输入名称时清掉红字提示
  if ($('groupNameInput')) $('groupNameInput').addEventListener('input', () => $('groupNameErr').classList.add('hidden'));
  // 兜底：某些机器上窗口刚获得系统焦点时，第一次点输入框只是激活窗口而不落焦点，
  // 再点一次才进入编辑（表现为"要点好几下才打得出字"）。这里在按下时强制落一次焦点。
  if ($('groupNameInput')) $('groupNameInput').addEventListener('pointerdown', () => {
    setTimeout(() => { try { if (document.activeElement !== $('groupNameInput')) $('groupNameInput').focus(); } catch (e) {} }, 0);
  });
  // 兜底二：弹窗开着时若焦点掉到 body（各机器上焦点行为不一致），
  // 用户敲的按键会"消失"。此时把按键接回名称输入框。
  if ($('groupModal')) $('groupModal').addEventListener('keydown', (e) => {
    const a = document.activeElement;
    const tag = a && a.tagName ? a.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea') return;
    if (a && $('groupModal').contains(a)) return;
    try { $('groupNameInput').focus(); } catch (err) {}
  }, true);

  function switchSession(key) {
    let s = sessions[key];
    if (!s) { // 兜底：即使调用方只传 key，也自动补建会话，避免 s.type 抛错导致点击无反应
      if (key.indexOf('private:') === 0) s = getSession('private', key.slice(8), key.slice(8));
      else if (key.indexOf('group:') === 0) s = getSession('group', key.slice(6), key.slice(6));
      else s = getSession('public', '', '公共频道');
    }
    current = key;
    stopScrollPin(); // 切换会话时丢掉上一个会话的补滚任务
    if (typeof renderPending === 'function') renderPending(); // 只显示当前会话的待发附件
    s.unread = 0; s.unreadMention = 0;
    if (s.type === 'public') { chatTitle.textContent = '公共频道'; chatSub.textContent = '全员可见'; }
    else if (s.type === 'group') { chatTitle.textContent = s.name; chatSub.textContent = sessionSub(s); }
    else { chatTitle.textContent = '私聊 · ' + s.name; chatSub.textContent = '仅你与对方可见'; }
    renderPresence(); // 切换会话时刷新在线状态
    renderSessions();
    if (s.type === 'public') applyComposerPermission();
    else restoreComposer();
    if (s && !s.loaded) loadHistory(s); else renderMessages({ bottom: true });
    sidebar.classList.remove('open');
  }
  // 公共频道禁言：根据当前账号权限禁用/恢复发送框与附件工具
  let composerLocked = false;
  function applyComposerPermission() {
    const s = sessions[current];
    const locked = !!(s && s.type === 'public' && me && !publicCanPost);
    composerLocked = locked;
    try {
      msgInput.disabled = locked;
      sendBtn.disabled = locked;
      const hint = locked ? '公共频道已开启全员禁言，仅指定人员可发言' : '';
      msgInput.placeholder = locked ? hint : '输入消息，Enter 发送…';
      $('composerHint').textContent = hint;
      $('composerHint').classList.toggle('hidden', !locked);
      document.querySelectorAll('.composer-tools .tool-btn').forEach((b) => { b.style.opacity = locked ? '0.4' : ''; b.style.pointerEvents = locked ? 'none' : ''; });
    } catch (e) {}
  }
  function restoreComposer() {
    if (!composerLocked) return;
    composerLocked = false;
    try {
      msgInput.disabled = false; sendBtn.disabled = false;
      msgInput.placeholder = '输入消息，Enter 发送…';
      $('composerHint').textContent = ''; $('composerHint').classList.add('hidden');
      document.querySelectorAll('.composer-tools .tool-btn').forEach((b) => { b.style.opacity = ''; b.style.pointerEvents = ''; });
    } catch (e) {}
  }
  // 拉取当前账号公共频道发言权限，并刷新发送框状态
  function loadPublicPermission() {
    if (!token) return;
    api('/api/public-permission').then((res) => {
      if (!res.ok || !res.data) return;
      publicCanPost = !!res.data.canPost;
      publicMuted = !!res.data.muted;
      applyComposerPermission();
    }).catch(() => {});
  }
  function loadHistory(s) {
    let url = '/api/history?type=' + s.type;
    if (s.type === 'private') url += '&me=' + encodeURIComponent(me.username) + '&with=' + encodeURIComponent(s.peer);
    else if (s.type === 'group') url += '&groupId=' + encodeURIComponent(s.peer);
    api(url).then((res) => {
      if (res.ok) {
        // 只显示「清空水位线」之后的新消息：重开软件不会让已清空的记录复活
        const mark = clearMark(s.key);
        const list = Array.isArray(res.data) ? res.data : [];
        s.messages = mark ? list.filter((m) => !m.ts || Number(m.ts) > mark) : list;
        s.loaded = true;
        if (s.type === 'private') s.messages.forEach((m) => { if (m.fromUser !== me.username) scheduleRead(m.id); });
        if (s.key === current) renderMessages({ bottom: true });
      }
      else s.loaded = true;
    }).catch(() => { s.loaded = true; });
  }

  function renderMessages(opts) {
    const s = sessions[current];
    const prevTop = messagesEl.scrollTop;
    const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 140;
    if (s) { // 清理中断残留的进度气泡（5 分钟无更新）
      const before = s.messages.length;
      s.messages = s.messages.filter((m) => !m._transfer || Date.now() - m._updated < 5 * 60 * 1000);
      if (s.messages.length !== before) {
        const alive = new Set(s.messages);
        transfers.forEach((m, k) => { if (!alive.has(m)) transfers.delete(k); });
      }
    }
    messagesEl.innerHTML = '';
    if (!s) { stopScrollPin(); return; }
    s.messages.forEach((m) => messagesEl.appendChild(messageNode(m)));
    if (opts && opts.focusId) pinScrollTo(opts.focusId);
    else if (nearBottom || (opts && opts.bottom)) pinScrollTo('');
    else { stopScrollPin(); messagesEl.scrollTop = Math.min(prevTop, messagesEl.scrollHeight); }
  }
  function messageNode(m) {
    if (m._transfer) return transferNode(m);
    if (m.recalled) {
      const d = document.createElement('div'); d.className = 'recalled';
      d.textContent = (m.fromUser === me.username ? '你' : m.from) + ' 撤回了一条消息';
      return d;
    }
    const mine = m.fromUser === me.username;
    const mention = !mine && m.text && m.text.indexOf('@' + me.name) >= 0;
    const wrap = document.createElement('div');
    wrap.className = 'msg' + (mine ? ' mine' : '') + (mention ? ' mention' : '');
    if (m.id) wrap.setAttribute('data-id', String(m.id));
    const av = document.createElement('span'); av.className = 'avatar';
    const who = m.from || '?';
    av.textContent = who; av.title = who;
    // 完整姓名：按字数自适应字号，长名字用椭圆容纳，确保一眼看清是谁
    const wl = who.length;
    av.style.fontSize = (wl <= 2 ? 13 : wl === 3 ? 10 : wl === 4 ? 9 : 8) + 'px';
    if (wl >= 5) { av.style.width = '46px'; av.style.borderRadius = '17px'; }
    av.style.background = nameColor(who);
    const bw = document.createElement('div'); bw.className = 'bubble-wrap';
    const curS = sessions[current];
    if (!mine || (curS && curS.type === 'group')) {
      const showNick = !curS || curS.type !== 'group' || gm(curS.peer).showNick !== false;
      if (showNick) {
        const sender = document.createElement('div'); sender.className = 'sender';
        const myNick = (curS && curS.type === 'group' && m.fromUser === me.username && gm(curS.peer).myNick) || '';
        sender.textContent = myNick || m.groupNick || m.from;
        bw.appendChild(sender);
      }
    }
    if (m.text) { const b = document.createElement('div'); b.className = 'bubble'; b.textContent = m.text; bw.appendChild(b); }
    if (m.file) bw.appendChild(fileNode(m.file, m.text, m));
    const t = document.createElement('div'); t.className = 'time';
    t.textContent = fmtTime(m.ts);
    const read = (mine && ((m._readBy && m._readBy.length) || (m.readBy && m.readBy.length))) ? '<span class="read-receipt">已读</span>' : '';
    const dlers = (m._downloadedBy && m._downloadedBy.length) ? m._downloadedBy : (m.downloadedBy || []);
    const downloaded = (mine && m.file && dlers.length) ? '<span class="downloaded-receipt" title="对方已下载该文件">已下载</span>' : '';
    t.innerHTML += read + downloaded;
    if (mine && (!m._recallable || true)) {
      const canRecall = Date.now() - m.ts < RECALL_MS;
      if (canRecall) { const rb = document.createElement('button'); rb.className = 'recall-btn'; rb.textContent = '撤回'; rb.onclick = (e) => { e.stopPropagation(); ws.send(JSON.stringify({ type: 'recall', id: m.id })); }; t.appendChild(rb); }
    }
    bw.appendChild(t);
    wrap.appendChild(av); wrap.appendChild(bw);
    return wrap;
  }
  // ---------- 文件下载：进度条 + 完成态 ----------
  // Electron 新壳走原生下载（主进程推真实进度与保存路径）；网页/旧壳降级为 fetch 流式下载。
  // 状态存在全局 Map 并按 url 持久化「已下载」，renderMessages 重建 DOM 也不会丢失。
  const DL_DONE_KEY = 'chat_dl_done';
  const dlStates = new Map();
  const dlKeyToMsg = new Map(); // 下载 key -> 原消息（下载完成后据此上报「已下载」回执）
  const inlineVideoWaiters = new Map(); // key -> Set<气泡DOM>：视频点击后先下载，完成后在对话内自动播放
  let dlDone = new Map(); // key -> 本机保存路径（兼容旧版只存 key 的数组）
  try {
    const raw = JSON.parse(localStorage.getItem(DL_DONE_KEY) || '[]');
    if (Array.isArray(raw)) raw.forEach((it) => {
      if (typeof it === 'string') dlDone.set(it, '');
      else if (it && it.key) dlDone.set(it.key, it.savePath || '');
    });
  } catch (e) {}
  function saveDlDone() {
    try {
      const arr = [...dlDone.entries()].slice(-500).map(([key, savePath]) => ({ key, savePath }));
      localStorage.setItem(DL_DONE_KEY, JSON.stringify(arr));
    } catch (e) {}
  }
  function dlKey(u) {
    try { return decodeURIComponent(new URL(u, BASE).pathname); }
    catch (e) { try { return decodeURIComponent(String(u).split('?')[0]); } catch (e2) { return String(u); } }
  }
  function dlState(key) {
    if (!dlStates.has(key)) {
      const done = dlDone.has(key);
      dlStates.set(key, { state: done ? 'done' : 'idle', percent: done ? 100 : 0, savePath: done ? (dlDone.get(key) || '') : '' });
    }
    return dlStates.get(key);
  }
  function shortPath(p) {
    const parts = String(p || '').replace(/\\/g, '/').split('/');
    const t = parts.length > 1 ? parts.slice(-2).join('/') : parts[0];
    return t.length > 42 ? '…' + t.slice(-42) : t;
  }
  function canOpenLocal() { return !!(window.api && typeof window.api.openFile === 'function'); }
  // 传输的文件夹在服务端存的是 ZIP，这里记录「URL → 文件夹名」，下载完成后自动解压成真文件夹
  const folderMeta = {};
  // 打开已接收的文件夹：真实文件夹（P2P 直传/逐文件还原）直接打开，绝不再当 ZIP 解压（会弹 PowerShell 黑窗）
  function openFolderHere(f, st, dlk) {
    const key = dlk || dlKey(f && f.url);
    if (!window.api || !window.api.openItem) return;
    if (st && st.folderPath) {
      Promise.resolve(window.api.openItem({ path: st.folderPath, name: (f && f.folderName) || (f && f.name) || '', isFolder: false }))
        .then((r) => { if (r && r.ok) toast('已打开文件夹'); else toast((r && r.error) || '打开文件夹失败'); })
        .catch(() => {});
      return;
    }
    openDownloaded(f, st, key);
  }
  function openDownloaded(f, st, dlk) {
    // P2P 消息没有 f.url，必须用调用方传入的下载 key（否则 folderMeta 查不到、重下载也会走错）
    const key = dlk || dlKey(f.url);
    if (f && f.isFolder && window.api && window.api.openItem) {
      // 已按目录结构还原成真实文件夹：直接打开，不要再走 ZIP 解压
      if (st && st.folderPath) { openFolderHere(f, st, key); return; }
      const meta = folderMeta[key] || {};
      Promise.resolve(window.api.openItem({
        path: st.savePath || '', name: f.name, isFolder: true, folderName: meta.folderName || f.folderName || f.name,
      })).then((r) => {
        if (r && r.ok) {
          setDl(key, { state: 'done', percent: 100, savePath: st.savePath || '', folderPath: r.path || '' }, true);
          toast('已解压并打开文件夹「' + (meta.folderName || f.folderName || f.name) + '」');
        } else {
          toast((r && r.error) || '打开文件夹失败');
        }
      }).catch((e) => toast('打开文件夹失败：' + (e && e.message || e)));
      return;
    }
    // P2P 在旧壳上只能交给浏览器落到「下载」目录，主进程拿不到确切路径：
    // 不重复下载，直接提示用户去下载目录查看（避免误以为「还要再保存一次」）
    if (!st.savePath && f && f.transferId) {
      toast('文件已保存到本机「下载」目录，可到那里打开');
      try { if (window.api.openDownloadDir) window.api.openDownloadDir(); } catch (e) {}
      return;
    }
    // 已接收完成的文件绝不再触发下载：旧壳里重新下载会弹「另存为」，看起来像还要再保存一次
    Promise.resolve(window.api.openFile(st.savePath || '', f.name)).then((err) => {
      if (err) {
        toast('本机找不到该文件，已为你打开下载目录');
        try { if (window.api.openDownloadDir) window.api.openDownloadDir(); } catch (e) {}
      }
    }).catch(() => {
      try { if (window.api.openDownloadDir) window.api.openDownloadDir(); } catch (e) {}
    });
  }
  function syncFileCard(card, st) {
    const s = st || dlState(card.dataset.dlKey);
    const size = Number(card.dataset.dlSize) || 0;
    const extra = card.dataset.fileCount ? ' · ' + card.dataset.fileCount + ' 个文件' : '';
    const szEl = card.querySelector('.file-size'), bar = card.querySelector('.dl-bar');
    const pctEl = card.querySelector('.dl-pct'), acts = card.querySelector('.dl-actions');
    const isFolder = !!(card._file && card._file.isFolder); // 必须在函数顶层：下面 acts 分支也要用
    card.classList.toggle('downloading', s.state === 'downloading');
    card.classList.toggle('done', s.state === 'done');
    card.classList.toggle('failed', s.state === 'error');
    if (szEl) {
      const realFolder = card.dataset.isFolder === '1';
      if (s.state === 'downloading') szEl.textContent = fmtSize(size) + extra + ' · 正在下载…';
      else if (s.state === 'done') szEl.textContent = fmtSize(size) + extra + (isFolder
        ? (s.folderPath ? ' · 已保存成文件夹，点击打开' : ' · 已下载，点击打开')
        : (canOpenLocal()
          ? ' · 已下载，点击打开' + (s.savePath ? '（' + shortPath(s.savePath) + '）' : '（下载目录）')
          : ' · 已下载到下载目录，点击打开'));
      else if (s.state === 'error') szEl.textContent = fmtSize(size) + extra + ' · 下载失败，点击重试';
      else {
        const mk = card._file && mediaKind(card._file);
        szEl.textContent = fmtSize(size) + extra + (isFolder
          ? (realFolder
            ? (window.api && window.api.downloadFolder ? ' · 点击下载，按原目录结构保存成文件夹' : ' · 文件夹（请用桌面客户端接收）')
            : (window.api && window.api.openItem ? ' · 点击下载并自动解压成文件夹' : ' · 点击下载（ZIP 压缩包）'))
          : ((mk === 'video' || mk === 'audio') && window.api && window.api.openMediaWindow ? ' · 点击播放' : ' · 点击下载'));
      }
    }
    if (bar) {
      bar.style.display = s.state === 'downloading' ? '' : 'none';
      const i = bar.querySelector('i'); if (i) i.style.width = Math.max(2, Math.min(100, s.percent || 0)) + '%';
    }
    if (pctEl) { pctEl.style.display = s.state === 'downloading' ? '' : 'none'; pctEl.textContent = Math.floor(s.percent || 0) + '%'; }
    if (acts) {
      acts.innerHTML = '';
      // 文件夹：默认收起操作行，点卡片才展开（接收完不自动打开）
      acts.style.display = (isFolder && !card.dataset.actionsOpen) ? 'none' : '';
      if (s.state === 'done' && s.savePath && window.api && window.api.showInFolder) {
        const b = document.createElement('button'); b.className = 'dl-open';
        b.textContent = (s.folderPath || (card._file && card._file.isFolder)) ? '打开文件夹' : '打开所在文件夹';
        b.onclick = (e) => {
          e.stopPropagation();
          if (s.folderPath || (card._file && card._file.isFolder)) openFolderHere(card._file, s, card.dataset.dlKey);
          else window.api.showInFolder(s.savePath);
        };
        acts.appendChild(b);
      }
      if (s.state === 'done' && canOpenLocal() && card._file) {
        const b = document.createElement('button'); b.className = 'dl-open';
        b.textContent = card.dataset.isFolder === '1' ? '重新下载文件夹' : '重新下载';
        b.onclick = (e) => {
          e.stopPropagation();
          if (card.dataset.isFolder === '1') downloadFolderMsg(card._file, card.dataset.dlKey);
          else startDownload(card._file, card.dataset.dlKey);
        };
        acts.appendChild(b);
      }
    }
  }
  function syncDlCards(key) {
    document.querySelectorAll('.file-card[data-dl-key]').forEach((c) => { if (c.dataset.dlKey === key) syncFileCard(c, dlState(key)); });
    // 视频缩略图气泡：下载中在角标显示百分比，完成后角标改「点击播放」
    document.querySelectorAll('.media-bubble[data-dl-key][data-media-kind="video"]').forEach((box) => {
      if (box.dataset.dlKey !== key) return;
      const sz = box.querySelector('.media-thumb-size'); if (!sz) return;
      const st = dlState(key);
      if (st.state === 'downloading') sz.textContent = '接收中 ' + (st.percent || 0) + '%';
      else if (st.state === 'done') sz.textContent = '点击播放';
      else if (st.state === 'error') sz.textContent = '接收失败 · 点击重试';
    });
  }
  function setDl(key, patch, markDone) {
    const s = dlState(key);
    Object.assign(s, patch);
    if (markDone) {
      const wasDone = dlDone.has(key);
      dlDone.set(key, s.savePath || ''); saveDlDone();
      // 下载真正完成 → 上报回执，让发送方消息下方显示「已下载」（只上报一次）
      if (!wasDone) {
        const m = dlKeyToMsg.get(key);
        if (m && m.fromUser !== me.username) reportFileDownloaded(m);
      }
      // 视频等待者：下载完成 → DOM 节点换成内嵌 <video> 自动播放；onReady 回调（如打开所在文件夹）单独执行
      const waiters = inlineVideoWaiters.get(key);
      if (waiters && waiters.size) {
        inlineVideoWaiters.delete(key);
        const localPath = s.savePath || '';
        if (localPath) waiters.forEach((w) => {
          if (w && typeof w.onReady === 'function') w.onReady(localPath);
          else mountInlineVideo(w, localPath);
        });
      }
    }
    syncDlCards(key);
  }
  function saveBlob(blob, name) {
    const obj = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = obj; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(obj), 60000);
  }
  function startDownload(f, key) {
    // P2P 直传消息：没有 url，走「直连发送方 → 服务器内存中转」链路
    if (f && f.transferId) { p2pDownload(f, key); return; }
    const s = dlState(key);
    if (s.state === 'downloading') return;
    s.state = 'downloading'; s.percent = 0; s.savePath = '';
    syncDlCards(key);
    // 文件夹在服务端存的是 ZIP：下载文件名必须带 .zip，否则 Windows 认不出格式
    const dlName = (f && f.isFolder && !/\.zip$/i.test(String(f.name || ''))) ? String(f.name) + '.zip' : (f && f.name);
    if (window.api && window.api.hasNativeDownload) {
      // 新壳：触发原生下载，进度由主进程 dl-* 事件回推
      const a = document.createElement('a');
      a.href = BASE + f.url; a.download = dlName; a.style.display = 'none';
      document.body.appendChild(a); a.click(); setTimeout(() => a.remove(), 1000);
      return;
    }
    fallbackDownload(f, key, dlName);
  }
  function fallbackDownload(f, key, dlName) {
    const url = BASE + f.url;
    const name = dlName || f.name;
    fetch(url, { headers: token ? { Authorization: 'Bearer ' + token } : {} })
      .then(async (r) => {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        const total = Number(r.headers.get('Content-Length')) || f.size || 0;
        if (total > 300 * 1024 * 1024) { // 超大文件不进内存，交给浏览器后台下载
          const a = document.createElement('a'); a.href = url; a.download = name;
          document.body.appendChild(a); a.click(); a.remove();
          setDl(key, { state: 'done', percent: 100, savePath: '' }, true);
          return;
        }
        if (!r.body || !r.body.getReader) {
          saveBlob(await r.blob(), name);
          setDl(key, { state: 'done', percent: 100, savePath: '' }, true);
          return;
        }
        const reader = r.body.getReader(), chunks = [];
        let received = 0;
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          chunks.push(chunk.value); received += chunk.value.length;
          const s = dlState(key);
          if (s.state !== 'downloading') return;
          s.percent = Math.max(s.percent, total ? Math.min(99, Math.floor(received / total * 100)) : 0);
          syncDlCards(key);
        }
        saveBlob(new Blob(chunks), name);
        setDl(key, { state: 'done', percent: 100, savePath: '' }, true);
      })
      .catch(() => setDl(key, { state: 'error', percent: 0 }, false));
  }
  if (window.api && window.api.onDownloadEvent) {
    window.api.onDownloadEvent((ch, d) => {
      const key = dlKey(d.url);
      if (ch === 'dl-start') setDl(key, { state: 'downloading', percent: 0, savePath: '' }, false);
      else if (ch === 'dl-progress') {
        const s = dlState(key);
        setDl(key, { state: 'downloading', percent: Math.max(s.percent, d.percent || 0) }, false);
      } else if (ch === 'dl-done') {
        if (d.state === 'completed') {
          setDl(key, { state: 'done', percent: 100, savePath: d.savePath || '' }, true);
          const meta = folderMeta[key];
          // 文件夹：下载完只解压成真正的文件夹落盘，不自动打开（点卡片再展开操作行）
          if (meta && window.api && window.api.unzipFolder) {
            Promise.resolve(window.api.unzipFolder({
              path: d.savePath || '', name: meta.name || '', folderName: meta.folderName,
            })).then((r) => {
              if (r && r.ok) setDl(key, { state: 'done', percent: 100, savePath: d.savePath || '', folderPath: r.path || '' }, true);
            }).catch(() => {});
          }
        }
        else if (d.state === 'cancelled') setDl(key, { state: 'idle', percent: 0 }, false);
        else setDl(key, { state: 'error', percent: 0 }, false);
      }
    });
  }

  // 真实文件夹下载：主进程按目录结构逐个落盘，完成后打开文件夹
  function downloadFolderMsg(f, key) {
    // P2P 直传文件夹：整包按目录结构还原，不经过压缩包
    if (f && f.transferId) { p2pDownload(f, key); return; }
    const st = dlState(key);
    if (st.state === 'downloading') return;
    const meta = folderMeta[key] || {};
    const name = f.folderName || meta.folderName || f.name || '文件夹';
    if (!window.api || !window.api.downloadFolder) {
      toast('网页版暂不支持文件夹还原，请用桌面客户端接收');
      return;
    }
    st.state = 'downloading'; st.percent = 0; st.savePath = '';
    syncDlCards(key);
    toast('正在下载文件夹「' + name + '」…');
    Promise.resolve(window.api.downloadFolder({
      entries: (f.entries || meta.entries || []).map((e) => ({
        path: e.path || e.name || '', name: e.name || '', size: e.size || 0,
        url: /^https?:\/\//i.test(String(e.url || '')) ? e.url : (BASE + String(e.url || '')),
      })),
      folderName: name,
    })).then((r) => {
      if (r && r.ok) {
        setDl(key, { state: 'done', percent: 100, savePath: r.path || '', folderPath: r.path || '' }, true);
        toast('文件夹已保存到 ' + (r.path || ''));
      } else {
        setDl(key, { state: 'error', percent: 0 }, false);
        toast('文件夹下载失败：' + ((r && r.error) || '未知错误'));
      }
    }).catch((e) => {
      setDl(key, { state: 'error', percent: 0 }, false);
      toast('文件夹下载失败：' + (e && e.message || e));
    });
  }
  if (window.api && window.api.onFolderDownload) {
    window.api.onFolderDownload((d) => {
      if (!d) return;
      const keys = Object.keys(folderMeta);
      for (const k of keys) {
        const st = dlState(k);
        if (st.state === 'downloading') {
          setDl(k, { state: 'downloading', percent: Math.max(st.percent, d.percent || 0) }, false);
          break;
        }
      }
    });
  }
  function fileNode(f, text, msg) {
    const isFolder = !!f.isFolder;
    const isP2P = !!(f && f.transferId);   // P2P 直传文件：服务器没有实体，靠 transferId 找发送方
    const hasEntries = isFolder && Array.isArray(f.entries) && f.entries.length > 0; // 真实文件夹（保留目录结构）
    const shownName = isFolder ? (f.folderName || String(f.name || '').replace(/\.zip$/i, '')) : f.name;
    const countExtra = isFolder && f.fileCount ? ' · ' + f.fileCount + ' 个文件' : '';
    if (f.expired) {
      const box = document.createElement('div'); box.className = 'file-card expired';
      const icon = document.createElement('span'); icon.className = 'file-icon'; icon.textContent = isFolder ? '📁' : '📄';
      const meta = document.createElement('div'); meta.className = 'file-meta';
      const nm = document.createElement('div'); nm.className = 'file-name'; nm.textContent = shownName;
      const sz = document.createElement('div'); sz.className = 'file-size';
      sz.textContent = fmtSize(f.size) + countExtra + ' · 文件已过期（超过保留期，可让管理员在后台恢复）';
      meta.appendChild(nm); meta.appendChild(sz); box.appendChild(icon); box.appendChild(meta);
      return box;
    }
    const kind = mediaKind(f);
    if (kind === 'image' && !isP2P) {
      const box = document.createElement('div'); box.className = 'bubble';
      const img = document.createElement('img'); img.src = BASE + f.url; img.alt = f.name; img.onclick = () => openMedia(f);
      box.appendChild(img);
      if (text) { const cap = document.createElement('div'); cap.style.marginTop = '4px'; cap.textContent = text; box.appendChild(cap); }
      return box;
    }
    const key = isP2P ? ('p2p:' + f.transferId)
      : (hasEntries ? ('folder:' + (f.folderId || f.folderName || 'f')) : dlKey(f.url));
    const card = document.createElement('div'); card.className = 'file-card' + (isFolder ? ' folder-card' : '') + ((kind === 'video' || kind === 'audio') ? ' media-card' : '');
    card.dataset.dlKey = key; card.dataset.dlName = f.name; card.dataset.dlSize = String(f.size || 0);
    if (isFolder && f.fileCount) card.dataset.fileCount = String(f.fileCount);
    if (hasEntries) card.dataset.isFolder = '1';
    const mediaIcon = kind === 'video' ? '🎬' : kind === 'audio' ? '🎵' : '';
    const icon = document.createElement('span'); icon.className = 'file-icon'; icon.textContent = isFolder ? '📁' : (mediaIcon || '📄');
    const meta = document.createElement('div'); meta.className = 'file-meta';
    const nm = document.createElement('div'); nm.className = 'file-name'; nm.textContent = shownName;
    const sz = document.createElement('div'); sz.className = 'file-size';
    const bar = document.createElement('div'); bar.className = 'dl-bar'; bar.appendChild(document.createElement('i'));
    const acts = document.createElement('div'); acts.className = 'dl-actions';
    meta.appendChild(nm); meta.appendChild(sz); meta.appendChild(bar); meta.appendChild(acts);
    const pct = document.createElement('span'); pct.className = 'dl-pct';
    card.appendChild(icon); card.appendChild(meta); card.appendChild(pct);
    card._file = f; card._dlKey = key; card._msg = msg;
    if (msg && msg.id) dlKeyToMsg.set(key, msg);
    if (isFolder) folderMeta[key] = { folderName: shownName, fileCount: f.fileCount || 0, name: f.name || '', entries: hasEntries ? f.entries : null };
    const activate = () => {
      if (fileMultiMode) { toggleFileSelected(card); return; }
      // 文件夹卡片：接收完不自动打开，点击时在下方展开一行操作按钮（打开文件夹 / 重新下载文件夹）
      if (isFolder) {
        const sf = dlState(key);
        if (sf.state === 'done') {
          card.dataset.actionsOpen = card.dataset.actionsOpen === '1' ? '' : '1';
          syncFileCard(card, sf);
          return;
        }
      }
      // P2P 直传：先向发送方要清单，再直连拉取（不通则服务器内存中转）
      if (isP2P) {
        const st = dlState(key);
        if (st.state === 'done') {
          // 接收完成：桌面端直接打开本机文件；网页端提示去下载目录，绝不再走一遍下载
          if (window.api && window.api.openFile) { openDownloaded(f, st, key); return; }
          toast('文件已保存在浏览器下载目录，请到那里打开');
          return;
        }
        // 自己发出去的 P2P 文件：原件就在本机，直接打开，不再下载保存第二份
        const m0 = card._msg;
        if (m0 && m0.fromUser === me.username && window.api && window.api.openFile) {
          const src = p2pSources.get(f.transferId);
          const abs = src && src.files && src.files[0] && src.files[0].absPath;
          if (abs) {
            Promise.resolve(window.api.openFile(abs, f.name)).then((err) => { if (err) p2pDownload(f, key); }).catch(() => p2pDownload(f, key));
            return;
          }
        }
        if (st.state !== 'downloading') p2pDownload(f, key);
        return;
      }
      // 视频/音频：点击在独立窗口播放（网页版无此能力时仍走下载）
      if ((kind === 'video' || kind === 'audio') && window.api && window.api.openMediaWindow) { openMedia(f); return; }
      // 真实文件夹：未下载 → 逐文件下载并按原结构还原；已下载 → 直接打开本机文件夹
      if (hasEntries) {
        const st0 = dlState(key);
        if (st0.state === 'done' && st0.folderPath && window.api && window.api.openItem) {
          window.api.openItem({ path: st0.folderPath, name: shownName, isFolder: false });
        } else {
          downloadFolderMsg(f, key);
        }
        return;
      }
      const st = dlState(key);
      if (st.state === 'done' && canOpenLocal()) openDownloaded(f, st, key);
      else if (st.state !== 'downloading') startDownload(f, key);
    };
    card.onclick = activate;
    // P2P 图片/视频：有缩略图就直接展示封面（替代原文件卡片），点击行为与卡片完全一致
    if (f.thumb && (kind === 'image' || kind === 'video')) {
      const box = document.createElement('div'); box.className = 'bubble media-bubble';
      box.dataset.dlKey = key; box.dataset.mediaKind = kind;
      const wrap = document.createElement('div'); wrap.className = 'media-thumb-wrap';
      const img = document.createElement('img'); img.src = f.thumb; img.alt = f.name;
      wrap.appendChild(img);
      if (kind === 'video') {
        const play = document.createElement('span'); play.className = 'media-play'; play.textContent = '▶';
        wrap.appendChild(play);
        const sz = document.createElement('div'); sz.className = 'media-thumb-size'; sz.textContent = '视频 · ' + fmtSize(f.size);
        wrap.appendChild(sz);
      }
      box.appendChild(wrap);
      if (text) { const cap = document.createElement('div'); cap.style.marginTop = '4px'; cap.textContent = text; box.appendChild(cap); }
      // 视频：hover 浮出「打开所在文件夹」小按钮，点了定位到已下载的文件（没下载则先接收）
      if (kind === 'video') {
        const openBtn = document.createElement('button');
        openBtn.className = 'media-open-folder'; openBtn.textContent = '打开所在文件夹';
        openBtn.onclick = (ev) => {
          ev.stopPropagation();
          const st = dlState(key);
          if (st.state === 'done' && st.savePath && window.api && window.api.showInFolder) {
            window.api.showInFolder(st.savePath);
          } else {
            // 还没下载：先接收，完成后自动打开所在目录
            const waiters = inlineVideoWaiters.get(key) || new Set();
            waiters.add({ onReady: (localPath) => { if (window.api && window.api.showInFolder) window.api.showInFolder(localPath); } });
            inlineVideoWaiters.set(key, waiters);
            if (st.state !== 'downloading') p2pDownload(f, key);
            else toast('视频正在接收中，完成后会打开所在文件夹');
          }
        };
        box.appendChild(openBtn);
      }
      // 视频：在对话气泡内直接播放（本机无文件则先 P2P 接收，完成后自动播放）；图片仍走原查看逻辑
      box.onclick = () => { if (fileMultiMode) return; if (kind === 'video') playInlineVideo(box, f, key, msg); else activate(); };
      return box;
    }
    syncFileCard(card, dlState(key));
    return card;
  }
  function mediaKind(f) {
    const m = String((f && f.mime) || '').toLowerCase();
    if (m.indexOf('image/') === 0) return 'image';
    if (m.indexOf('video/') === 0) return 'video';
    if (m.indexOf('audio/') === 0) return 'audio';
    const n = String((f && f.name) || '').toLowerCase();
    if (/\.(png|jpe?g|gif|bmp|webp|svg|ico)$/.test(n)) return 'image';
    if (/\.(mp4|webm|ogv|mov|m4v|mkv|avi)$/.test(n)) return 'video';
    if (/\.(mp3|wav|ogg|m4a|aac|flac|wma)$/.test(n)) return 'audio';
    return '';
  }
  // P2P 文件在服务器没有实体，发送端本地生成一份小缩略图（base64）随消息下发，
  // 这样接收端收到消息就能直接看到图片/视频封面。只存缩略图（≤100KB），原文件仍点对点直传。
  function makeThumb(file, kind) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (data) => { if (settled) return; settled = true; resolve(data || ''); };
      try {
        const MAX = 320; // 缩略图最长边，控制体积
        const shrink = (src, w, h) => {
          const scale = Math.min(1, MAX / Math.max(w || 1, h || 1));
          const cv = document.createElement('canvas');
          cv.width = Math.max(1, Math.round((w || 1) * scale));
          cv.height = Math.max(1, Math.round((h || 1) * scale));
          cv.getContext('2d').drawImage(src, 0, 0, cv.width, cv.height);
          let data = cv.toDataURL('image/jpeg', 0.6);
          if (data.length > 100000) data = cv.toDataURL('image/jpeg', 0.4); // 兜底再压一次
          return data.length <= 130000 ? data : '';
        };
        if (kind === 'image') {
          const fr = new FileReader();
          fr.onload = () => { const img = new Image(); img.onload = () => done(shrink(img, img.width, img.height)); img.onerror = () => done(''); img.src = fr.result; };
          fr.onerror = () => done('');
          fr.readAsDataURL(file);
        } else if (kind === 'video') {
          const url = URL.createObjectURL(file);
          const v = document.createElement('video');
          v.muted = true; v.playsInline = true; v.preload = 'auto';
          let finished = false;
          const finish = (data) => { if (finished) return; finished = true; try { URL.revokeObjectURL(url); } catch (e) {} done(data); };
          v.onloadeddata = () => { try { v.currentTime = Math.min(0.3, (v.duration || 1) / 2); } catch (e) { finish(''); } };
          v.onseeked = () => finish(shrink(v, v.videoWidth, v.videoHeight));
          v.onerror = () => finish('');
          setTimeout(() => finish(''), 4000); // 生成不了就不带缩略图，不卡住发送
          v.src = url;
        } else done('');
      } catch (e) { done(''); }
    });
  }
  // 把本机路径转成渲染进程能用的 file:// URL（Windows 反斜杠 + 中文/空格都要编码）
  function localFileUrl(p) {
    let s = String(p || '').replace(/\\/g, '/');
    if (/^[A-Za-z]:\//.test(s)) s = '/' + s; // C:/xxx → /C:/xxx
    return 'file://' + encodeURI(s);
  }
  // 在缩略图气泡内嵌 <video> 播放本机视频（不经服务器、不弹外部程序）
  function mountInlineVideo(node, localPath) {
    if (!node || !node.isConnected) return;
    const wrap = node.querySelector ? node.querySelector('.media-thumb-wrap') : null;
    if (!wrap) return;
    // 已经有播放器就不再重建：否则点画面/进度条会冒泡到气泡 onclick，把视频重置从头播
    if (wrap.querySelector('video')) return;
    wrap.innerHTML = '';
    const v = document.createElement('video');
    v.controls = true; v.autoplay = true; v.playsInline = true; v.preload = 'metadata';
    v.src = localFileUrl(localPath);
    v.onerror = () => { toast('本地视频打开失败，可尝试重新下载：' + localPath); };
    v.style.cssText = 'display:block;max-width:320px;max-height:320px;border-radius:7px;background:#000;';
    wrap.appendChild(v);
  }
  // 点击视频缩略图：本机已有文件直接播；否则先 P2P 下载，完成后自动播
  function playInlineVideo(node, f, key, msg) {
    // 已在播放中：交给 <video> 原生控件（播放/暂停/进度/全屏），不再重复挂载
    if (node && node.querySelector && node.querySelector('video')) return;
    const st = dlState(key);
    let local = '';
    // 自己发的：原件就在本机
    if (msg && msg.fromUser === me.username) {
      const src = p2pSources.get(f.transferId);
      const abs = src && src.files && src.files[0] && src.files[0].absPath;
      if (abs) local = abs;
    }
    // 已接收的：用下载的保存路径
    if (!local && st.state === 'done') local = st.savePath || '';
    if (local) { mountInlineVideo(node, local); return; }
    // 登记等待者：无论正在下载还是刚发起，完成后都会自动播放
    if (!inlineVideoWaiters.has(key)) inlineVideoWaiters.set(key, new Set());
    inlineVideoWaiters.get(key).add(node);
    if (st.state === 'downloading') toast('视频正在接收中，完成后会自动播放');
    else p2pDownload(f, key);
  }
  // 收集当前会话里所有图片/视频/音频，供查看窗口左右切换
  function collectSessionMedia() {
    const out = [];
    const s = sessions[current];
    if (!s || !s.messages) return out;
    s.messages.forEach((m) => {
      const f = m && m.file;
      if (!f || f.expired || !f.url) return;
      const kind = mediaKind(f);
      if (!kind) return;
      out.push({ url: BASE + f.url, name: f.name || '媒体文件', mime: f.mime || '' });
    });
    return out;
  }
  function openMedia(f) {
    const full = BASE + f.url;
    const list = collectSessionMedia();
    let idx = list.findIndex((x) => x.url === full);
    if (idx < 0) { list.push({ url: full, name: f.name || '媒体文件', mime: f.mime || '' }); idx = list.length - 1; }
    if (window.api && window.api.openMediaWindow) { window.api.openMediaWindow(list, idx); return; }
    if (window.api && window.api.openImageWindow) { window.api.openImageWindow(full, f.name || '图片'); return; }
    lightboxImg.src = full; lightbox.classList.remove('hidden');
  }
  function openLightbox(url, name) {
    // 桌面端：弹独立看图窗口（可缩放/拖动，任务栏单独图标）；网页版降级为应用内遮罩
    if (window.api && window.api.openMediaWindow) { window.api.openMediaWindow([{ url, name: name || '图片', mime: 'image/*' }], 0); return; }
    if (window.api && window.api.openImageWindow) { window.api.openImageWindow(url, name || '图片'); return; }
    lightboxImg.src = url; lightbox.classList.remove('hidden');
  }
  lightbox.onclick = () => lightbox.classList.add('hidden');

  // ---------- 文件传输进度（仅内存伪消息，不落盘） ----------
  const transfers = new Map(); // fileId -> 进度气泡
  function progressSession(e, mine) {
    if (e.chatType === 'public') return getSession('public', '', '公共频道');
    if (e.chatType === 'group') return getSession('group', e.groupId, e.groupName || e.groupId);
    return getSession('private', mine ? e.to : e.fromUser, mine ? (e.to || '') : (e.from || e.fromUser));
  }
  function putTransfer(e, mine) {
    const s = progressSession(e, mine);
    let m = transfers.get(e.fileId);
    const isNew = !m;
    if (!m) {
      m = {
        id: 'xfer_' + e.fileId, _transfer: true, mine,
        fromUser: mine ? me.username : e.fromUser, from: mine ? me.name : e.from,
        fromColor: mine ? me.color : e.fromColor, type: e.chatType,
        ts: e.ts || Date.now(), file: { name: e.name, size: e.size },
        percent: 0, phase: 'start', _sessionKey: s.key, _updated: Date.now(),
      };
      transfers.set(e.fileId, m);
      s.messages.push(m);
    }
    m.percent = e.percent; m.phase = e.phase; m._updated = Date.now();
    if (s.key === current) renderMessages(isNew ? { focusId: m.id } : undefined);
    return m;
  }
  function dropTransfer(fileId) {
    const m = transfers.get(fileId); if (!m) return;
    transfers.delete(fileId);
    const s = sessions[m._sessionKey];
    if (s) s.messages = s.messages.filter((x) => x !== m);
    if (m._sessionKey === current) renderMessages();
  }
  function transferNode(m) {
    const wrap = document.createElement('div');
    wrap.className = 'msg' + (m.mine ? ' mine' : '');
    const av = document.createElement('span'); av.className = 'avatar';
    av.textContent = (m.from || '?').slice(0, 1); av.style.background = nameColor(m.from);
    const bw = document.createElement('div'); bw.className = 'bubble-wrap';
    if (!m.mine) { const sd = document.createElement('div'); sd.className = 'sender'; sd.textContent = m.from; bw.appendChild(sd); }
    const card = document.createElement('div');
    card.className = 'transfer-card' + (m.phase === 'error' ? ' err' : '') + (m.phase === 'done' ? ' done' : '');
    const head = document.createElement('div'); head.className = 'transfer-head';
    const nm = document.createElement('span'); nm.className = 'transfer-name'; nm.textContent = m.file.name;
    const pct = document.createElement('span'); pct.className = 'transfer-pct'; pct.textContent = Math.floor(m.percent) + '%';
    head.appendChild(nm); head.appendChild(pct);
    const bar = document.createElement('div'); bar.className = 'transfer-bar';
    const fill = document.createElement('i'); fill.style.width = Math.max(2, Math.min(100, m.percent)) + '%'; bar.appendChild(fill);
    const sub = document.createElement('div'); sub.className = 'transfer-sub';
    sub.textContent = m.phase === 'error' ? '传输失败' : (m.phase === 'done' ? '传输完成，正在生成文件…' : (m.mine ? '正在发送' : '正在接收') + ' · ' + fmtSize(m.file.size));
    card.appendChild(head); card.appendChild(bar); card.appendChild(sub);
    bw.appendChild(card); wrap.appendChild(av); wrap.appendChild(bw);
    return wrap;
  }
  function sendProgress(target, fileId, name, size, percent, phase) {
    if (!ws || ws.readyState !== 1) return;
    const p = { type: 'file_progress', fileId, name, size, percent, phase, chatType: target.type };
    if (target.type === 'private') p.to = target.peer;
    else if (target.type === 'group') { p.groupId = target.peer; p.groupName = target.name; }
    ws.send(JSON.stringify(p));
  }
  function remoteProgress(e) {
    putTransfer(e, false);
    if (e.phase === 'error') setTimeout(() => dropTransfer(e.fileId), 3500);
    if (e.phase === 'done') setTimeout(() => dropTransfer(e.fileId), 12000);
    renderSessions();
  }

  // ---------- 待发送队列：拖入/选择/截图先暂存，点发送才真正上传 ----------
  // 每项 { key, file, meta }，key 是加入时所在会话，避免切换会话后误发到别处
  let pendingFiles = [];
  function renderPending() {
    const box = $('pendingFiles'); if (!box) return;
    box.innerHTML = '';
    pendingFiles.filter((p) => p.key === current).forEach((p, idx) => {
      const chip = document.createElement('span'); chip.className = 'pending-chip';
      const nm = document.createElement('span'); nm.className = 'pc-name';
      nm.textContent = (p.meta && p.meta.folderName) ? ('📁 ' + p.meta.folderName) : (p.file.name || '文件');
      nm.title = nm.textContent;
      const sz = document.createElement('span'); sz.className = 'pc-size';
      sz.textContent = fmtSize((p.meta && p.meta.totalSize) || (p.file.size || 0));
      const del = document.createElement('button'); del.className = 'pc-del'; del.textContent = '×'; del.title = '移除此附件';
      del.onclick = () => {
        const real = pendingFiles.indexOf(p);
        if (real >= 0) pendingFiles.splice(real, 1);
        renderPending();
      };
      chip.appendChild(nm); chip.appendChild(sz); chip.appendChild(del);
      box.appendChild(chip);
    });
  }
  function addPending(file, meta) {
    if (!file) return;
    pendingFiles.push({ key: current, file, meta: meta || null });
    renderPending();
    if (msgInput) focusMsgInput();
  }
  // ---------- 发送 ----------
  function sendText() {
    const text = msgInput.value.trim();
    const pending = pendingFiles.filter((p) => p.key === current);
    if (!text && !pending.length) return;
    if (!ws || ws.readyState !== 1) { appAlert('连接中，请稍候'); return; }
    const s = sessions[current];
    if (s.type === 'public' && !publicCanPost) { toast('公共频道已开启全员禁言，仅指定人员可发言'); return; }
    if (text) {
      const payload = { type: s.type, text };
      if (s.type === 'private') payload.to = s.peer;
      else if (s.type === 'group') { payload.groupId = s.peer; payload.groupNick = gm(s.peer).myNick || ''; }
      ws.send(JSON.stringify(payload));
      msgInput.value = '';
    }
    // 文字与附件一起发：文字消息先走，附件随后逐个上传
    if (pending.length) {
      pendingFiles = pendingFiles.filter((p) => p.key !== current);
      renderPending();
      pending.forEach((p, i) => setTimeout(() => {
        if (p.meta && p.meta.folderItems && p.meta.folderItems.length) uploadFolderAndSend(p.meta.folderItems, p.meta.folderName);
        else uploadAndSend(p.file, p.meta);
      }, i * 150));
    }
    closeMention();
  }
  function sendTextNote(text) {
    if (!ws || ws.readyState !== 1) { appAlert('连接中，请稍候'); return; }
    const s = sessions[current];
    const payload = { type: s.type, text };
    if (s.type === 'private') payload.to = s.peer;
    else if (s.type === 'group') { payload.groupId = s.peer; payload.groupNick = gm(s.peer).myNick || ''; }
    ws.send(JSON.stringify(payload));
  }
  // ---------- 文件夹打包：纯前端 ZIP（store 模式，无第三方依赖） ----------
  // 拖入文件夹时把整个目录树打成一个 zip 上传，聊天里显示一个文件夹卡片，
  // 对方下载解压后就是原来的目录结构；上传链路与服务端完全不用改。
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();
  function crc32(buf) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function dosDateTime(ms) {
    const d = new Date(ms || Date.now());
    const y = Math.max(1980, Math.min(2107, d.getFullYear()));
    return {
      time: ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF,
      date: (((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF,
    };
  }
  async function makeFolderZip(items) {
    const enc = new TextEncoder();
    const locals = [], central = [];
    let offset = 0;
    for (const it of items) {
      const name = enc.encode(it.path); // UTF-8 字节，中文文件名/目录名完整保留
      if (name.length > 0xFFFF) throw new Error('路径过长');
      const data = it.dir ? new Uint8Array(0) : new Uint8Array(await it.file.arrayBuffer());
      if (data.length > 0xFFFFFFFF) throw new Error('单个文件超过 4GB，无法打包');
      const crc = it.dir ? 0 : crc32(data);
      const t = dosDateTime(it.file && it.file.lastModified);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0x0800, true); // UTF-8 flag，避免解压乱码
      lh.setUint16(8, 0, true);      // store：不压缩，速度快，中文不会出问题
      lh.setUint16(10, t.time, true);
      lh.setUint16(12, t.date, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, data.length, true);
      lh.setUint32(22, data.length, true);
      lh.setUint16(26, name.length, true);
      lh.setUint16(28, 0, true);
      locals.push(lh.buffer, name, data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true);
      ch.setUint16(4, 20, true);
      ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, 0, true);
      ch.setUint16(12, t.time, true);
      ch.setUint16(14, t.date, true);
      ch.setUint32(16, crc, true);
      ch.setUint32(20, data.length, true);
      ch.setUint32(24, data.length, true);
      ch.setUint16(28, name.length, true);
      ch.setUint16(30, 0, true);
      ch.setUint16(32, 0, true);
      ch.setUint16(34, 0, true);
      ch.setUint16(36, 0, true);
      ch.setUint32(38, it.dir ? 0x10 : 0x20, true);
      ch.setUint32(42, offset, true);
      central.push(ch.buffer, name);
      offset += 30 + name.length + data.length;
    }
    if (items.length > 0xFFFF) throw new Error('文件数量超过 65535，请分批发送');
    const centralSize = central.reduce((n, b) => n + b.byteLength, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, items.length, true);
    end.setUint16(10, items.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    return new Blob(locals.concat(central, [end.buffer]), { type: 'application/zip' });
  }

  // ---------- P2P 直传：文件本体不落服务器硬盘 ----------
  // 发送方只把「清单」（文件名/大小/目录结构/自己的内网地址）登记到服务端，
  // 接收方点下载时：① 先直连发送方电脑直接拉取（真正点对点，服务器零参与）；
  // ② 直连不通（跨网段/防火墙）才回退到服务端「内存中转」（字节只在内存过一下，绝不写硬盘）。
  const P2P_CHUNK = 512 * 1024;
  const P2P_HEAD = 30;
  const p2pSources = new Map();     // transferId -> { files:[{file,path,name,size}], isFolder, folderName, name, size }
  const p2pInfoWaiters = new Map(); // transferId -> resolve
  const p2pJobs = new Map();        // transferId -> { key, entries, received, total, isFolder, folderName }
  const p2pMem = new Map();         // transferId -> Map(index -> { name, path, chunks[] })  ← 无主进程暂存能力时的内存兜底
  function p2pNewId() {
    try {
      const a = new Uint8Array(16);
      (window.crypto || window.msCrypto).getRandomValues(a);
      let s = '';
      for (let i = 0; i < a.length; i++) s += a[i].toString(16).padStart(2, '0');
      return s;
    } catch (e) { return 'p' + Date.now().toString(16) + Math.random().toString(16).slice(2); }
  }
  function p2pIdBytes(hex) {
    const b = new Uint8Array(16);
    for (let i = 0; i < 16; i++) b[i] = parseInt(String(hex).substr(i * 2, 2) || '0', 16) || 0;
    return b;
  }
  function p2pBuildFrame(idHex, index, offset, payload) {
    const head = new Uint8Array(P2P_HEAD);
    head[0] = 0xf1; head[1] = 1;
    head.set(p2pIdBytes(idHex), 2);
    const dv = new DataView(head.buffer);
    dv.setUint32(18, index, false);
    dv.setUint32(22, offset, false);
    dv.setUint32(26, payload.length, false);
    const out = new Uint8Array(P2P_HEAD + payload.length);
    out.set(head, 0); out.set(payload, P2P_HEAD);
    return out;
  }
  function p2pParseFrame(u8) {
    if (!u8 || u8.length < P2P_HEAD || u8[0] !== 0xf1) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let id = '';
    for (let i = 2; i < 18; i++) id += u8[i].toString(16).padStart(2, '0');
    return {
      id: id,
      index: dv.getUint32(18, false),
      offset: dv.getUint32(22, false),
      length: dv.getUint32(26, false),
      payload: u8.subarray(P2P_HEAD),
    };
  }
  // 发送方：登记清单（并尝试开启本机文件服务，让对方能真正直连）
  async function p2pRegister(target, list, meta) {
    const id = p2pNewId();
    const entries = list.map((x) => ({ path: x.path, name: x.name, size: x.file.size }));
    const size = entries.reduce((s, e) => s + (e.size || 0), 0);
    const isFolder = !!(meta && meta.isFolder);
    const folderName = (meta && meta.folderName) || '';
    const name = isFolder ? folderName : (list[0] && list[0].name) || '';
    let host = null;
    // 拿到本机真实路径就能让对方直连（完全不经过服务器）；拿不到就只走内存中转
    const absList = list.map((x) => {
      try {
        if (window.api && window.api.getPathForFile) {
          const p = window.api.getPathForFile(x.file) || '';
          if (p) return p;
        }
      } catch (e) {}
      try { return (x.file && x.file.path) ? String(x.file.path) : ''; } catch (e) { return ''; }
    });
    if (window.api && window.api.p2pHost && absList.every((a) => !!a)) {
      try {
        const r = await window.api.p2pHost({
          token: id,
          files: list.map((x, i) => ({ absPath: absList[i], name: x.name, size: x.file.size })),
        });
        if (r && r.ok) host = { port: r.port, ips: r.ips || [], token: id };
      } catch (e) { host = null; }
    }
    p2pSources.set(id, { files: list.map((x, i) => ({ file: x.file, path: x.path, name: x.name, size: x.file.size, absPath: absList[i] || '' })), isFolder, folderName, name, size });
    setTimeout(() => { p2pSources.delete(id); }, 6 * 60 * 60 * 1000); // 6 小时后释放本机文件引用
    ws.send(JSON.stringify({
      type: 'p2p_register', id, entries, host,
      chatType: target.type,
      to: target.type === 'private' ? target.peer : '',
      groupId: target.type === 'group' ? target.peer : '',
      groupName: target.type === 'group' ? target.name : '',
      name, size, isFolder, folderName, fileCount: entries.length,
    }));
    return { id, name, size, isFolder, folderName, fileCount: entries.length };
  }
  function p2pQuery(id) {
    return new Promise((resolve, reject) => {
      if (!ws || ws.readyState !== 1) { reject(new Error('未连接')); return; }
      p2pInfoWaiters.set(id, resolve);
      ws.send(JSON.stringify({ type: 'p2p_query', id }));
      setTimeout(() => {
        if (p2pInfoWaiters.has(id)) { p2pInfoWaiters.delete(id); reject(new Error('查询超时')); }
      }, 8000);
    });
  }
  // 接收方：拿到清单后开始下载（先直连，失败再中转）
  async function p2pDownload(f, key) {
    const st = dlState(key);
    if (st.state === 'downloading') return;
    // 旧壳（无 P2P 主进程能力）只能退化成浏览器下载，会弹系统「另存为」——明确提示升级，别让人误以为还要再保存一次
    if (window.api && !window.api.p2pFetchDirect && !window.api.p2pStageWrite) {
      toast('当前客户端较旧：接收会弹「另存为」，升级到新版后点击文件可直接打开');
    }
    st.state = 'downloading'; st.percent = 0; st.savePath = '';
    syncDlCards(key);
    const id = f.transferId;
    let info = null;
    try { info = await p2pQuery(id); }
    catch (e) { setDl(key, { state: 'error', percent: 0 }, false); toast('无法获取传输信息：' + (e && e.message || e)); return; }
    if (!info || !info.ok) {
      setDl(key, { state: 'error', percent: 0 }, false);
      toast('该文件已过期或无法接收，请让对方重新发送');
      return;
    }
    const entries = info.entries || [];
    const isFolder = !!info.isFolder;
    const folderName = info.folderName || f.folderName || f.name;
    const total = entries.reduce((s, e) => s + (Number(e.size) || 0), 0);
    p2pJobs.set(id, { key, entries, received: 0, total, isFolder, folderName });
    // ① 直连发送方电脑（真正的点对点，服务器完全不参与）
    if (window.api && window.api.p2pFetchDirect && info.host && info.host.ips && info.host.ips.length) {
      const bases = info.host.ips.map((ip) => 'http://' + ip + ':' + (info.host.port || 46100) + '/p2p/' + (info.host.token || id));
      try {
        const r = await window.api.p2pFetchDirect({ id, bases, entries, isFolder, folderName });
        if (r && r.ok) {
          p2pJobs.delete(id);
          setDl(key, { state: 'done', percent: 100, savePath: r.path || '', folderPath: isFolder ? (r.path || '') : '' }, true);
          try { ws.send(JSON.stringify({ type: 'p2p_ack', id, ok: true })); } catch (e) {}
          toast(isFolder ? ('文件夹已接收：' + (r.path || '')) : ('文件已接收：' + (r.path || '')));
          return;
        }
      } catch (e) { /* 直连失败 → 走中转 */ }
    }
    // ② 回退：服务端内存中转（不落盘）
    toast('直连不通，正在通过服务器中转…');
    // 断点续传：先问主进程暂存区已收到多少字节，让发送方从断点推，已收部分不重传
    let resume = [];
    let already = 0;
    if (window.api && window.api.p2pStageProgress) {
      try {
        const pr = await window.api.p2pStageProgress({ id, entries });
        if (pr && Array.isArray(pr.resume)) {
          resume = pr.resume.map((n) => Math.max(0, Number(n) || 0));
          already = resume.reduce((s, n) => s + n, 0);
        }
      } catch (e) {}
    }
    p2pJobs.set(id, { key, entries, received: already, total, isFolder, folderName });
    try { ws.send(JSON.stringify({ type: 'p2p_pull', id, resume })); } catch (e) {}
    // 中转等待采用两段式：以前 30 秒就判"对方离线"太武断——700MB 文件夹切片多、对方机器慢时，
    // 30 秒一帧没到很正常，结果被误判失败。现在 30 秒只提示，150 秒仍无数据才判失败。
    setTimeout(() => {
      const job = p2pJobs.get(id);
      if (job && dlState(key).state === 'downloading' && job.received === already) {
        toast('正在等待对方推送，请让对方保持畅联开启（大文件夹准备较慢）…');
      }
    }, 30000);
    setTimeout(() => {
      const job = p2pJobs.get(id);
      if (job && dlState(key).state === 'downloading' && job.received === already) {
        p2pJobs.delete(id);
        setDl(key, { state: 'error', percent: 0 }, false);
        toast('接收超时：对方可能离线或未保持客户端开启，请让对方重新发送');
      }
    }, 150000);
  }
  // 接收方：处理服务端中转过来的二进制帧
  function p2pOnFrame(u8) {
    const fr = p2pParseFrame(u8);
    if (!fr) return;
    const job = p2pJobs.get(fr.id);
    if (!job) return;
    const ent = job.entries[fr.index] || {};
    const name = ent.name || ('part' + fr.index);
    const payload = fr.payload.slice();
    job.received += payload.length;
    if (window.api && window.api.p2pStageWrite) {
      window.api.p2pStageWrite({ id: fr.id, index: fr.index, name, offset: fr.offset, data: payload })
        .catch(() => {});
    } else {
      // 没有主进程暂存能力（网页版 / 旧壳）：先在内存里攒着，最后用浏览器下载落盘
      if (job.received > 400 * 1024 * 1024) {
        p2pJobs.delete(fr.id);
        setDl(job.key, { state: 'error', percent: 0 }, false);
        toast('文件过大，请让对方用桌面客户端发送');
        return;
      }
      if (!p2pMem.has(fr.id)) p2pMem.set(fr.id, new Map());
      const mm = p2pMem.get(fr.id);
      if (!mm.has(fr.index)) mm.set(fr.index, { name: name, path: ent.path || '', chunks: [] });
      mm.get(fr.index).chunks.push(payload);
    }
    const pct = job.total ? Math.min(99, Math.floor(job.received / job.total * 100)) : 0;
    setDl(job.key, { state: 'downloading', percent: pct }, false);
  }
  // 接收方：中转结束 → 合并到下载目录
  function p2pOnComplete(id) {
    const job = p2pJobs.get(id);
    if (!job) return;
    p2pJobs.delete(id);
    if (job.received === 0) {
      setDl(job.key, { state: 'error', percent: 0 }, false);
      toast('接收失败：对方没有推送数据，请让其重新发送');
      return;
    }
    if (!window.api || !window.api.p2pStageFinish) {
      // 降级：内存里的分片直接交给浏览器下载
      const mm = p2pMem.get(id);
      p2pMem.delete(id);
      if (!mm || !mm.size) { setDl(job.key, { state: 'error', percent: 0 }, false); toast('接收失败：数据不完整'); return; }
      try {
        mm.forEach((info) => {
          const blob = new Blob(info.chunks, { type: 'application/octet-stream' });
          const base = (info.path || '').split('/').filter(Boolean).pop() || info.name;
          saveBlob(blob, base);
        });
        setDl(job.key, { state: 'done', percent: 100, savePath: '' }, true);
        toast('文件已接收（浏览器已保存到下载目录）');
      } catch (e) {
        setDl(job.key, { state: 'error', percent: 0 }, false);
        toast('接收失败：' + (e && e.message || e));
      }
      return;
    }
    window.api.p2pStageFinish({ id, entries: job.entries, isFolder: job.isFolder, folderName: job.folderName })
      .then((r) => {
        if (r && r.ok) {
          // 收齐后清掉中转暂存，避免同一 id 下次误读到旧字节
          if (window.api && window.api.p2pStageClear) { try { window.api.p2pStageClear(id); } catch (e) {} }
          setDl(job.key, { state: 'done', percent: 100, savePath: r.path || '', folderPath: job.isFolder ? (r.path || '') : '' }, true);
          try { ws.send(JSON.stringify({ type: 'p2p_ack', id, ok: true })); } catch (e) {}
          toast(job.isFolder ? ('文件夹已接收：' + (r.path || '')) : ('文件已接收：' + (r.path || '')));
        } else {
          setDl(job.key, { state: 'error', percent: 0 }, false);
          toast('接收失败：' + ((r && r.error) || '未知错误'));
        }
      })
      .catch(() => setDl(job.key, { state: 'error', percent: 0 }, false));
  }
  // 发送方：收到中转请求 → 把本机文件切成帧推给服务器（只走内存）
  async function p2pPush(id, resume) {
    const src = p2pSources.get(id);
    if (!src) {
      // 本机已找不到这份文件（比如发送方重启过）→ 明确告诉接收方，别让它空等
      try { ws.send(JSON.stringify({ type: 'p2p_error', id, error: '发送方已找不到该文件，请重新发送' })); } catch (e) {}
      return;
    }
    const resumeArr = Array.isArray(resume) ? resume : [];
    try {
      for (let i = 0; i < src.files.length; i++) {
        const it = src.files[i];
        const f = it.file;
        // 断点续传：从接收方已收到的字节开始推；越界则清零重发
        let off = Math.max(0, Number(resumeArr[i]) || 0);
        if (off >= f.size) off = 0;
        while (off < f.size) {
          const end = Math.min(f.size, off + P2P_CHUNK);
          const buf = new Uint8Array(await f.slice(off, end).arrayBuffer());
          // 背压：WebSocket 发送缓冲超过 4MB 就歇一下，等对方/服务端消费掉再继续。
          // 700MB 文件夹约 1400 帧，一口气全塞进去会把缓冲区撑爆，导致帧丢失、接收方卡 0% 或失败。
          let guard = 0;
          while (ws.bufferedAmount > 4 * 1024 * 1024) {
            if (ws.readyState !== 1) throw new Error('连接已断开');
            if (++guard > 400) throw new Error('发送缓冲长时间未释放');
            await new Promise((r) => setTimeout(r, 50));
          }
          ws.send(p2pBuildFrame(id, i, off, buf));
          off = end;
        }
        if (f.size === 0) ws.send(p2pBuildFrame(id, i, 0, new Uint8Array(0)));
      }
      ws.send(JSON.stringify({ type: 'p2p_done', id }));
    } catch (e) {
      // 推流中断要明确告诉接收方，别让它傻等 150 秒超时
      try { ws.send(JSON.stringify({ type: 'p2p_error', id, error: '发送中断：' + ((e && e.message) || e) })); } catch (e2) {}
      try { ws.send(JSON.stringify({ type: 'p2p_done', id })); } catch (e2) {}
    }
  }

  // 直连下载进度回推（主进程按文件个数推进度）
  if (window.api && window.api.onP2pProgress) {
    window.api.onP2pProgress((d) => {
      if (!d || !d.id) return;
      const job = p2pJobs.get(d.id);
      if (!job) return;
      const pct = Math.max(0, Math.min(99, Number(d.percent) || 0));
      setDl(job.key, { state: 'downloading', percent: pct }, false);
    });
  }

  // ---------- 发送文件：P2P 直传优先（文件留在发送方电脑，服务器零落盘），失败再退回服务器中转 ----------
  // 只有桌面新壳才有本机文件访问能力，网页版/旧壳自动走老链路（上传到服务器）
  function p2pCapable() {
    return !!(window.api && window.api.p2pHost && window.api.getPathForFile && window.api.p2pFetchDirect);
  }
  // 统一的进度上下文
  function transferCtx(target, fileId, name, size) {
    const base = {
      chatType: target.type, fileId, name, size,
      to: target.type === 'private' ? target.peer : '',
      groupId: target.type === 'group' ? target.peer : '',
      groupName: target.type === 'group' ? target.name : '',
    };
    let lastPct = 0, lastAt = 0;
    const emit = (percent, phase) => {
      putTransfer(Object.assign({}, base, { percent, phase }), true);
      sendProgress(target, fileId, name, size, percent, phase);
    };
    const tick = (pct) => {
      const now = Date.now();
      if (pct < 100 && (pct - lastPct < 5 || now - lastAt < 250)) return; // 节流：≥5% 且 ≥250ms
      lastPct = pct; lastAt = now;
      emit(pct, 'progress');
    };
    const fail = (tip) => {
      emit(Math.max(0, lastPct), 'error');
      setTimeout(() => dropTransfer(fileId), 3500);
      appAlert(tip);
    };
    return { base, emit, tick, fail };
  }
  // 老链路：文件先上传到服务器（网页版 / P2P 不可用时兜底）
  function legacyUploadAndSend(file, meta, target, fileId, ctx) {
    const folder = meta && meta.isFolder ? meta : null;
    const displayName = folder ? (folder.folderName || file.name) : file.name;
    const xhr = new XMLHttpRequest();
    xhr.open('POST', BASE + '/upload', true);
    xhr.setRequestHeader('Authorization', 'Bearer ' + token);
    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable || !e.total) return;
      ctx.tick(Math.min(99, Math.floor(e.loaded / e.total * 100)));
    };
    xhr.onload = () => {
      let res = {};
      try { res = JSON.parse(xhr.responseText); } catch (e) {}
      if (xhr.status < 200 || xhr.status >= 300 || res.error) { ctx.fail('上传失败：' + (res.error || ('HTTP ' + xhr.status))); return; }
      ctx.emit(100, 'done');
      const metaOut = folder ? {
        isFolder: true,
        folderName: folder.folderName || String(file.name || '').replace(/\.zip$/i, ''),
        fileCount: folder.fileCount || 0,
      } : {};
      const payload = { type: target.type, fileId, file: Object.assign({ url: res.url, name: res.name, size: res.size, mime: res.mime }, metaOut), text: '' };
      if (target.type === 'private') payload.to = target.peer;
      else if (target.type === 'group') { payload.groupId = target.peer; payload.groupNick = gm(target.peer).myNick || ''; }
      ws.send(JSON.stringify(payload));
      setTimeout(() => dropTransfer(fileId), 8000); // 兜底：正式消息没回来也不留孤儿进度条
    };
    xhr.onerror = () => ctx.fail('上传失败，请检查网络后重试');
    xhr.ontimeout = () => ctx.fail('上传超时，请重试');
    const fd = new FormData(); fd.append('file', file);
    xhr.send(fd);
  }
  // 老链路：文件夹逐个文件上传到服务器
  function legacyUploadFolderAndSend(files, folderName, target, fileId, ctx) {
    const prefix = folderName + '/';
    const total = files.reduce((s, x) => s + ((x.file && x.file.size) || 0), 0);
    const entries = [];
    let doneBytes = 0;
    const uploadOne = (x) => new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', BASE + '/upload', true);
      xhr.setRequestHeader('Authorization', 'Bearer ' + token);
      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable || !e.total) return;
        ctx.tick(Math.min(99, Math.floor((doneBytes + e.loaded) / (total || 1) * 100)));
      };
      xhr.onload = () => {
        let res = {};
        try { res = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhr.status < 200 || xhr.status >= 300 || res.error) { reject(new Error(res.error || ('HTTP ' + xhr.status))); return; }
        doneBytes += (x.file && x.file.size) || 0;
        const rel = x.path.indexOf(prefix) === 0 ? x.path.slice(prefix.length) : x.path;
        entries.push({ path: rel, url: res.url, name: res.name, size: res.size, mime: res.mime });
        ctx.tick(Math.min(99, Math.floor(doneBytes / (total || 1) * 100)));
        resolve();
      };
      xhr.onerror = () => reject(new Error('上传失败，请检查网络后重试'));
      xhr.ontimeout = () => reject(new Error('上传超时，请重试'));
      const fd = new FormData(); fd.append('file', x.file);
      xhr.send(fd);
    });
    (async () => {
      try {
        for (const x of files) await uploadOne(x);
        ctx.emit(100, 'done');
        const file = { isFolder: true, folderName, folderId: fileId, fileCount: entries.length, size: total, entries };
        const payload = { type: target.type, fileId, file, text: '' };
        if (target.type === 'private') payload.to = target.peer;
        else if (target.type === 'group') { payload.groupId = target.peer; payload.groupNick = gm(target.peer).myNick || ''; }
        ws.send(JSON.stringify(payload));
        setTimeout(() => dropTransfer(fileId), 8000);
      } catch (err) {
        ctx.fail('文件夹上传失败：' + (err && err.message || err));
      }
    })();
  }

  function uploadAndSend(file, meta) {
    if (!ws || ws.readyState !== 1) { appAlert('连接中，请稍候'); return; }
    const target = sessions[current]; // 上传开始时锁定目标会话，避免上传途中切会话把文件发错人
    if (!target) return;
    const fileId = 'f' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const ctx = transferCtx(target, fileId, file.name, file.size);
    ctx.emit(0, 'start');
    if (!p2pCapable()) { legacyUploadAndSend(file, meta, target, fileId, ctx); return; }
    // P2P 直传：文件留在本机，服务器只登记一份清单（不存字节）
    (async () => {
      try {
        const reg = await p2pRegister(target, [{ file: file, path: file.name, name: file.name }], { isFolder: false });
        // 图片/视频：本地生成缩略图一起发（仅几十KB，原文件仍点对点直传，不经服务器落盘）
        const kind = mediaKind(file);
        const thumb = kind ? await makeThumb(file, kind) : '';
        ctx.emit(100, 'done');
        const fileMeta = { transferId: reg.id, name: reg.name, size: reg.size, mime: file.type || '' };
        if (thumb) fileMeta.thumb = thumb;
        const payload = { type: target.type, fileId, file: fileMeta, text: '' };
        if (target.type === 'private') payload.to = target.peer;
        else if (target.type === 'group') { payload.groupId = target.peer; payload.groupNick = gm(target.peer).myNick || ''; }
        ws.send(JSON.stringify(payload));
        setTimeout(() => dropTransfer(fileId), 8000);
      } catch (e) {
        legacyUploadAndSend(file, meta, target, fileId, ctx); // 直传登记失败 → 退回服务器中转
      }
    })();
  }

  // ---------- 真实文件夹传输：保留目录结构，不打包压缩包 ----------
  function uploadFolderAndSend(items, folderName) {
    if (!ws || ws.readyState !== 1) { appAlert('连接中，请稍候'); return; }
    const target = sessions[current];
    if (!target) return;
    const files = (items || []).filter((x) => x && !x.dir && x.file);
    if (!files.length) { appAlert('文件夹里没有可发送的文件'); return; }
    const prefix = folderName + '/';
    const total = files.reduce((s, x) => s + ((x.file && x.file.size) || 0), 0);
    const fileId = 'f' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
    const ctx = transferCtx(target, fileId, folderName, total);
    ctx.emit(0, 'start');
    // 清单条目：path 为文件夹内相对路径（不含顶层目录名），接收端据此还原目录结构
    const list = files.map((x) => {
      const raw = String(x.path || '');
      const rel = raw.indexOf(prefix) === 0 ? raw.slice(prefix.length) : raw;
      const segs = rel.split('/').filter(Boolean);
      return { file: x.file, path: rel, name: segs[segs.length - 1] || (x.file && x.file.name) || 'file' };
    });
    if (!p2pCapable()) { legacyUploadFolderAndSend(files, folderName, target, fileId, ctx); return; }
    (async () => {
      try {
        const reg = await p2pRegister(target, list, { isFolder: true, folderName: folderName });
        ctx.emit(100, 'done');
        const file = {
          transferId: reg.id, isFolder: true, folderName: folderName, folderId: fileId,
          fileCount: list.length, size: total,
          entries: list.map((e) => ({ path: e.path, name: e.name, size: e.file.size })),
        };
        const payload = { type: target.type, fileId, file, text: '' };
        if (target.type === 'private') payload.to = target.peer;
        else if (target.type === 'group') { payload.groupId = target.peer; payload.groupNick = gm(target.peer).myNick || ''; }
        ws.send(JSON.stringify(payload));
        setTimeout(() => dropTransfer(fileId), 8000);
      } catch (e) {
        legacyUploadFolderAndSend(files, folderName, target, fileId, ctx);
      }
    })();
  }

  // ---------- @ 提醒 ----------
  msgInput.addEventListener('input', () => {
    const val = msgInput.value;
    const atIdx = val.lastIndexOf('@');
    const s = sessions[current];
    const isGroup = s && s.type === 'group';
    if ((current === 'public' || isGroup) && atIdx >= 0 && (atIdx === 0 || /\s/.test(val[atIdx - 1])) && !/\s/.test(val.slice(atIdx + 1))) {
      showMention(atIdx, isGroup ? s : null);
    } else closeMention();
  });
  function showMention(atIdx, groupSession) {
    mentionPanel.innerHTML = '';
    let others;
    if (groupSession) {
      // 群聊：只列本群成员（含离线者，排除自己和已隐藏的管理员）；姓名映射与群详情一致
      const members = groupSession.members || [];
      others = members.filter((u) => u !== me.username && u !== 'admin').map((u) => {
        const info = lastOnline.find((x) => x.username === u);
        return { username: u, name: info ? info.name : u, color: (info && info.color) || '#7a869a' };
      });
    } else {
      others = lastOnline.filter((u) => u.username !== me.username);
    }
    if (!others.length) { closeMention(); return; }
    others.forEach((u) => {
      const it = document.createElement('div'); it.className = 'mention-item';
      const av = document.createElement('span'); av.className = 'avatar'; av.style.width = '22px'; av.style.height = '22px'; av.style.fontSize = '11px'; av.textContent = u.name.slice(0, 1); av.style.background = nameColor(u.name);
      const tx = document.createElement('span'); tx.textContent = u.name;
      it.appendChild(av); it.appendChild(tx);
      it.onclick = () => {
        const val = msgInput.value;
        msgInput.value = val.slice(0, atIdx) + '@' + u.name + ' ';
        closeMention(); msgInput.focus();
      };
      mentionPanel.appendChild(it);
    });
    mentionPanel.classList.remove('hidden');
    // 贴着输入框上方定位（fixed），左边缘与输入框对齐；不再飘到窗口左侧
    try {
      const r = msgInput.getBoundingClientRect();
      const ph = mentionPanel.offsetHeight;
      let left = r.left;
      if (left + mentionPanel.offsetWidth > window.innerWidth - 8) left = window.innerWidth - mentionPanel.offsetWidth - 8;
      mentionPanel.style.left = Math.max(8, left) + 'px';
      mentionPanel.style.top = Math.max(8, r.top - ph - 8) + 'px';
    } catch (e) {}
  }
  function closeMention() { mentionPanel.classList.add('hidden'); }

  // ---------- 事件 ----------
  sendBtn.onclick = sendText;
  // 回车直接发送：排除中文输入法组合/选字中的回车（避免把没上屏的拼音误发），并阻止默认行为
  msgInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.isComposing || e.keyCode === 229) return;
    if (e.shiftKey) return; // Shift+回车：换行
    e.preventDefault();
    sendText();
  });
  fileBtn.onclick = () => fileInput.click();
  fileInput.onchange = () => {
    if (fileInput.files && fileInput.files.length) {
      Array.from(fileInput.files).forEach((f) => addPending(f));
      toast('已添加 ' + fileInput.files.length + ' 个待发送附件，点「发送」后发出');
    }
    fileInput.value = '';
  };
  // 屏幕截图：仅桌面壳可用；收到 PNG dataURL 后转成 File 走同一条上传链路
  if ($('shotBtn')) {
    if (window.api && window.api.hasScreenshot) {
      $('shotBtn').onclick = () => {
        if (window.api.startScreenshot) window.api.startScreenshot().then((r) => {
          if (r && r.error) appAlert('截图失败：' + r.error);
        }).catch(() => appAlert('截图启动失败'));
      };
      window.api.onScreenshot((dataUrl) => {
        try {
          const bin = atob(dataUrl.split(',')[1] || '');
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          const d = new Date(), p = (n) => (n < 10 ? '0' + n : n);
          const name = '截图_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.png';
          addPending(new File([bytes], name, { type: 'image/png' }));
        } catch (e) { appAlert('截图处理失败：' + (e && e.message || e)); }
      });
    } else {
      $('shotBtn').classList.add('hidden'); // 网页版/旧壳没有原生截图能力
    }
  }
  // ---------- 拖拽发送（Electron / 浏览器通用） ----------
  // 旧版只在「识别到 Files 类型」时才 preventDefault：Electron 从资源管理器拖入时
  // 某些情况 dataTransfer.types 为空，浏览器就会把文件当成 file:// 导航打开，
  // 表现正是「拖进去没反应」。这里改为无条件阻止默认行为 + 多重兜底。
  let dragDepth = 0;
  let dragHideTimer = null;
  let toastTimer = null;
  function toast(text) {
    let el = $('dropToast');
    if (!el) { el = document.createElement('div'); el.id = 'dropToast'; el.className = 'drop-toast hidden'; document.body.appendChild(el); }
    el.textContent = text; el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 900);
  }
  function showDrop() {
    if (dragHideTimer) { clearTimeout(dragHideTimer); dragHideTimer = null; }
    // 把高亮框定位到输入框区域（composer-inner），不遮住上方聊天内容
    const box = document.querySelector('.composer-inner');
    if (box) {
      const r = box.getBoundingClientRect();
      dropZone.style.left = r.left + 'px';
      dropZone.style.top = r.top + 'px';
      dropZone.style.width = r.width + 'px';
      dropZone.style.height = r.height + 'px';
    }
    dropZone.classList.remove('hidden');
  }
  function hideDrop() { dropZone.classList.add('hidden'); }
  ['dragenter', 'dragover', 'dragleave', 'drop'].forEach((type) => {
    window.addEventListener(type, (e) => {
      e.preventDefault(); // 关键：不让 Chromium/Electron 自己处理拖放（会导航到 file://）
      if (e.stopPropagation) e.stopPropagation();
      if (type === 'dragenter') { dragDepth++; showDrop(); }
      else if (type === 'dragover') { if (dragDepth === 0) dragDepth = 1; showDrop(); }
      else if (type === 'dragleave') {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragHideTimer) clearTimeout(dragHideTimer);
        dragHideTimer = setTimeout(() => { if (dragDepth <= 0) { dragDepth = 0; hideDrop(); } }, 150);
      } else {
        dragDepth = 0; hideDrop();
        if (dragHideTimer) { clearTimeout(dragHideTimer); dragHideTimer = null; }
        const dt = e.dataTransfer;
        if (!dt) { toast('没识别到文件，请点输入框左侧 📎 按钮选择'); return; }
        handleDrop(dt);
      }
    }, false);
  });
  window.addEventListener('dragend', () => { dragDepth = 0; hideDrop(); });
  window.addEventListener('blur', () => { dragDepth = 0; hideDrop(); });
  function handleDrop(dt) {
    const direct = dt.files ? Array.from(dt.files).filter(Boolean) : [];
    const items = dt.items ? Array.from(dt.items) : [];
    let hasDir = false;
    const entries = [];
    items.forEach((it) => {
      try {
        if (it.kind !== 'file' || !it.webkitGetAsEntry) return;
        const en = it.webkitGetAsEntry();
        if (!en) return;
        entries.push(en);
        if (en.isDirectory) hasDir = true;
      } catch (err) { /* 某些环境不支持 entry，走 files 兜底 */ }
    });
    if (hasDir && entries.length) { handleEntries(entries, direct); return; }
    if (direct.length) { handleFileList(direct); return; }
    // 兜底 1：dt.files 为空但 items 里有文件（Electron 跨进程拖放偶发）
    const fallback = items.map((it) => { try { return it.kind === 'file' ? it.getAsFile() : null; } catch (e) { return null; } }).filter(Boolean);
    if (fallback.length) { handleFileList(fallback); return; }
    // 兜底 2：只拿到 entries（既没有 files 也没有 getAsFile）
    if (entries.length) { handleEntries(entries, []); return; }
    toast('没识别到文件，请点输入框左侧 📎 按钮选择');
  }
  function handleEntries(entries, direct) {
    // 大文件夹（几万文件）读取需要时间，绝不能再用 5 秒兜底把占位 File 发出去：
    // 浏览器给目录生成的占位 File 只有 4KB/0B，一旦发出并被标记 _sent，
    // 真正读完的文件夹清单就会被丢弃 —— 这正是"9.88GB 显示 0B"的根因。
    toast('正在读取文件夹清单…（文件较多时请稍候）');
    readEntriesTree(entries, (n) => {
      if (n > 0 && n % 500 === 0) toast('正在读取文件清单… 已读到 ' + n + ' 项');
    }).then(async (items) => {
      const usable = items.filter((x) => x.dir || x.file);
      if (!usable.length) {
        if (direct.length) { handleFileList(direct); return; }
        toast('文件夹里没有可发送的文件'); return;
      }
      const topDirs = entries.filter((e) => e.isDirectory);
      try {
        for (const dir of topDirs) {
          const prefix = dir.name + '/';
          const sub = usable.filter((x) => x.path.indexOf(prefix) === 0);
          const filesIn = sub.filter((x) => !x.dir);
          if (!filesIn.length) { toast('「' + dir.name + '」是空文件夹，已跳过'); continue; }
          // 真实文件夹传输：逐个文件上传，保留目录结构，不打包成压缩包
          const totalSize = filesIn.reduce((s, x) => s + ((x.file && x.file.size) || 0), 0);
          const placeholder = new File([new Blob([])], dir.name, { type: 'application/octet-stream' });
          addPending(placeholder, { isFolder: true, folderName: dir.name, fileCount: filesIn.length, totalSize, folderItems: filesIn });
        }
        const loose = usable.filter((x) => !x.dir && !topDirs.some((d) => x.path.indexOf(d.name + '/') === 0));
        if (loose.length) toast('已接收 ' + loose.length + ' 个文件，点「发送」后发出');
        loose.forEach((x) => addPending(x.file));
      } catch (err) {
        toast('文件夹读取失败：' + (err && err.message || err));
      }
    });
  }
  function handleFileList(files) {
    if (!files || !files.length) return;
    Array.from(files).forEach((f) => addPending(f));
    toast('已添加 ' + files.length + ' 个待发送附件，点「发送」后发出');
  }
  // 递归读目录树，保留相对路径（原来的 readAllEntries 只拿 File，丢掉了目录结构）
  // 关键：绝不能用固定 30 秒硬超时。48891 个文件的文件夹读不完就会被强制
  // 截断，累加出来的大小≈0，于是卡片显示 0B / 4KB。改为“空闲检测”：
  // 只要还在持续读到文件就一直等，连续 15 秒没有任何新条目才判定读完；
  // 另设 10 分钟硬上限防止极端死循环。单文件超时也从 8 秒放宽到 60 秒。
  function readEntriesTree(entries, onProgress) {
    return new Promise((resolve) => {
      const out = [];
      let pending = 1;
      let done = false;
      let lastActivity = Date.now();
      const startedAt = Date.now();
      const IDLE_MS = 15000;
      const HARD_MS = 10 * 60 * 1000;
      const touch = () => { lastActivity = Date.now(); };
      let watcher = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (watcher) clearInterval(watcher);
        resolve(out);
      };
      watcher = setInterval(() => {
        const now = Date.now();
        if (typeof onProgress === 'function') onProgress(out.length);
        if (now - lastActivity > IDLE_MS) { finish(); return; }        // 长时间无进展 → 读完/卡死
        if (now - startedAt > HARD_MS) { finish(); return; }            // 10 分钟绝对上限
      }, 300);
      const dec = () => { if (--pending === 0) finish(); };
      const walk = (entry, prefix) => {
        pending++;
        touch();
        const path = prefix ? prefix + '/' + entry.name : entry.name;
        if (entry.isFile) {
          let settled = false;
          const fin = (f) => {
            if (settled) return;
            settled = true;
            touch();
            if (f) out.push({ path, file: f, dir: false });
            dec();
          };
          try { entry.file(fin, () => fin(null)); } catch (e) { fin(null); }
          setTimeout(() => fin(null), 60000); // 单文件兜底放宽到 60 秒（海量并发下 8 秒太短）
        } else if (entry.isDirectory) {
          out.push({ path: path + '/', dir: true }); // 空目录也写进清单
          touch();
          try {
            const reader = entry.createReader();
            const readBatch = () => {
              try {
                reader.readEntries((batch) => {
                  touch();
                  if (!batch || !batch.length) { dec(); return; }
                  batch.forEach((b) => walk(b, path)); readBatch();
                }, () => dec());
              } catch (e) { dec(); }
            };
            readBatch();
          } catch (e) { dec(); }
        } else dec();
      };
      entries.forEach((e) => walk(e, '')); dec();
    });
  }
  // ---------- 文件卡片：右键菜单（下载到 / 多选）+ 多选批量下载 ----------
  let fileMultiMode = false;
  const selectedFiles = new Map(); // dlKey -> { f, name }
  function syncFileMultiUI() {
    document.querySelectorAll('.file-card[data-dl-key]').forEach((c) => {
      c.classList.toggle('multi-selected', selectedFiles.has(c.dataset.dlKey));
    });
    const bar = $('fileMultiBar');
    if (bar) {
      const n = selectedFiles.size;
      $('fileMultiCount').textContent = '已选 ' + n + ' 个文件';
      $('fileMultiDownload').disabled = n === 0;
    }
  }
  function toggleFileSelected(card) {
    if (!card || !card.dataset.dlKey) return;
    if (selectedFiles.has(card.dataset.dlKey)) selectedFiles.delete(card.dataset.dlKey);
    else selectedFiles.set(card.dataset.dlKey, { f: card._file, name: card.dataset.dlName, key: card.dataset.dlKey });
    syncFileMultiUI();
  }
  function setFileMultiMode(on) {
    fileMultiMode = on;
    if (!on) selectedFiles.clear();
    const bar = $('fileMultiBar'); if (bar) bar.classList.toggle('hidden', !on);
    document.body.classList.toggle('file-multi-mode', on);
    syncFileMultiUI();
    if (on) toast('点选要下载的文件，再点「下载选中」');
  }
  $('fileMultiCancel').onclick = () => setFileMultiMode(false);
  $('fileMultiDownload').onclick = () => {
    if (!selectedFiles.size) return;
    const list = Array.from(selectedFiles.values());
    setFileMultiMode(false);
    let i = 0;
    const next = () => {
      if (i >= list.length) return;
      const it = list[i++];
      startDownload(it.f, it.key);
      setTimeout(next, 400); // 错开触发，便于逐个看进度
    };
    next();
    toast('开始下载 ' + list.length + ' 个文件');
  };
  function showFileCtxMenu(x, y, f, key, card) {
    const menu = ctxMenu; ctxMsg = null; menu.innerHTML = '';
    const add = (label, fn, danger) => {
      const b = document.createElement('button'); b.textContent = label;
      if (danger) b.className = 'danger';
      b.onclick = () => { hideCtxMenu(); fn(); }; menu.appendChild(b);
    };
    const st = dlState(key);
    if (st.state === 'done' && canOpenLocal()) {
      add('打开文件', () => openDownloaded(f, st, key));
      add('重新下载', () => startDownload(f, key));
    } else add('下载到本地', () => startDownload(f, key));
    if (window.api && window.api.pickDownloadDir) add('下载到指定文件夹…', () => {
      window.api.pickDownloadDir().then((dir) => {
        if (!dir) return;
        startDownload(f, key);
        toast('将下载到：' + dir);
      });
    });
    if (st.state === 'done' && st.savePath && window.api && window.api.showInFolder) {
      add('打开所在文件夹', () => window.api.showInFolder(st.savePath));
    }
    add('复制文件名', () => { copyText(f.name || card.dataset.dlName || '文件'); toast('文件名已复制'); });
    add(fileMultiMode ? '取消多选该文件的选中' : '多选文件（批量下载）', () => {
      if (!fileMultiMode) setFileMultiMode(true);
      toggleFileSelected(card);
    });
    menu.style.left = Math.max(4, Math.min(x, window.innerWidth - 180)) + 'px';
    menu.style.top = Math.max(4, Math.min(y, window.innerHeight - menu.children.length * 36 - 12)) + 'px';
    menu.classList.remove('hidden');
  }

  // ---------- 消息右键菜单：复制 / 引用 / 粘贴 / 撤回 / 删除本机 ----------
  let ctxMsg = null;
  const ctxMenu = document.createElement('div');
  ctxMenu.className = 'msg-context-menu hidden';
  document.body.appendChild(ctxMenu);
  function hideCtxMenu() { ctxMenu.classList.add('hidden'); ctxMsg = null; }
  function copyText(txt) {
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).catch(() => {});
    else { const ta = document.createElement('textarea'); ta.value = txt; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch (e) {} document.body.removeChild(ta); }
  }
  function showCtxMenu(x, y, m, bubble) {
    ctxMsg = m; ctxMenu.innerHTML = '';
    const add = (label, fn, danger) => {
      const b = document.createElement('button'); b.textContent = label;
      if (danger) b.className = 'danger';
      b.onclick = () => { hideCtxMenu(); fn(); };
      ctxMenu.appendChild(b);
    };
    if (bubble) {
      const txt = m.text || bubble.innerText || '';
      if (txt) add('复制', () => { copyText(txt); toast('已复制到剪贴板'); });
      add('引用到输入框', () => {
        msgInput.value = (msgInput.value ? msgInput.value + '\n' : '') + '「' + (m.from || '') + '：' + txt.slice(0, 80) + '」\n';
        msgInput.focus();
      });
    }
    add('粘贴剪贴板内容', () => {
      if (navigator.clipboard && navigator.clipboard.readText) {
        navigator.clipboard.readText().then((t) => {
          msgInput.value = (msgInput.value ? msgInput.value + '\n' : '') + t;
          msgInput.focus();
        }).catch(() => { toast('读取剪贴板失败，请在输入框按 Ctrl+V 粘贴'); msgInput.focus(); });
      } else { toast('请在输入框按 Ctrl+V 粘贴'); msgInput.focus(); }
    });
    if (m.fromUser === me.username && !m.recalled) {
      add('撤回', () => { ws.send(JSON.stringify({ type: 'recall', id: m.id })); });
      add('删除本机记录', () => {
        const s = sessions[current]; if (!s) return;
        s.messages = s.messages.filter((x) => x !== m);
        renderMessages();
      }, true);
    }
    ctxMenu.style.left = Math.max(4, Math.min(x, window.innerWidth - 180)) + 'px';
    ctxMenu.style.top = Math.max(4, Math.min(y, window.innerHeight - ctxMenu.children.length * 36 - 12)) + 'px';
    ctxMenu.classList.remove('hidden');
  }
  messagesEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const fcard = e.target.closest('.file-card[data-dl-key]');
    if (fcard && fcard._file) { showFileCtxMenu(e.clientX, e.clientY, fcard._file, fcard.dataset.dlKey, fcard); return; }
    const node = e.target.closest('.msg[data-id]');
    if (!node) { hideCtxMenu(); return; }
    const m = sessions[current] && sessions[current].messages.find((x) => String(x.id) === node.getAttribute('data-id'));
    if (m) showCtxMenu(e.clientX, e.clientY, m, e.target.closest('.bubble'));
  });
  document.addEventListener('click', (e) => { if (ctxMenu && !ctxMenu.contains(e.target)) hideCtxMenu(); });
  window.addEventListener('blur', hideCtxMenu);

  // ---------- 设置面板（底部齿轮） ----------
  function refreshNotifyUI() {
    const nt = $('notifyToggle'), st = $('soundToggle');
    if (nt) nt.classList.toggle('on', notifyEnabled);
    if (st) st.classList.toggle('on', soundEnabled);
    const nb = $('settingsNotify'), sb = $('settingsSound');
    if (nb) nb.setAttribute('aria-pressed', String(notifyEnabled));
    if (sb) sb.setAttribute('aria-pressed', String(soundEnabled));
    const hint = $('notifyHint');
    if (hint && window.api && window.api.hasNativeNotify) {
      hint.textContent = !notifyEnabled ? '提示音已关闭：来新消息不再响铃，但托盘图标仍会闪烁提示未读。'
        : '来新消息时不弹窗、不显示内容：只响铃，托盘图标闪烁并显示未读条数。点托盘图标打开窗口、进入会话后才看到消息。';
    } else if (hint) {
      const perm = ('Notification' in window) ? Notification.permission : 'unsupported';
      hint.textContent = perm === 'denied'
        ? '浏览器通知权限被拒绝：请在地址栏左侧的锁形图标里允许通知（提示音仍可用）。'
        : (!notifyEnabled ? '通知已关闭，收到新消息不会弹窗或响铃。'
          : perm === 'unsupported' ? '当前浏览器不支持系统通知，仅播放提示音。'
          : '收到他人消息且你未打开该会话时，会弹出系统通知并播放铃声。');
    }
  }
  function openSettingsPanel() {
    if (!me) return;
    refreshNotifyUI();
    const name = me.name || me.username || '我';
    $('settingsName').textContent = name;
    $('settingsAvatar').textContent = name.slice(0, 1);
    $('settingsRole').textContent = me.role === 'admin' ? '管理员' : '普通成员';
    $('settingsServer').textContent = BASE;
    $('settingsVer').textContent = '畅联 v' + (window.__serverVersion || '');
    refreshAutoLoginUI();
    refreshAutoLaunchUI();
    refreshStorageUI();
    $('settingsAdmin').classList.toggle('hidden', me.role !== 'admin');
    $('settingsModal').classList.remove('hidden');
  }
  // 文件默认保存位置：仅桌面客户端（有 getDownloadDir）可见
  function refreshStorageUI() {
    const group = $('settingsStorageGroup'); if (!group) return;
    const api = window.api;
    if (!api || !api.getDownloadDir) { group.classList.add('hidden'); return; }
    group.classList.remove('hidden');
    api.getDownloadDir().then((dir) => { $('settingsStoragePath').textContent = dir || '系统「下载」文件夹'; });
  }
  $('settingsStorage').onclick = () => {
    const api = window.api;
    if (!api || !api.pickAndSetDownloadDir) { toast('当前版本不支持修改，请升级客户端'); return; }
    api.pickAndSetDownloadDir().then((dir) => {
      if (!dir) return;
      refreshStorageUI();
      toast('默认保存位置已改为：' + dir);
    });
  };
  // 打开存储位置：系统文件管理器打开默认保存目录
  $('settingsOpenDir').onclick = () => {
    const api = window.api;
    if (!api || !api.openDownloadDir) { toast('当前版本不支持，请升级客户端'); return; }
    closeSettingsPanel();
    Promise.resolve(api.openDownloadDir()).then((err) => { if (err) toast('打开失败：' + err); });
  };
  // 空间管理：桌面端开独立窗口（可拖出主程序、四角自由缩放）；网页版回退到内嵌弹窗
  $('settingsSpace').onclick = () => {
    const api = window.api;
    if (api && api.openSpaceWindow) {
      closeSettingsPanel();
      Promise.resolve(api.openSpaceWindow()).then((ok) => {
        if (!ok) { $('spaceModal').classList.remove('hidden'); loadSpaceInfo(); }
      });
      return;
    }
    closeSettingsPanel();
    $('spaceModal').classList.remove('hidden');
    loadSpaceInfo();
  };
  $('spaceClose').onclick = () => $('spaceModal').classList.add('hidden');
  $('spaceModal').addEventListener('click', (e) => { if (e.target === $('spaceModal')) $('spaceModal').classList.add('hidden'); });
  $('spaceRefresh').onclick = loadSpaceInfo;
  $('spaceOpenDir').onclick = () => {
    const api = window.api; if (!api || !api.openDownloadDir) return;
    Promise.resolve(api.openDownloadDir()).then((err) => { if (err) toast('打开失败：' + err); });
  };
  function fmtSizeGB(b) {
    if (!b) return '0 B';
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    if (b < 1073741824) return (b / 1048576).toFixed(1) + ' MB';
    return (b / 1073741824).toFixed(2) + ' GB';
  }
  function fmtTime(ms) {
    try {
      const d = new Date(ms), p = (n) => (n < 10 ? '0' + n : n);
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    } catch (e) { return ''; }
  }
  function loadSpaceInfo() {
    const api = window.api;
    const sum = $('spaceSummary'), list = $('spaceList');
    if (!api || !api.getStorageInfo) { sum.textContent = '当前版本不支持，请升级客户端'; return; }
    sum.textContent = '统计中…';
    Promise.resolve(api.getStorageInfo()).then((d) => {
      if (!d) { sum.textContent = '读取失败'; return; }
      $('spacePath').textContent = '位置：' + (d.dir || '—');
      sum.innerHTML = '已接收文件 <b>' + (d.count || 0) + '</b> 个，共占用 <b>' + fmtSizeGB(d.size) + '</b>' +
        (d.diskTotal ? '　｜　磁盘可用 <b>' + fmtSizeGB(d.diskFree) + '</b> / ' + fmtSizeGB(d.diskTotal) : '');
      list.innerHTML = '';
      if (!d.files || !d.files.length) { list.innerHTML = '<div class="space-empty">' + (d.exists ? '该文件夹暂无文件' : '文件夹尚不存在，收到文件后会自动创建') + '</div>'; return; }
      d.files.forEach((f) => {
        const row = document.createElement('div'); row.className = 'space-item';
        const nm = document.createElement('span'); nm.className = 'sp-name'; nm.textContent = f.name; nm.title = f.name;
        const sz = document.createElement('span'); sz.className = 'sp-size'; sz.textContent = fmtSizeGB(f.size);
        const tm = document.createElement('span'); tm.className = 'sp-time'; tm.textContent = fmtTime(f.mtime);
        const ob = document.createElement('button'); ob.className = 'sp-btn'; ob.textContent = '打开';
        ob.onclick = () => { if (api.openFile) Promise.resolve(api.openFile(f.path || '', f.name)).then((err) => { if (err) toast('打开失败：' + err); }); };
        const loc = document.createElement('button'); loc.className = 'sp-btn'; loc.textContent = '定位';
        loc.onclick = () => { if (api.showInFolder) api.showInFolder(f.path || ''); };
        row.appendChild(nm); row.appendChild(sz); row.appendChild(tm); row.appendChild(ob); row.appendChild(loc);
        if (api.trashStorageFiles) {
          const del = document.createElement('button'); del.className = 'sp-btn sp-del'; del.textContent = '清理';
          del.onclick = () => {
            appConfirm('确定清理「' + f.name + '」吗？\n\n文件会移入系统回收站（可恢复），不会永久删除。', () => {
              Promise.resolve(api.trashStorageFiles([f.name])).then((r) => {
                if (r && r.network) { toast('网络共享位置的文件不允许清理'); return; }
                if (r && r.ok && r.ok.length) { toast('已移入回收站：' + f.name); loadSpaceInfo(); }
                else toast('清理失败，文件可能已不存在');
              });
            });
          };
          row.appendChild(del);
        }
        list.appendChild(row);
      });
    });
  }
  function closeSettingsPanel() { $('settingsModal').classList.add('hidden'); }
  // 设置入口：桌面客户端开独立窗口（可拖出主程序、四角自由缩放）；网页版回退到内嵌弹窗
  menuBtn.onclick = () => {
    const api = window.api;
    if (api && api.openSettingsWindow) {
      Promise.resolve(api.openSettingsWindow()).then((ok) => { if (!ok) openSettingsPanel(); }).catch(() => openSettingsPanel());
      return;
    }
    openSettingsPanel();
  };
  $('settingsClose').onclick = closeSettingsPanel;
  $('settingsModal').addEventListener('click', (e) => { if (e.target === $('settingsModal')) closeSettingsPanel(); });
  function refreshAutoLoginUI() {
    const on = !!autoCred();
    $('autoLoginToggle').classList.toggle('on', on);
    $('settingsAutoLogin').setAttribute('aria-pressed', String(on));
    $('autoLoginHint').textContent = on
      ? '已开启：本机启动畅联自动登录（账号密码保存在本机，请勿在公用电脑开启）。'
      : '开启后本机启动畅联直接进入，无需每次输密码；仅在本机保存账号，退出登录会同时关闭。';
  }
  // 开机自启：仅桌面客户端可用（网页版隐藏该行）
  function refreshAutoLaunchUI() {
    const row = $('settingsAutoLaunch'), hint = $('autoLaunchHint');
    if (!row) return;
    const ok = !!(window.api && typeof window.api.getAutoLaunch === 'function');
    row.classList.toggle('hidden', !ok);
    if (hint) hint.classList.toggle('hidden', !ok);
    if (!ok) return;
    Promise.resolve(window.api.getAutoLaunch()).then((on) => {
      on = !!on;
      $('autoLaunchToggle').classList.toggle('on', on);
      row.setAttribute('aria-pressed', String(on));
      if (hint) hint.textContent = on
        ? '已开启：Windows 开机自动启动畅联；配合「自动登录」开机即直接进入，不用点任何东西。'
        : '开启后 Windows 开机自动运行畅联；建议同时开启上面的自动登录，才能真正免操作。';
    }).catch(() => {});
  }
  $('settingsAutoLaunch').onclick = () => {
    if (!window.api || typeof window.api.setAutoLaunch !== 'function') { toast('网页版不支持开机自启'); return; }
    const on = $('settingsAutoLaunch').getAttribute('aria-pressed') === 'true';
    Promise.resolve(window.api.setAutoLaunch(!on)).then((ok) => {
      if (ok === false) { toast('设置失败，请检查系统权限'); return; }
      toast(!on ? '已开启开机自动启动' : '已关闭开机自动启动');
      refreshAutoLaunchUI();
    }).catch(() => toast('设置失败，请检查系统权限'));
  };
  function closeAutoLoginModal() { $('autoLoginModal').classList.add('hidden'); }
  function saveAutoLogin() {
    const u = $('autoUserInput').value.trim(), p = $('autoPassInput').value;
    if (!u || !p) { appAlert('请输入账号和密码'); return; }
    const btn = $('autoLoginSave'); btn.disabled = true; btn.textContent = '验证中…';
    api('/login', { method: 'POST', body: JSON.stringify({ username: u, password: p }) }).then((res) => {
      btn.disabled = false; btn.textContent = '开启';
      if (!res.ok) { appAlert('账号或密码不正确，自动登录未开启'); return; }
      const cred = JSON.stringify({ username: u, password: p });
      localStorage.setItem(AUTO_KEY, cred);
      localStorage.setItem(REMEMBER_KEY, cred); // 自动登录隐含记住密码，保持登录页勾选框同步
      closeAutoLoginModal();
      toast('已开启自动登录');
      refreshAutoLoginUI();
    }).catch(() => { btn.disabled = false; btn.textContent = '开启'; appAlert('连不上服务端，请稍后重试'); });
  }
  $('autoLoginSave').onclick = saveAutoLogin;
  $('autoLoginClose').onclick = closeAutoLoginModal;
  $('autoLoginModal').addEventListener('click', (e) => { if (e.target === $('autoLoginModal')) closeAutoLoginModal(); });
  $('autoLoginModal').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveAutoLogin(); });
  $('settingsAutoLogin').onclick = () => {
    if (autoCred()) {
      localStorage.removeItem(AUTO_KEY);
      toast('已关闭自动登录');
      refreshAutoLoginUI();
    } else {
      if (!me) { appAlert('请先登录'); return; }
      $('autoUserInput').value = me.username;
      $('autoPassInput').value = '';
      $('autoLoginModal').classList.remove('hidden');
      $('autoPassInput').focus();
    }
  };
  $('settingsPwd').onclick = () => { closeSettingsPanel(); openChangePwd(); };
  $('settingsNotify').onclick = () => {
    notifyEnabled = !notifyEnabled;
    try { localStorage.setItem('chat_notify_enabled', notifyEnabled ? '1' : '0'); } catch (e) {}
    if (notifyEnabled) requestNotifyPermission();
    refreshNotifyUI();
  };
  $('settingsSound').onclick = () => {
    soundEnabled = !soundEnabled;
    try { localStorage.setItem('chat_sound_enabled', soundEnabled ? '1' : '0'); } catch (e) {}
    playNotifySound();
    refreshNotifyUI();
  };
  $('settingsTestNotify').onclick = () => {
    playNotifySound();
    if (window.api && window.api.hasNativeNotify) {
      // 桌面客户端：演示托盘图标闪烁 2 秒，然后恢复真实未读数（不弹窗、不显示内容）
      try { window.api.setTrayUnread(1); } catch (e) {}
      setTimeout(() => { updateRailBadges(); }, 2200);
      return;
    }
    if (!('Notification' in window)) return;
    if (Notification.permission === 'denied') { refreshNotifyUI(); return; }
    if (Notification.permission === 'default') { requestNotifyPermission(); }
    if (Notification.permission === 'granted') {
      try {
        const n = new Notification('畅联 · 通知测试', { body: '同事 发来一条新消息（收到真消息时就是这样提醒的）', tag: 'changlian-chat-test' });
        setTimeout(() => { try { n.close(); } catch (e) {} }, 6000);
      } catch (e) {}
    }
  };
  $('settingsChangeServer').onclick = () => { closeSettingsPanel(); window.__chatChangeServer(); };
  $('settingsAdmin').onclick = () => { closeSettingsPanel(); adminBtn.onclick(); };
  $('settingsHelp').onclick = () => {
    if (window.api && window.api.openHelp) { window.api.openHelp(); return; }
    appAlert('畅联使用说明\n\n· 会话：公共频道与一对一私聊\n· 群聊：点「＋」建群；点标题右侧「⋯」进群聊详情，可改群名/群公告、添加成员、设免打扰/置顶、退出群聊\n· 通讯录：看在线同事和公司组织架构\n· 发文件：点输入框左下角回形针，或直接把文件/文件夹拖进窗口（文件夹会打包成一个文件夹卡片发送）\n· 截图：点输入框左下角剪刀，框选后发送（可勾选隐藏本窗口）\n· 消息右键：复制、引用到输入框、粘贴剪贴板内容；自己发的还能撤回\n· 改密码：左下角设置 → 修改密码\n· 服务器地址：设置 → 更换服务器地址');
  };

  // ---------- 可拖拽分隔栏：侧栏宽度 / 输入区高度（尺寸存本机） ----------
  function applySavedLayout() {
    try {
      const w = Number(localStorage.getItem('chat_sidebar_w'));
      if (w >= 200 && w <= 480) document.documentElement.style.setProperty('--sidebar-w', w + 'px');
      const h = Number(localStorage.getItem('chat_composer_h'));
      if (h >= 100 && h <= window.innerHeight * 0.6) document.documentElement.style.setProperty('--composer-h', h + 'px');
    } catch (e) {}
  }
  applySavedLayout();

  function bindResizer(el, cssVar, storageKey, min, max, getStart, horizontal) {
    if (!el) return;
    el.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault(); e.stopPropagation();
      const start = getStart();
      const origin = horizontal ? e.clientX : e.clientY;
      el.classList.add('dragging');
      document.body.style.userSelect = 'none';
      document.body.style.cursor = horizontal ? 'col-resize' : 'row-resize';
      const move = (ev) => {
        const delta = horizontal ? ev.clientX - origin : origin - ev.clientY; // 输入区往上拖变大
        const v = Math.max(min, Math.min(typeof max === 'function' ? max() : max, start + delta));
        document.documentElement.style.setProperty(cssVar, v + 'px');
      };
      const up = () => {
        el.classList.remove('dragging');
        document.body.style.userSelect = ''; document.body.style.cursor = '';
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cssVar)) || start;
        try { localStorage.setItem(storageKey, String(Math.round(v))); } catch (err) {}
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  }
  bindResizer($('sideResizer'), '--sidebar-w', 'chat_sidebar_w', 200, 460,
    () => sidebar.getBoundingClientRect().width, true);
  bindResizer($('composerResizer'), '--composer-h', 'chat_composer_h', 100,
    () => Math.floor(window.innerHeight * 0.6),
    () => document.querySelector('.composer').getBoundingClientRect().height, false);

  // ---------- 对话框可拖动（标题栏按住拖，位置各自独立记忆，越界自动归位） ----------
  const MODAL_POS_KEY = 'chat_modal_pos_v1';
  let modalPos = {};
  try { modalPos = JSON.parse(localStorage.getItem(MODAL_POS_KEY) || '{}') || {}; } catch (e) { modalPos = {}; }
  function saveModalPos() { try { localStorage.setItem(MODAL_POS_KEY, JSON.stringify(modalPos)); } catch (e) {} }
  function clampModalPos(el, x, y) {
    const r = el.getBoundingClientRect();
    const curX = parseFloat(el.dataset.dx || 0), curY = parseFloat(el.dataset.dy || 0);
    const baseLeft = r.left - curX, baseTop = r.top - curY; // 去掉已有位移的基准位置
    const minX = 4 - baseLeft, minY = 4 - baseTop;
    const maxX = window.innerWidth - r.width - 4 - baseLeft;
    const maxY = window.innerHeight - r.height - 4 - baseTop;
    return {
      x: Math.round(Math.max(minX, Math.min(maxX, x))),
      y: Math.round(Math.max(minY, Math.min(maxY, y))),
    };
  }
  function applyModalPos(el, id) {
    const p = modalPos[id];
    if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') { el.style.transform = ''; return; }
    const c = clampModalPos(el, p.x, p.y);
    el.style.transform = 'translate(' + c.x + 'px,' + c.y + 'px)';
    if (c.x !== p.x || c.y !== p.y) { modalPos[id] = c; saveModalPos(); }
  }
  function initModalDrag() {
    document.querySelectorAll('.modal .modal-card').forEach((card) => {
      const modal = card.closest('.modal'), id = modal && modal.id;
      if (!id) return;
      card.dataset.modalId = id;
      // 头部作为拖动把手：modal-head / search-head / more-head（避开按钮）
      let handle = card.querySelector(':scope > .modal-head, :scope > .search-head');
      if (!handle) return;
      handle.style.cursor = 'move';
      handle.title = '按住可拖动对话框';
      handle.addEventListener('mousedown', (e) => {
        if (e.button !== 0 || e.target.closest('button, input, textarea')) return;
        e.preventDefault();
        const r = card.getBoundingClientRect();
        let curX = parseFloat(card.dataset.dx || 0), curY = parseFloat(card.dataset.dy || 0);
        const ox = e.clientX, oy = e.clientY;
        document.body.style.userSelect = 'none';
        const move = (ev) => {
          const c = clampModalPos(card, curX + ev.clientX - ox, curY + ev.clientY - oy);
          card.dataset.dx = c.x; card.dataset.dy = c.y;
          card.style.transform = 'translate(' + c.x + 'px,' + c.y + 'px)';
        };
        const up = () => {
          document.body.style.userSelect = '';
          document.removeEventListener('mousemove', move);
          document.removeEventListener('mouseup', up);
          modalPos[id] = { x: parseFloat(card.dataset.dx || 0), y: parseFloat(card.dataset.dy || 0) };
          saveModalPos();
        };
        document.addEventListener('mousemove', move);
        document.addEventListener('mouseup', up);
      });
    });
    // 窗口缩放后把对话框拉回可视区
    window.addEventListener('resize', () => {
      document.querySelectorAll('.modal .modal-card').forEach((card) => {
        const id = card.dataset.modalId;
        if (!id || card.closest('.modal').classList.contains('hidden')) return;
        const x = parseFloat(card.dataset.dx || 0), y = parseFloat(card.dataset.dy || 0);
        const c = clampModalPos(card, x, y);
        card.dataset.dx = c.x; card.dataset.dy = c.y;
        card.style.transform = 'translate(' + c.x + 'px,' + c.y + 'px)';
        modalPos[id] = c; saveModalPos();
      });
    });
    restoreModalPositions();
  }
  function restoreModalPositions() {
    document.querySelectorAll('.modal .modal-card').forEach((card) => {
      const id = card.dataset.modalId;
      if (!id) return;
      const p = modalPos[id] || { x: 0, y: 0 };
      card.dataset.dx = p.x; card.dataset.dy = p.y;
      if (p.x || p.y) card.style.transform = 'translate(' + p.x + 'px,' + p.y + 'px)';
    });
  }
  // 每次打开对话框时按记忆位置归位（含越界修正）
  function watchModalVisibility() {
    document.querySelectorAll('.modal').forEach((modal) => {
      const card = modal.querySelector('.modal-card');
      if (!card) return;
      const obs = new MutationObserver(() => {
        if (!modal.classList.contains('hidden')) {
          requestAnimationFrame(() => {
            const p = modalPos[modal.id] || { x: 0, y: 0 };
            if (!p.x && !p.y) return;
            const c = clampModalPos(card, p.x, p.y);
            card.dataset.dx = c.x; card.dataset.dy = c.y;
            card.style.transform = 'translate(' + c.x + 'px,' + c.y + 'px)';
            if (c.x !== p.x || c.y !== p.y) { modalPos[modal.id] = c; saveModalPos(); }
          });
        }
      });
      obs.observe(modal, { attributes: true, attributeFilter: ['class'] });
    });
  }
  initModalDrag();
  watchModalVisibility();

  // ---------- 会话详情菜单（免打扰 / 置顶 / 查找记录 / 清空） ----------
  const MUTE_KEY = 'chat_muted_sessions', PIN_KEY = 'chat_pinned_sessions';
  function loadSet(key) { try { const v = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; } }
  function saveSet(key, arr) { try { localStorage.setItem(key, JSON.stringify(arr)); } catch (e) {} }
  let mutedSessions = loadSet(MUTE_KEY), pinnedSessions = loadSet(PIN_KEY);
  function isMuted(key) { return mutedSessions.indexOf(key) >= 0; }
  function isPinned(key) { return pinnedSessions.indexOf(key) >= 0; }
  // 被删除的会话：本地记录后不再显示；对方再发消息时自动恢复（与微信一致）
  const HIDDEN_KEY = 'chat_hidden_sessions';
  let hiddenSessions = loadSet(HIDDEN_KEY);
  function isHiddenSession(key) { return hiddenSessions.indexOf(key) >= 0; }
  function hideSession(key) {
    if (hiddenSessions.indexOf(key) < 0) hiddenSessions.push(key);
    saveSet(HIDDEN_KEY, hiddenSessions);
  }
  function unhideSession(key) {
    if (hiddenSessions.indexOf(key) < 0) return;
    hiddenSessions = hiddenSessions.filter((k) => k !== key);
    saveSet(HIDDEN_KEY, hiddenSessions);
  }

  // 已清空会话的「水位线」：记住清空那一刻的时间戳。
  // 之后从服务端拉历史时，只取比水位线更新的消息 —— 否则重开软件记录会复活。
  const CLEAR_KEY = 'chat_cleared_watermark';
  let clearMarks = {};
  try { const v = JSON.parse(localStorage.getItem(CLEAR_KEY) || '{}'); if (v && typeof v === 'object') clearMarks = v; } catch (e) { clearMarks = {}; }
  function clearMark(key) { return Number(clearMarks[key]) || 0; }
  function setClearMark(key, ts) {
    clearMarks[key] = ts || Date.now();
    try { localStorage.setItem(CLEAR_KEY, JSON.stringify(clearMarks)); } catch (e) {}
  }

  const chatMoreBtn = $('chatMoreBtn'), chatMoreMenu = $('chatMoreMenu');
  function closeMoreMenu() { if (chatMoreMenu) chatMoreMenu.classList.add('hidden'); }
  chatMoreBtn.onclick = (e) => {
    e.stopPropagation();
    const s = sessions[current]; if (!s) return;
    if (s.type === 'group') { // 群聊：就地弹出的详情面板；再点一次「⋯」可关闭
      const pop = $('groupInfoModal');
      if (pop && !pop.classList.contains('hidden')) closeGroupInfo();
      else openGroupInfo(s);
      return;
    }
    const willOpen = chatMoreMenu.classList.contains('hidden');
    chatMoreMenu.classList.toggle('hidden', !willOpen);
    if (!willOpen) return;
    const name = s.name || '公共频道';
    $('moreName').textContent = name;
    $('moreSub').textContent = s.type === 'public' ? '全员可见' : s.type === 'group' ? '群聊' : '仅你与对方可见';
    const av = $('moreAvatar');
    av.textContent = name.slice(0, 1);
    av.style.background = s.type === 'public' ? PUBLIC_AVATAR_BG : s.type === 'group' ? '#9b59b6' : nameColor(name);
    $('muteToggle').classList.toggle('on', isMuted(s.key));
    $('pinToggle').classList.toggle('on', isPinned(s.key));
  };
  document.addEventListener('click', (e) => { if (chatMoreMenu && !chatMoreMenu.contains(e.target) && e.target !== chatMoreBtn) closeMoreMenu(); });
  function toggleSessionMute(s) {
    if (isMuted(s.key)) mutedSessions = mutedSessions.filter((k) => k !== s.key);
    else mutedSessions.push(s.key);
    saveSet(MUTE_KEY, mutedSessions);
  }
  function toggleSessionPin(s) {
    if (isPinned(s.key)) pinnedSessions = pinnedSessions.filter((k) => k !== s.key);
    else pinnedSessions.push(s.key);
    saveSet(PIN_KEY, pinnedSessions);
  }
  $('moreMute').onclick = () => {
    const s = sessions[current]; if (!s) return;
    toggleSessionMute(s);
    $('muteToggle').classList.toggle('on', isMuted(s.key));
  };
  $('morePin').onclick = () => {
    const s = sessions[current]; if (!s) return;
    toggleSessionPin(s);
    $('pinToggle').classList.toggle('on', isPinned(s.key));
    renderSessions(); renderGroups();
  };
  $('moreClear').onclick = () => {
    const s = sessions[current]; if (!s) return;
    closeMoreMenu();
    appConfirm('确定清空与「' + s.name + '」的本地聊天记录吗？\n\n只删除你本机的显示，服务端和其他人的记录不受影响。', () => {
      s.messages = []; s.loaded = true;
      // 记下清空水位线：重开软件时只显示此刻之后的新消息，已清空的记录不再复活
      setClearMark(s.key, Date.now());
      renderMessages();
      toast('已清空本地聊天记录');
    });
  };

  // ---------- 会话栏右键菜单（置顶 / 免打扰 / 标记未读 / 删除会话） ----------
  const sessCtxMenu = $('sessionCtxMenu');
  let sessCtxSession = null;
  function openSessionCtxMenu(e, s) {
    if (!sessCtxMenu || !s) return;
    sessCtxSession = s;
    const isPub = s.type === 'public';
    $('ctxPin').textContent = isPinned(s.key) ? '取消置顶' : '置顶会话';
    $('ctxMute').textContent = isMuted(s.key) ? '关闭免打扰' : '消息免打扰';
    $('ctxUnread').classList.toggle('hidden', isPub);
    $('ctxDelete').classList.toggle('hidden', isPub);
    sessCtxMenu.classList.remove('hidden');
    const w = sessCtxMenu.offsetWidth || 152, h = sessCtxMenu.offsetHeight || 130;
    let left = e.clientX, top = e.clientY;
    if (left + w > window.innerWidth - 8) left = window.innerWidth - w - 8;
    if (top + h > window.innerHeight - 8) top = window.innerHeight - h - 8;
    sessCtxMenu.style.left = Math.max(8, left) + 'px';
    sessCtxMenu.style.top = Math.max(8, top) + 'px';
  }
  function closeSessCtxMenu() { if (sessCtxMenu) sessCtxMenu.classList.add('hidden'); }
  document.addEventListener('click', (e) => { if (sessCtxMenu && !sessCtxMenu.contains(e.target)) closeSessCtxMenu(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSessCtxMenu(); });
  function deleteSession(s) {
    if (!s) return;
    if (s.type === 'public') { toast('公共频道不能删除'); return; }
    appConfirm('确定删除与「' + s.name + '」的会话吗？\n\n将删除本机的会话入口和本地聊天记录，服务端与其他人的记录不受影响；对方再发消息时该会话会重新出现。', () => {
      hideSession(s.key);
      s.messages = []; s.unread = 0; s.unreadMention = 0;
      if (current === s.key) switchSession('public');
      renderSessions();
      toast('已删除会话');
    });
  }
  $('ctxPin').onclick = () => { const s = sessCtxSession; closeSessCtxMenu(); if (!s) return; toggleSessionPin(s); renderSessions(); toast(isPinned(s.key) ? '已置顶' : '已取消置顶'); };
  $('ctxMute').onclick = () => { const s = sessCtxSession; closeSessCtxMenu(); if (!s) return; toggleSessionMute(s); renderSessions(); toast(isMuted(s.key) ? '已开启消息免打扰' : '已关闭免打扰'); };
  $('ctxUnread').onclick = () => {
    const s = sessCtxSession; closeSessCtxMenu(); if (!s) return;
    s.unread = Math.max(s.unread, 1);
    renderSessions();
    toast('已标记为未读');
  };
  $('ctxDelete').onclick = () => { const s = sessCtxSession; closeSessCtxMenu(); if (!s) return; deleteSession(s); };

  // ---------- 群聊详情（微信样式） ----------
  const GM_KEY = 'chat_group_meta_v1';
  let groupMeta = {};
  try { groupMeta = JSON.parse(localStorage.getItem(GM_KEY) || '{}') || {}; } catch (e) { groupMeta = {}; }
  function gm(id) {
    if (!groupMeta[id]) groupMeta[id] = { remark: '', myNick: '', fold: false, saved: false, showNick: true, atNotify: false, name: '', announcement: '' };
    return groupMeta[id];
  }
  function saveGm() { try { localStorage.setItem(GM_KEY, JSON.stringify(groupMeta)); } catch (e) {} }
  function displayGroupName(s) { return gm(s.peer).name || s.name || '群聊'; }
  let giSession = null;

  function openGroupInfo(s) {
    giSession = s;
    $('giEditor').classList.add('hidden');
    // 就地弹出的下拉面板：锚定在右上角「⋯」按钮下方，与个人聊天的详情菜单一致，不再全屏遮罩
    const pop = $('groupInfoModal'), btn = $('chatMoreBtn');
    try {
      const r = btn.getBoundingClientRect();
      const w = 400;
      let left = r.right - w;
      if (left < 8) left = 8;
      // 下方空间不够时改为向上弹出，保证整个面板（含底部按钮）都在可视区内
      const below = window.innerHeight - r.bottom - 12;
      const above = r.top - 12;
      let top, maxH;
      if (below >= 260 || below >= above) {
        top = Math.max(8, r.bottom + 6);
        maxH = window.innerHeight - top - 12;
      } else {
        maxH = Math.min(640, Math.max(200, above));
        top = Math.max(8, r.top - 6 - maxH);
      }
      pop.style.top = top + 'px';
      pop.style.left = left + 'px';
      pop.style.maxHeight = Math.max(200, maxH) + 'px';
    } catch (e) {}
    pop.classList.remove('hidden');
    const sc = pop.querySelector('.gi-scroll'); if (sc) sc.scrollTop = 0;
    renderGroupInfo();
  }
  function closeGroupInfo() {
    $('groupInfoModal').classList.add('hidden');
    $('giEditor').classList.add('hidden');
    $('giAddModal').classList.add('hidden');
  }
  // 群主姓名：优先在线列表，其次组织架构，最后回退账号
  function ownerNameOf(s) {
    if (!s || !s.owner) return '未设置';
    const info = lastOnline.find((x) => x.username === s.owner);
    if (info && info.name) return info.name;
    if (orgCache && orgCache.departments) {
      for (const d of orgCache.departments) {
        const hit = (d.members || []).find((m) => m.username === s.owner);
        if (hit && hit.name) return hit.name;
      }
    }
    return s.owner;
  }
  function renderGroupInfo() {
    const s = giSession; if (!s) return;
    const m = gm(s.peer);
    $('giNameValue').textContent = displayGroupName(s);
    $('giOwnerValue').textContent = ownerNameOf(s);
    $('giNoticeValue').textContent = m.announcement || '群主未设置';
    $('giRemarkValue').textContent = m.remark || '仅自己可见';
    $('giNickValue').textContent = m.myNick || '未设置';
    $('giMuteToggle').classList.toggle('on', isMuted(s.key));
    $('giMuteExtras').classList.toggle('hidden', !isMuted(s.key));
    $('giFoldToggle').classList.toggle('on', !!m.fold);
    $('giAtToggle').classList.toggle('on', !!m.atNotify);
    $('giPinToggle').classList.toggle('on', isPinned(s.key));
    $('giShowNickToggle').classList.toggle('on', m.showNick !== false);
    // 群主看到「解散群聊」，其他成员看到「退出群聊」
    const isOwner = s.owner === me.username;
    const dissolveRow = $('giDissolveRow'), quitRow = $('giQuitRow');
    if (dissolveRow) dissolveRow.classList.toggle('hidden', !isOwner);
    if (quitRow) quitRow.classList.toggle('hidden', isOwner);
    renderGiMembers($('giMemberSearch').value.trim());
  }
  function renderGiMembers(q) {
    const s = giSession; if (!s) return;
    const grid = $('giMemberGrid'); grid.innerHTML = '';
    (s.members || []).forEach((u) => {
      const name = memberName(u);
      if (q && name.toLowerCase().indexOf(q.toLowerCase()) < 0 && String(u).toLowerCase().indexOf(q.toLowerCase()) < 0) return;
      const el = document.createElement('div'); el.className = 'gi-member';
      const av = document.createElement('span'); av.className = 'avatar'; av.textContent = (name || u).slice(0, 1);
      av.style.background = nameColor(name);
      const nm = document.createElement('span'); nm.className = 'name'; nm.textContent = name; nm.title = u;
      el.appendChild(av); el.appendChild(nm);
      // 群主标记
      if (s.owner && u === s.owner) {
        const tag = document.createElement('span'); tag.className = 'gi-owner-tag'; tag.textContent = '群主';
        el.appendChild(tag);
      }
      // 群主/管理员可移除成员（不能移除群主和自己）
      const canRemove = (s.owner === me.username || me.role === 'admin') && u !== s.owner && u !== me.username;
      if (canRemove) {
        const rm = document.createElement('span'); rm.className = 'gi-remove'; rm.textContent = '×';
        rm.title = '移除「' + name + '」出群';
        rm.onclick = (e) => { e.stopPropagation(); removeGiMember(u, name); };
        el.appendChild(rm);
      }
      el.onclick = () => { closeGroupInfo(); openPrivate(u, name); };
      grid.appendChild(el);
    });
    if (!q) {
      const add = document.createElement('div'); add.className = 'gi-member add';
      const av = document.createElement('span'); av.className = 'avatar'; av.textContent = '+';
      const nm = document.createElement('span'); nm.className = 'name'; nm.textContent = '添加';
      add.appendChild(av); add.appendChild(nm);
      add.onclick = openGiAdd; grid.appendChild(add);
    }
  }
  function removeGiMember(username, name) {
    const s = giSession; if (!s) return;
    appConfirm('确定将「' + name + '」移出群聊吗？\n\n移出后对方将不再收到本群消息。', () => {
      api('/api/groups/' + encodeURIComponent(s.peer) + '/members/' + encodeURIComponent(username), { method: 'DELETE' }).then((r) => {
        if (!r.ok && r.data && r.data.error) { appAlert('移除失败：' + r.data.error); return; }
        if (r.ok && r.data && r.data.members) s.members = r.data.members;   // 用服务端最新名单，立即重绘
        renderGroupInfo();
        loadMyGroups();
        toast('已移除 ' + name);
      }).catch((e) => appAlert('移除失败：' + (e && e.message || e)));
    });
  }
  function openGiAdd() {
    const s = giSession;
    // 桌面客户端：打开独立原生窗口，可拖到主程序外、自由缩放；人员按通讯录组织架构展示
    if (s && window.api && window.api.openGroupAddWindow) {
      try {
        window.api.openGroupAddWindow({ groupId: s.peer, name: s.name, members: (s.members || []).slice(), online: (lastOnline || []).slice() });
        return;
      } catch (e) {}
    }
    $('giAddModal').classList.remove('hidden');
    $('giAddSearch').value = '';
    $('giAddList').innerHTML = '';
    renderGiAddList();
    // 每次打开都从服务端拉一次最新组织架构：离线同事也能列出来可勾选
    api('/api/org').then((res) => {
      if (!res.ok) return;
      orgCache = res.data;
      try { applyGender(res.data); } catch (e) {}
      if (giSession) renderGiAddList();
    }).catch(() => {});
  }
  function renderGiAddList() {
    const s = giSession; if (!s) return;
    const q = $('giAddSearch').value.trim().toLowerCase();
    const box = $('giAddList'); box.innerHTML = '';
    const inGroup = s.members || [];
    // 可添加人员 = 组织架构全部同事（含离线）+ 在线但不在架构里的人；网页版也按部门目录分组
    const groups = [], seen = {};
    const eligible = (u) => u && u.username && u.username !== 'admin' && u.username !== me.username
      && !seen[u.username] && inGroup.indexOf(u.username) < 0;
    (orgCache && orgCache.departments ? orgCache.departments : []).forEach((d) => {
      const deptMatch = q && (d.name || '').toLowerCase().indexOf(q) >= 0;
      const people = [];
      (d.members || []).forEach((m) => {
        if (!eligible(m)) return;
        if (q && !deptMatch && (m.name || '').toLowerCase().indexOf(q) < 0 && (m.username || '').toLowerCase().indexOf(q) < 0) return;
        seen[m.username] = true;
        people.push({ username: m.username, name: m.name || m.username, online: !!m.online });
      });
      if (people.length) groups.push({ name: d.name || '未分组', people });
    });
    const extras = [];
    lastOnline.forEach((u) => {
      if (!eligible(u)) return;
      seen[u.username] = true;
      extras.push({ username: u.username, name: u.name || u.username, online: true });
    });
    if (extras.length) groups.push({ name: '在线同事（未分组）', people: extras });
    if (!groups.length) { box.innerHTML = '<div class="private-empty">没有可添加的同事</div>'; return; }
    groups.forEach((g) => {
      const head = document.createElement('div'); head.className = 'member-group-head';
      head.textContent = '📁 ' + g.name + '（' + g.people.length + ' 人）';
      box.appendChild(head);
      g.people.forEach((u) => {
        const lab = document.createElement('label'); lab.className = 'member-check';
        const cb = document.createElement('input'); cb.type = 'checkbox'; cb.value = u.username;
        const av = document.createElement('span'); av.className = 'avatar';
        av.style.width = '24px'; av.style.height = '24px'; av.style.fontSize = '11px';
        av.textContent = (u.name || u.username).slice(0, 1); av.style.background = nameColor(u.name || u.username);
        const nm = document.createElement('span'); nm.textContent = u.name || u.username;
        lab.appendChild(cb); lab.appendChild(av); lab.appendChild(nm);
        if (!u.online) { const off = document.createElement('span'); off.className = 'gi-offline'; off.textContent = '离线'; lab.appendChild(off); }
        box.appendChild(lab);
      });
    });
  }
  function applyAddedGroupMembers(p) {
    if (!p || !p.groupId) return;
    const s = sessions['group:' + p.groupId];
    if (s && Array.isArray(p.members)) s.members = p.members;
    if (giSession && giSession.peer === p.groupId) {
      if (s) giSession = s;
      if (Array.isArray(p.members)) giSession.members = p.members;
      renderGroupInfo();
    }
    loadMyGroups();
    toast('已添加 ' + ((p.added || []).length) + ' 位成员');
  }
  if (window.api && window.api.onGroupMembersAdded) {
    window.api.onGroupMembersAdded((p) => applyAddedGroupMembers(p));
  }
  const GI_FIELDS = { name: '群聊名称', announcement: '群公告', remark: '备注（仅自己可见）', myNick: '我在本群的昵称' };
  let giEditField = '';
  function openGiEditor(field) {
    const s = giSession; if (!s) return;
    giEditField = field;
    $('giEditorTitle').textContent = GI_FIELDS[field];
    $('giEditorInput').value = field === 'name' ? displayGroupName(s) : (gm(s.peer)[field] || '');
    $('giEditor').classList.remove('hidden');
    $('giEditorInput').focus();
  }
  $('giNameRow').onclick = () => openGiEditor('name');
  $('giNoticeRow').onclick = () => openGiEditor('announcement');
  $('giRemarkRow').onclick = () => openGiEditor('remark');
  $('giNickRow').onclick = () => openGiEditor('myNick');
  $('giEditorCancel').onclick = () => $('giEditor').classList.add('hidden');
  $('giEditorOk').onclick = () => {
    const s = giSession; if (!s) return;
    const val = $('giEditorInput').value.trim();
    if (giEditField === 'name' && !val) { appAlert('群聊名称不能为空'); return; }
    const m = gm(s.peer); m[giEditField] = val; saveGm();
    if (giEditField === 'name' || giEditField === 'announcement') {
      const body = {}; body[giEditField] = val;
      api('/api/groups/' + encodeURIComponent(s.peer), { method: 'PATCH', body: JSON.stringify(body) })
        .then((r) => {
          if (r.ok && r.data && r.data.group) {
            const mm = gm(s.peer);
            mm.name = r.data.group.name || mm.name;
            mm.announcement = r.data.group.announcement || '';
            saveGm();
            if (giSession === s) renderGroupInfo();
          }
        }).catch(() => {});
    }
    if (giEditField === 'name') { s.name = val; chatTitle.textContent = val; renderGroups(); }
    $('giEditor').classList.add('hidden');
    renderGroupInfo();
  };
  // 与个人聊天详情一致：点击面板外部任意区域即关闭（再点「⋯」也可关闭）
  document.addEventListener('click', (e) => {
    const pop = $('groupInfoModal');
    if (!pop || pop.classList.contains('hidden')) return;
    if (pop.contains(e.target)) return;
    if (e.target === chatMoreBtn) return;             // 「⋯」按钮自己会处理开/关
    if ($('giAddModal') && $('giAddModal').contains(e.target)) return; // 添加成员弹窗不误关详情
    if ($('appConfirmModal') && $('appConfirmModal').contains(e.target)) return;
    if ($('appAlertModal') && $('appAlertModal').contains(e.target)) return;
    closeGroupInfo();
  });
  $('giMemberSearch').oninput = () => renderGiMembers($('giMemberSearch').value.trim());
  $('giAddClose').onclick = () => $('giAddModal').classList.add('hidden');
  $('giAddModal').addEventListener('click', (e) => { if (e.target === $('giAddModal')) $('giAddModal').classList.add('hidden'); });
  $('giAddSearch').oninput = renderGiAddList;
  $('giAddBtn').onclick = () => {
    const s = giSession; if (!s) return;
    const picked = Array.from($('giAddList').querySelectorAll('input:checked')).map((c) => c.value);
    if (!picked.length) { appAlert('请先勾选要添加的同事'); return; }
    let chain = Promise.resolve();
    let latest = null;
    picked.forEach((u) => {
      chain = chain.then(() => api('/api/groups/' + encodeURIComponent(s.peer) + '/members', { method: 'POST', body: JSON.stringify({ username: u }) }))
        .then((r) => {
          if (!r.ok) { const msg = (r.data && r.data.error) || ('添加失败'); throw new Error(msg); }
          if (r.data && r.data.members) latest = r.data.members;   // 记录服务端最新名单
        });
    });
    chain.then(() => {
      if (latest) s.members = latest;                 // 立刻写入 → 成员马上出现，不用重开面板
      $('giAddModal').classList.add('hidden');
      renderGroupInfo();
      loadMyGroups();                                 // 后台再对齐一次
      toast('已添加 ' + picked.length + ' 位成员');
    }).catch((e) => appAlert('添加失败：' + (e && e.message || e)));
  };
  $('giMuteRow').onclick = () => { const s = giSession; if (!s) return; toggleSessionMute(s); renderGroupInfo(); };
  $('giPinRow').onclick = () => { const s = giSession; if (!s) return; toggleSessionPin(s); renderGroups(); renderGroupInfo(); };
  $('giFoldRow').onclick = () => { const s = giSession; if (!s) return; const m = gm(s.peer); m.fold = !m.fold; saveGm(); renderGroups(); renderGroupInfo(); };
  $('giAtRow').onclick = () => { const s = giSession; if (!s) return; const m = gm(s.peer); m.atNotify = !m.atNotify; saveGm(); renderGroupInfo(); };
  $('giShowNickRow').onclick = () => { const s = giSession; if (!s) return; const m = gm(s.peer); m.showNick = (m.showNick === false); saveGm(); renderGroupInfo(); renderMessages(); };
  $('giFindRow').onclick = () => { closeGroupInfo(); openSearch(); };
  $('giClearRow').onclick = () => {
    const s = giSession; if (!s) return;
    appConfirm('确定清空与「' + displayGroupName(s) + '」的本地聊天记录吗？\n\n只删除你本机的显示，服务端和其他人的记录不受影响。', () => {
      closeGroupInfo();
      s.messages = []; s.loaded = true; renderMessages(); toast('已清空本地聊天记录');
    });
  };
  $('giQuitRow').onclick = () => {
    const s = giSession; if (!s) return;
    appConfirm('确定退出群聊「' + displayGroupName(s) + '」吗？\n\n退出后不再收到本群消息，聊天记录会保留在服务端的其他人那里。', () => {
      api('/api/groups/' + encodeURIComponent(s.peer) + '/quit', { method: 'POST' }).then((r) => {
        if (!r.ok && r.data && r.data.error) { appAlert('退出失败：' + r.data.error); return; }
        closeGroupInfo();
        if (current === s.key) switchSession('public');
        delete sessions[s.key];
        renderSessions(); renderGroups(); toast('已退出群聊');
      }).catch((e) => appAlert('退出失败：' + (e && e.message || e)));
    });
  };
  // 群主专属：解散群聊（群和群内聊天记录一并移除，不可恢复）
  $('giDissolveRow').onclick = () => {
    const s = giSession; if (!s) return;
    if (s.owner !== me.username) { appAlert('只有群主可以解散群聊'); return; }
    appConfirm('确定解散群聊「' + displayGroupName(s) + '」吗？\n\n解散后：\n• 所有成员都会失去该群聊及聊天记录\n• 群聊不可恢复，请谨慎操作', () => {
      api('/api/groups/' + encodeURIComponent(s.peer), { method: 'DELETE' }).then((r) => {
        if (!r.ok && r.data && r.data.error) { appAlert('解散失败：' + r.data.error); return; }
        closeGroupInfo();
        if (current === s.key) switchSession('public');
        delete sessions[s.key];
        renderSessions(); renderGroups(); toast('群聊已解散');
      }).catch((e) => appAlert('解散失败：' + (e && e.message || e)));
    });
  };
  // 置顶会话排前面
  const _origSessionNode = sessionNode;
  function sortedSessions(list) {
    return list.slice().sort((a, b) => {
      const pa = isPinned(a.key) ? 1 : 0, pb = isPinned(b.key) ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return 0;
    });
  }

  // ---------- 查找聊天内容 ----------
  let searchFilter = 'all';
  let searchHits = [];
  function fmtSearchTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    const p = (n) => (n < 10 ? '0' + n : String(n));
    return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function msgMatchesFilter(m) {
    if (searchFilter === 'all') return true;
    if (searchFilter === 'file') return !!(m.file || m.fileId);
    if (searchFilter === 'image') return !!(m.file && m.file.mime && m.file.mime.indexOf('image/') === 0);
    if (searchFilter === 'link') return /(https?:\/\/|www\.)/i.test(m.text || '');
    if (searchFilter === 'date') return true; // 日期筛选由搜索框输入日期关键词实现
    return true;
  }
  function escHtml(str) { return String(str == null ? '' : str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function highlight(text, q) {
    let out = escHtml(text);
    if (q) {
      const eq = escHtml(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      try { out = out.replace(new RegExp(eq, 'gi'), (m0) => '<mark>' + m0 + '</mark>'); } catch (e) {}
    }
    return out;
  }
  function renderSearchResults() {
    const box = $('searchResults');
    const q = $('searchInput').value.trim();
    const s = sessions[current];
    if (!s) { box.innerHTML = '<div class="search-empty">请先打开一个会话</div>'; return; }
    let list = s.messages.filter((m) => !m.recalled && msgMatchesFilter(m));
    if (q && searchFilter !== 'date') list = list.filter((m) => ((m.text || '') + ' ' + (m.file && m.file.name || '')).toLowerCase().indexOf(q.toLowerCase()) >= 0);
    if (q && searchFilter === 'date') list = list.filter((m) => fmtSearchTime(m.ts).indexOf(q) >= 0);
    searchHits = list;
    if (!list.length) { box.innerHTML = '<div class="search-empty">没有找到匹配的聊天内容</div>'; return; }
    box.innerHTML = list.map((m) => {
      const from = m.from || m.fromUser || '我';
      const mine = m.fromUser && me && m.fromUser === me.username;
      const atMention = m.text && m.text.indexOf('@' + (me ? me.name : '')) >= 0;
      const content = m.file ? (m.file.isFolder ? '[文件夹] ' + (m.file.folderName || m.file.name || '') : '[文件] ' + (m.file.name || '')) : (m.text || '');
      const col = nameColor(from);
      return '<div class="search-row" data-id="' + escHtml(m.id) + '">' +
        '<span class="avatar" style="background:' + escHtml(col) + '">' + escHtml(from.slice(0, 1)) + '</span>' +
        '<div class="search-row-body"><div class="search-row-meta">' + escHtml(from) + (atMention ? ' <span class="at">@' + escHtml(me ? me.name : '') + '</span>' : '') + '</div>' +
        '<div class="search-row-text">' + highlight(content, q) + '</div></div>' +
        '<div class="search-row-time">' + escHtml(fmtSearchTime(m.ts)) + '</div></div>';
    }).join('');
    box.querySelectorAll('.search-row').forEach((row) => {
      row.onclick = () => {
        const id = row.getAttribute('data-id');
        $('searchModal').classList.add('hidden');
        closeMoreMenu();
        const target = document.querySelector('#messages [data-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
        if (target) { target.scrollIntoView({ block: 'center', behavior: 'smooth' }); target.style.outline = '2px solid #2e86de'; setTimeout(() => { target.style.outline = ''; }, 2500); }
      };
    });
  }
  function openSearch() {
    closeMoreMenu();
    const s = sessions[current]; if (!s) return;
    // 桌面客户端：开独立可拖动/缩放窗口，把当前会话消息与下载记录等传过去（网页版回退到内嵌弹窗）
    if (window.api && window.api.openSearchWindow) {
      const payload = {
        title: '与「' + s.name + '」的聊天记录',
        messages: (s.messages || []).map((m) => ({
          id: m.id, from: m.from, fromUser: m.fromUser, text: m.text, ts: m.ts,
          recalled: m.recalled, fileId: m.fileId,
          file: m.file ? { name: m.file.name, url: m.file.url, transferId: m.file.transferId, mime: m.file.mime, size: m.file.size, isFolder: m.file.isFolder, folderName: m.file.folderName, expired: m.file.expired } : null,
        })),
        dlDone: Object.fromEntries(dlDone.entries()),
        gender: Object.assign({}, nameGender),
        base: BASE,
        meName: me ? me.name : '',
      };
      Promise.resolve(window.api.openSearchWindow(payload)).then((ok) => {
        if (!ok) openInlineSearch(s); // 开窗失败回退内嵌
      }).catch(() => openInlineSearch(s));
      return;
    }
    openInlineSearch(s);
  }
  function openInlineSearch(s) {
    $('searchTitle').textContent = '与「' + s.name + '」的聊天记录';
    $('searchInput').value = '';
    document.querySelectorAll('.search-tab').forEach((b) => b.classList.toggle('active', b.dataset.filter === 'all'));
    searchFilter = 'all';
    renderSearchResults();
    $('searchModal').classList.remove('hidden');
    $('searchInput').focus();
  }
  // 侧栏搜索框：输入实时过滤当前 tab 的列表
  (() => {
    const el = $('sideSearch'), clear = $('sideSearchClear');
    if (!el) return;
    el.addEventListener('input', () => {
      if (clear) clear.classList.toggle('hidden', !el.value);
      if (currentTab === 'contact') renderOrg();
      else if (currentTab === 'group') renderGroups();
      else if (currentTab === 'transfer') renderTransfers();
      else renderSessions();
    });
    el.addEventListener('keydown', (e) => { if (e.key === 'Escape') { el.value = ''; el.dispatchEvent(new Event('input')); } });
    if (clear) clear.onclick = () => { el.value = ''; el.dispatchEvent(new Event('input')); el.focus(); };
  })();

  $('moreSearch').onclick = openSearch;
  $('searchClose').onclick = () => $('searchModal').classList.add('hidden');
  $('searchModal').addEventListener('click', (e) => { if (e.target === $('searchModal')) $('searchModal').classList.add('hidden'); });
  $('searchInput').addEventListener('input', renderSearchResults);
  document.querySelectorAll('.search-tab').forEach((b) => { b.onclick = () => {
    document.querySelectorAll('.search-tab').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    searchFilter = b.dataset.filter;
    renderSearchResults();
  }; });

  // ---------- 独立设置窗口 → 主窗口的同步动作 ----------
  if (window.api && window.api.onSettingsAction) {
    window.api.onSettingsAction((action, payload) => {
      if (action === 'notify' || action === 'sound') {
        const on = !!payload;
        if (action === 'notify') {
          notifyEnabled = on;
          try { localStorage.setItem('chat_notify_enabled', on ? '1' : '0'); } catch (e) {}
        } else {
          soundEnabled = on;
          try { localStorage.setItem('chat_sound_enabled', on ? '1' : '0'); } catch (e) {}
          if (on) playNotifySound();
        }
        refreshNotifyUI();
      } else if (action === 'auto-login') {
        // 自动登录凭据写在共享 localStorage，主窗口的 autoCred() 每次现读，无需额外动作
        refreshAutoLoginUI();
      } else if (action === 'test-notify') {
        $('settingsTestNotify').onclick();
      } else if (action === 'change-server') {
        window.__chatChangeServer();
      } else if (action === 'admin') {
        if (adminBtn && adminBtn.onclick) adminBtn.onclick();
      } else if (action === 'logout' || action === 'switch-account') {
        // 退出登录 / 更换账号：清除登录态回登录页（logout 内部会同时关掉自动登录）
        if (action === 'switch-account') { try { localStorage.removeItem(REMEMBER_KEY); } catch (e) {} }
        logout();
        if (action === 'switch-account') {
          try {
            userInput.value = ''; passInput.value = '';
            if ($('rememberPwd')) $('rememberPwd').checked = false;
            if ($('autoLogin')) $('autoLogin').checked = false;
            userInput.focus();
          } catch (e) {}
        }
      }
    });
  }
  // 独立搜索窗口点结果 → 主窗口滚动定位到那条消息
  if (window.api && window.api.onSearchJump) {
    window.api.onSearchJump((id) => {
      if (!id) return;
      try {
        closeMoreMenu();
        const target = document.querySelector('#messages [data-id="' + (window.CSS && CSS.escape ? CSS.escape(id) : id) + '"]');
        if (target) {
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
          target.style.outline = '2px solid #2e86de';
          setTimeout(() => { target.style.outline = ''; }, 2500);
        }
      } catch (e) {}
    });
  }

  // ---------- 启动 ----------
  initFlow();
  if (BASE && token) {
    try { const saved = localStorage.getItem('chat_me'); if (saved) me = JSON.parse(saved); } catch (e) {}
    if (me) enterApp();
  }
})();
