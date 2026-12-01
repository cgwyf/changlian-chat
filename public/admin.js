/* 畅联 - 管理后台 */
(function () {
  'use strict';
  function _urlParam(k) { try { return new URLSearchParams(location.search).get(k) || ''; } catch (e) { return ''; } }
  const BASE = localStorage.getItem('chat_server') || _urlParam('server') || '';
  const token = localStorage.getItem('chat_token') || _urlParam('t') || '';
  // 若 token/地址来自 URL（免重装壳跨页共享兜底），写回 localStorage，返回沟通页可自动恢复登录态
  if (_urlParam('t') && !localStorage.getItem('chat_token')) localStorage.setItem('chat_token', _urlParam('t'));
  if (_urlParam('server') && !localStorage.getItem('chat_server')) localStorage.setItem('chat_server', _urlParam('server'));
  if (!BASE || !token) { appAlert('请先在沟通客户端登录').then(() => { location.href = 'index.html'; }); return; }

  function api(path, opts) {
    opts = opts || {};
    opts.headers = Object.assign({ 'Content-Type': 'application/json' }, opts.headers || {});
    if (token) opts.headers['Authorization'] = 'Bearer ' + token;
    return fetch(BASE + path, opts).then((r) => r.json().then((d) => ({ ok: r.ok, data: d })));
  }

  const $ = (id) => document.getElementById(id);
  $('backBtn').onclick = () => location.href = 'index.html';

  // ---- 应用内弹窗（替代原生 confirm/alert/prompt）----
  // 原生弹窗在 Electron 里会夺走系统级窗口焦点，关闭后输入框看着有焦点却打不出字
  // （要等很久或点一下窗口才恢复）。删账号点的是原生 confirm，正是"删号后不能输入"的根因。
  // 这里统一改为纯 DOM 弹窗，焦点始终留在应用内。
  function ensureDialog() {
    let mask = $('adminDialog');
    if (mask) return mask;
    mask = document.createElement('div');
    mask.id = 'adminDialog';
    mask.className = 'adlg-mask hidden';
    mask.innerHTML =
      '<div class="adlg-card">' +
        '<div class="adlg-head"><span id="adlgTitle">提示</span><button id="adlgX" class="adlg-x">×</button></div>' +
        '<div class="adlg-body" id="adlgMsg"></div>' +
        '<div class="adlg-input-wrap hidden" id="adlgInputWrap"><input id="adlgInput" type="text" /></div>' +
        '<div class="adlg-btns"><button id="adlgCancel" class="btn sm">取消</button><button id="adlgOk" class="btn sm">确定</button></div>' +
      '</div>';
    document.body.appendChild(mask);
    let resolve = null;
    function close(val) {
      mask.classList.add('hidden');
      const r = resolve; resolve = null;
      mask.dataset.busy = '';
      if (r) r(val);
      // 关闭后把焦点还给页面里的输入框（同步，不 blur、不延迟重置 IME）
      try { if (window.api && window.api.focusWindow) window.api.focusWindow(); } catch (e) {}
      setTimeout(() => { try { const el = document.activeElement; if (el && el.tagName === 'INPUT') el.blur(); } catch (e) {} }, 0);
    }
    $('adlgX').onclick = () => close(null);
    $('adlgCancel').onclick = () => close(null);
    $('adlgOk').onclick = () => close($('adlgInputWrap').classList.contains('hidden') ? true : ($('adlgInput').value || null));
    mask.addEventListener('mousedown', (e) => { if (e.target === mask) close(null); });
    $('adlgInput').onkeydown = (e) => { if (e.key === 'Enter') close($('adlgInput').value || null); };
    mask.__show = (opt) => new Promise((res) => {
      resolve = res;
      $('adlgTitle').textContent = opt.title || '提示';
      $('adlgMsg').textContent = opt.message || '';
      const isPrompt = !!opt.prompt;
      $('adlgInputWrap').classList.toggle('hidden', !isPrompt);
      $('adlgCancel').classList.toggle('hidden', opt.type === 'alert');
      $('adlgInput').value = opt.value || '';
      mask.classList.remove('hidden');
      setTimeout(() => { try { $(isPrompt ? 'adlgInput' : 'adlgOk').focus(); } catch (e) {} }, 0);
    });
    return mask;
  }
  const appConfirm = (message, title) => ensureDialog().__show({ type: 'confirm', message, title: title || '请确认' });
  const appAlert = (message, title) => ensureDialog().__show({ type: 'alert', message, title: title || '提示' });
  const appPrompt = (message, value, title) => ensureDialog().__show({ type: 'prompt', message, value: value || '', prompt: true, title: title || '输入' });

  // 部门 id -> 名称 映射
  const deptMap = {};
  function loadOrg() {
    return api('/api/org').then((res) => {
      if (!res.ok) return;
      deptMap[''] = '未分组';
      (res.data.departments || []).forEach((d) => { if (d.id) deptMap[d.id] = d.name; });
    });
  }

  // ---- 公司名称 ----
  function loadCompany() {
    api('/api/org').then((res) => { if (res.ok) $('aCompany').value = res.data.company || ''; });
  }
  $('aCompanySave').onclick = () => {
    const v = $('aCompany').value.trim();
    if (!v) { $('cErr').textContent = '公司名不能为空'; return; }
    api('/admin/company', { method: 'PUT', body: JSON.stringify({ company: v }) }).then((res) => {
      $('cErr').textContent = res.ok ? '已保存' : (res.data.error || '失败');
      setTimeout(() => ($('cErr').textContent = ''), 2000);
    });
  };

  // ---- 部门管理 ----
  let deptOrder = []; // 当前真实部门 id 顺序（用于上移/下移调整）
  function saveDeptOrder() {
    return api('/admin/departments/reorder', { method: 'POST', body: JSON.stringify({ ids: deptOrder }) }).then((res) => {
      if (!res.ok) $('dErr').textContent = (res.data && res.data.error) || '顺序保存失败';
      return res;
    });
  }
  function renderDepts() {
    api('/api/org').then((res) => {
      const rows = $('deptRows'); rows.innerHTML = '';
      if (!res.ok) return;
      deptOrder = (res.data.departments || []).filter((d) => d.id).map((d) => d.id); // 跳过虚拟「未分组」
      (res.data.departments || []).forEach((d, idx) => {
        if (!d.id) return; // 「未分组」是虚拟分组（未分配部门的员工），不是真实部门，不显示也删不掉
        const tr = document.createElement('tr');
        const td1 = document.createElement('td'); td1.textContent = d.name;
        const td2 = document.createElement('td');
        const pos = deptOrder.indexOf(d.id);
        const up = document.createElement('button'); up.className = 'btn sm'; up.textContent = '↑'; up.title = '上移';
        if (pos <= 0) up.disabled = true;
        up.onclick = () => {
          if (pos <= 0) return;
          const tmp = deptOrder[pos - 1]; deptOrder[pos - 1] = d.id; deptOrder[pos] = tmp;
          saveDeptOrder().then((r) => { if (r.ok) { renderDepts(); loadOrg().then(fillDeptSelect); } });
        };
        const down = document.createElement('button'); down.className = 'btn sm'; down.textContent = '↓'; down.title = '下移';
        if (pos >= deptOrder.length - 1) down.disabled = true;
        down.onclick = () => {
          if (pos >= deptOrder.length - 1) return;
          const tmp = deptOrder[pos + 1]; deptOrder[pos + 1] = d.id; deptOrder[pos] = tmp;
          saveDeptOrder().then((r) => { if (r.ok) { renderDepts(); loadOrg().then(fillDeptSelect); } });
        };
        const rename = document.createElement('button'); rename.className = 'btn sm'; rename.textContent = '重命名';
        rename.onclick = () => { appPrompt('新部门名称（' + d.name + '）', d.name).then((n) => { if (n) api('/admin/departments/' + d.id, { method: 'PUT', body: JSON.stringify({ name: n }) }).then(() => { renderDepts(); loadOrg().then(fillDeptSelect); }); }); };
        const del = document.createElement('button'); del.className = 'btn sm danger'; del.textContent = '删除';
        del.onclick = () => { appConfirm('删除部门「' + d.name + '」？该部门员工将变为未分组').then((ok) => { if (ok) api('/admin/departments/' + d.id, { method: 'DELETE' }).then(() => { renderDepts(); loadOrg().then(fillDeptSelect); }); }); };
        [up, down, rename, del].forEach((b) => td2.appendChild(b));
        tr.appendChild(td1); tr.appendChild(td2);
        rows.appendChild(tr);
      });
    });
  }
  $('aDeptAdd').onclick = () => {
    const v = $('aDept').value.trim();
    if (!v) { $('dErr').textContent = '部门名不能为空'; return; }
    api('/admin/departments', { method: 'POST', body: JSON.stringify({ name: v }) }).then((res) => {
      if (res.ok) { $('aDept').value = ''; $('dErr').textContent = ''; renderDepts(); fillDeptSelect(); }
      else $('dErr').textContent = (res.data && res.data.error) || '添加失败';
    });
  };

  // ---- 新增员工表单的部门下拉 ----
  function fillDeptSelect() {
    const sel = $('aDeptSel'); if (!sel) return;
    sel.innerHTML = '<option value="">部门：未分组</option>';
    Object.keys(deptMap).forEach((id) => {
      if (id === '') return;
      const o = document.createElement('option'); o.value = id; o.textContent = '部门：' + deptMap[id]; sel.appendChild(o);
    });
  }

  // ---- 员工列表（含部门下拉） ----
  function load() {
    api('/admin/users').then((res) => {
      if (!res.ok) { appAlert('无权限或登录失效，请重新登录').then(() => { location.href = 'index.html'; }); return; }
      const rows = $('userRows'); rows.innerHTML = '';
      res.data.forEach((u) => {
        const tr = document.createElement('tr');
        tr.innerHTML = `<td>${u.username}</td><td>${u.displayName}</td><td></td><td>${u.role === 'admin' ? '管理员' : '员工'}</td>`;
        const tdGender = document.createElement('td');
        const gSel = document.createElement('select'); gSel.className = 'sel';
        gSel.innerHTML = '<option value="">未设置</option><option value="male">男</option><option value="female">女</option>';
        gSel.value = u.gender || '';
        gSel.onchange = () => api('/admin/users/' + encodeURIComponent(u.username), { method: 'PUT', body: JSON.stringify({ gender: gSel.value }) }).then(() => loadOrg());
        tdGender.appendChild(gSel);
        tr.replaceChild(tdGender, tr.children[2]);
        const tdDept = document.createElement('td');
        const sel = document.createElement('select'); sel.className = 'sel';
        sel.innerHTML = '<option value="">未分组</option>';
        Object.keys(deptMap).forEach((id) => { if (id === '') return; const o = document.createElement('option'); o.value = id; o.textContent = deptMap[id]; sel.appendChild(o); });
        sel.value = u.department || '';
        sel.onchange = () => api('/admin/users/' + encodeURIComponent(u.username), { method: 'PUT', body: JSON.stringify({ department: sel.value }) }).then(() => loadOrg());
        tdDept.appendChild(sel);
        const tdOp = document.createElement('td');
        const toggle = document.createElement('button'); toggle.className = 'btn sm'; toggle.textContent = u.active ? '禁用' : '启用';
        toggle.onclick = () => api('/admin/users/' + encodeURIComponent(u.username), { method: 'PUT', body: JSON.stringify({ active: !u.active }) }).then(() => load());
        const reset = document.createElement('button'); reset.className = 'btn sm warn'; reset.textContent = '重置密码';
        reset.onclick = () => { appPrompt('输入新密码（' + u.username + '）', '').then((p) => { if (p) api('/admin/users/' + encodeURIComponent(u.username), { method: 'PUT', body: JSON.stringify({ password: p }) }).then((r) => appAlert(r.ok ? '已重置' : '失败')); }); };
        const del = document.createElement('button'); del.className = 'btn sm danger'; del.textContent = '删除';
        del.onclick = () => { appConfirm('确认删除 ' + u.username + '？').then((ok) => { if (ok) api('/admin/users/' + encodeURIComponent(u.username), { method: 'DELETE' }).then(() => load()); }); };
        if (u.username === 'admin') { del.disabled = true; del.textContent = '不可删'; del.className = 'btn sm'; }
        tdOp.appendChild(toggle); tdOp.appendChild(reset); tdOp.appendChild(del);
        tr.appendChild(tdDept); tr.appendChild(tdOp);
        rows.appendChild(tr);
      });
    });
  }

  $('aAdd').onclick = () => {
    const username = $('aUser').value.trim(), password = $('aPass').value, displayName = $('aName').value.trim(), role = $('aRole').value, gender = $('aGender').value, department = $('aDeptSel').value;
    if (!username) { $('aErr').textContent = '账号必填'; return; }
    api('/admin/users', { method: 'POST', body: JSON.stringify({ username, password, displayName, role, gender, department }) }).then((res) => {
      if (res.ok) { $('aErr').textContent = ''; $('aUser').value = ''; $('aPass').value = ''; $('aName').value = ''; $('aGender').value = ''; $('aDeptSel').value = ''; load(); renderDepts(); }
      else $('aErr').textContent = (res.data && res.data.error) || '添加失败';
    });
  };

  // ---- 文件存储 / 保留期 / 自动清理 ----
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function fmtBytes(n) {
    if (!n) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function fmtDate(ts) { const d = new Date(ts), p = (n) => (n < 10 ? '0' + n : n); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()); }
  const ACTION_TEXT = { trash: '移入回收站', purge: '彻底删除', restore: '恢复', skip: '跳过' };
  let storeUploadPath = ''; // 服务端文件存储目录的绝对路径（由 /admin/storage 返回）
  function loadStorage() {
    api('/admin/storage').then((res) => {
      if (!res.ok) { $('storeSummary').textContent = '读取失败（需要管理员权限）'; return; }
      const d = res.data;
      storeUploadPath = (d.uploads && d.uploads.path) || '';
      $('cfgRetention').value = d.config.fileRetentionDays;
      $('cfgTrash').value = d.config.trashDays;
      $('cfgAuto').checked = !!d.config.autoCleanFiles;
      $('storeSummary').innerHTML =
        '已用空间 <b>' + fmtBytes(d.uploads.size) + '</b>（' + d.uploads.count + ' 个文件）' +
        ' ｜ 回收站 <b>' + fmtBytes(d.trash.size) + '</b>（' + d.trash.count + ' 个）' +
        '<br>当前有 <b>' + d.uploads.expiring + '</b> 个文件已超过保留期，等待清理' +
        ' ｜ 上次清理：' + (d.config.lastCleanAt ? fmtDate(d.config.lastCleanAt) : '尚未执行');
      const tb = $('trashRows'); tb.innerHTML = '';
      if (!d.trash.items.length) { const tr = document.createElement('tr'); tr.innerHTML = '<td colspan="4" style="color:#999;">回收站是空的</td>'; tb.appendChild(tr); }
      d.trash.items.forEach((f) => {
        const tr = document.createElement('tr');
        const t1 = document.createElement('td'); t1.className = 'mono'; t1.textContent = f.name;
        const t2 = document.createElement('td'); t2.textContent = fmtBytes(f.size);
        const t3 = document.createElement('td'); t3.textContent = fmtDate(f.mtime);
        const t4 = document.createElement('td');
        const b = document.createElement('button'); b.className = 'btn sm'; b.textContent = '恢复';
        b.onclick = () => {
          appConfirm('把「' + f.name + '」恢复到可下载状态？').then((ok) => {
            if (!ok) return;
            api('/admin/storage/restore', { method: 'POST', body: JSON.stringify({ name: f.name }) }).then((r) => {
              if (r.ok) loadStorage(); else appAlert((r.data && r.data.error) || '恢复失败');
            });
          });
        };
        t4.appendChild(b); [t1, t2, t3, t4].forEach((t) => tr.appendChild(t)); tb.appendChild(tr);
      });
      const lb = $('logRows'); lb.innerHTML = '';
      if (!d.log.length) { const tr = document.createElement('tr'); tr.innerHTML = '<td colspan="4" style="color:#999;">暂无清理记录</td>'; lb.appendChild(tr); }
      d.log.forEach((g) => {
        const tr = document.createElement('tr');
        tr.innerHTML = '<td>' + fmtDate(g.ts) + '</td><td>' + esc(ACTION_TEXT[g.action] || g.action) + '</td><td class="mono">' + esc(g.name) + '</td><td>' + esc(g.reason || '') + '</td>';
        lb.appendChild(tr);
      });
    }).catch(() => { $('storeSummary').textContent = '读取失败，请检查服务端'; });
  }
  $('cfgSave').onclick = () => {
    const body = { fileRetentionDays: Number($('cfgRetention').value), trashDays: Number($('cfgTrash').value), autoCleanFiles: $('cfgAuto').checked };
    api('/admin/storage/config', { method: 'PUT', body: JSON.stringify(body) }).then((res) => {
      $('sErr').textContent = res.ok ? '已保存' : ((res.data && res.data.error) || '保存失败');
      if (res.ok) loadStorage();
      setTimeout(() => ($('sErr').textContent = ''), 2500);
    });
  };
  $('cleanNow').onclick = () => {
    appConfirm('立即执行一次清理？超过保留期的文件会先移入回收站（可恢复）。').then((ok) => {
    if (!ok) return;
    $('sErr').textContent = '清理中…';
    api('/admin/storage/cleanup', { method: 'POST' }).then((res) => {
      if (!res.ok) { $('sErr').textContent = (res.data && res.data.error) || '清理失败'; return; }
      $('sErr').textContent = '完成：移入回收站 ' + res.data.trashed + ' 个，彻底删除 ' + res.data.purged + ' 个';
      loadStorage();
      setTimeout(() => ($('sErr').textContent = ''), 4000);
    });
    });
  };
  $('openStoreDir').onclick = () => {
    if (!storeUploadPath) { $('sErr').textContent = '未获取到存储路径，请刷新重试'; setTimeout(() => ($('sErr').textContent = ''), 2500); return; }
    if (!window.api || !window.api.openDir) {
      $('sErr').textContent = '请在桌面客户端中打开（手机/网页浏览器无法打开本机文件夹）';
      setTimeout(() => ($('sErr').textContent = ''), 3500);
      return;
    }
    // openDir 返回 '' 表示成功，否则返回错误信息（如目录不在本机）
    window.api.openDir(storeUploadPath).then((err) => {
      if (err) { $('sErr').textContent = err + '（文件实际存储在服务端电脑上）'; setTimeout(() => ($('sErr').textContent = ''), 5000); }
    }).catch(() => {
      $('sErr').textContent = '打开失败，路径：' + storeUploadPath;
      setTimeout(() => ($('sErr').textContent = ''), 5000);
    });
  };

  // ---- 聊天记录备份与恢复 ----
  function bkErr(t) { $('bkErr').textContent = t; if (t) setTimeout(() => { if ($('bkErr').textContent === t) $('bkErr').textContent = ''; }, 4000); }
  function loadMsgBackup() {
    api('/admin/msg-backup').then((res) => {
      if (!res.ok) { $('msgBkSummary').textContent = '读取失败（需要管理员权限）'; return; }
      const d = res.data;
      $('bkEnabled').checked = !!d.config.enabled;
      $('bkKeep').value = d.config.keep;
      $('bkInterval').value = d.config.intervalHours;
      const last = d.config.lastBackupAt ? fmtDate(d.config.lastBackupAt) : '尚未备份';
      $('msgBkSummary').innerHTML =
        '当前聊天记录 <b>' + d.currentCount + '</b> 条 ｜ 已有备份 <b>' + d.backups.length + '</b> 份（最多保留 ' + d.config.keep + ' 份）' +
        '<br>自动备份：' + (d.config.enabled ? '已开启（每 ' + d.config.intervalHours + ' 小时）' : '已关闭') + ' ｜ 上次备份：' + last;
      const tb = $('bkRows'); tb.innerHTML = '';
      if (!d.backups.length) { const tr = document.createElement('tr'); tr.innerHTML = '<td colspan="5" style="color:#999;">暂无备份，点「立即备份」生成第一份</td>'; tb.appendChild(tr); }
      d.backups.forEach((b) => {
        const tr = document.createElement('tr');
        const t1 = document.createElement('td'); t1.textContent = fmtDate(b.ts);
        const t2 = document.createElement('td'); t2.textContent = b.count + ' 条';
        const t3 = document.createElement('td'); t3.textContent = fmtBytes(b.size);
        const t4 = document.createElement('td'); t4.textContent = b.reason || '—';
        const t5 = document.createElement('td');
        const dl = document.createElement('button'); dl.className = 'btn sm'; dl.textContent = '下载';
        dl.onclick = () => { location.href = BASE + '/admin/msg-backup/download/' + encodeURIComponent(b.name) + '?token=' + encodeURIComponent(token); };
        const rs = document.createElement('button'); rs.className = 'btn sm'; rs.textContent = '恢复';
        rs.onclick = () => {
          appConfirm('确定用「' + fmtDate(b.ts) + '」的备份（' + b.count + ' 条）恢复聊天记录吗？\n\n恢复前系统会自动备份当前数据；恢复后聊天记录将整体替换为备份内容，账号和文件不受影响。').then((ok) => {
            if (!ok) return;
            bkErr('恢复中…');
            api('/admin/msg-backup/restore', { method: 'POST', body: JSON.stringify({ name: b.name }) }).then((r) => {
              if (!r.ok) { bkErr((r.data && r.data.error) || '恢复失败'); return; }
              bkErr('已恢复 ' + r.data.count + ' 条消息');
              loadMsgBackup();
            });
          });
        };
        const del = document.createElement('button'); del.className = 'btn sm danger'; del.textContent = '删除';
        del.onclick = () => {
          appConfirm('删除「' + fmtDate(b.ts) + '」这份备份？删除后无法找回该备份。').then((ok) => {
            if (!ok) return;
            api('/admin/msg-backup/' + encodeURIComponent(b.name), { method: 'DELETE' }).then((r) => {
              if (!r.ok) { bkErr((r.data && r.data.error) || '删除失败'); return; }
              loadMsgBackup();
            });
          });
        };
        t5.appendChild(dl); t5.appendChild(rs); t5.appendChild(del);
        [t1, t2, t3, t4, t5].forEach((t) => tr.appendChild(t)); tb.appendChild(tr);
      });
    }).catch(() => { $('msgBkSummary').textContent = '读取失败，请检查服务端'; });
  }
  $('bkSaveCfg').onclick = () => {
    const body = { enabled: $('bkEnabled').checked, keep: Number($('bkKeep').value), intervalHours: Number($('bkInterval').value) };
    api('/admin/msg-backup/config', { method: 'PUT', body: JSON.stringify(body) }).then((res) => {
      bkErr(res.ok ? '已保存' : ((res.data && res.data.error) || '保存失败'));
      if (res.ok) loadMsgBackup();
    });
  };
  $('bkNow').onclick = () => {
    bkErr('备份中…');
    api('/admin/msg-backup/now', { method: 'POST', body: JSON.stringify({ reason: '管理员手动备份' }) }).then((res) => {
      if (!res.ok || !res.data.ok) { bkErr((res.data && res.data.error) || '备份失败'); return; }
      bkErr('已备份 ' + res.data.count + ' 条消息');
      loadMsgBackup();
    });
  };

  // ---- 清理聊天记录（影响所有成员，清理前服务端强制留底）----
  function clrErr(msg) { $('clrErr').textContent = msg || ''; }
  $('clrBtn').onclick = () => {
    const scope = $('clrScope').value;
    const scopeName = { all: '全部聊天记录', public: '公共频道', private: '私聊', group: '群聊' }[scope] || scope;
    appConfirm(
      '确定清理「' + scopeName + '」吗？\n\n' +
      '· 所有成员本机看到的对应聊天记录会一并消失；\n' +
      '· 清理前系统会自动留底一份完整备份（可从上方备份列表恢复）；\n' +
      '· 账号、部门、文件不受影响。\n\n' +
      '此操作不可直接撤销，只能从备份恢复。',
      '清理聊天记录 · 高危操作'
    ).then((ok) => {
      if (!ok) return;
      clrErr('清理中…');
      $('clrBtn').disabled = true;
      api('/admin/messages/clear', { method: 'POST', body: JSON.stringify({ scope: scope }) }).then((res) => {
        $('clrBtn').disabled = false;
        if (!res.ok || !res.data.ok) { clrErr((res.data && res.data.error) || '清理失败'); return; }
        clrErr('已清理 ' + res.data.removed + ' 条，留底备份：' + (res.data.backup || '无'));
        loadMsgBackup();
      }).catch(() => { $('clrBtn').disabled = false; clrErr('清理失败：网络错误'); });
    });
  };

  // ---- 公共频道发言权限（全员禁言 + 白名单）----
  let pubUsers = [];
  function pubErr(msg) { $('pubErr').textContent = msg || ''; }
  function loadPublicConfig() {
    Promise.all([
      api('/admin/users'),
      api('/admin/public-config'),
    ]).then(([uRes, cRes]) => {
      if (!uRes.ok || !cRes.ok) { $('pubSummary').textContent = '读取失败，请检查服务端'; return; }
      pubUsers = (uRes.data || []).filter((u) => u.active !== false);
      const cfg = cRes.data || {};
      $('pubMute').checked = !!cfg.enabled;
      const white = new Set(cfg.whitelist || []);
      const box = $('pubWhitelist'); box.innerHTML = '';
      pubUsers.forEach((u) => {
        const isAdmin = u.role === 'admin';
        const label = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox'; cb.value = u.username;
        cb.checked = isAdmin || white.has(u.username);
        if (isAdmin) cb.disabled = true; // 管理员恒定可发，不允许取消
        const txt = document.createElement('span');
        txt.textContent = (u.displayName || u.username) + '（' + u.username + '）';
        label.appendChild(cb); label.appendChild(txt);
        if (isAdmin) { const tag = document.createElement('span'); tag.className = 'wl-admin'; tag.textContent = '管理员'; label.appendChild(tag); }
        box.appendChild(label);
      });
      $('pubSummary').textContent = cfg.enabled
        ? '当前状态：已开启全员禁言，仅白名单人员可在公共频道发言'
        : '当前状态：未禁言，所有成员都可在公共频道发言';
    }).catch(() => { $('pubSummary').textContent = '读取失败，请检查服务端'; });
  }
  function checkedWhitelist() {
    return Array.from($('pubWhitelist').querySelectorAll('input[type=checkbox]:checked')).map((cb) => cb.value);
  }
  $('pubSelAll').onclick = () => { $('pubWhitelist').querySelectorAll('input[type=checkbox]').forEach((cb) => { cb.checked = true; }); };
  $('pubSelNone').onclick = () => { $('pubWhitelist').querySelectorAll('input[type=checkbox]').forEach((cb) => { if (!cb.disabled) cb.checked = false; }); };
  $('pubSave').onclick = () => {
    const body = { enabled: $('pubMute').checked, whitelist: checkedWhitelist() };
    pubErr('保存中…');
    api('/admin/public-config', { method: 'PUT', body: JSON.stringify(body) }).then((res) => {
      if (!res.ok) { pubErr((res.data && res.data.error) || '保存失败'); return; }
      pubErr('已保存，对所有在线成员立即生效');
      loadPublicConfig();
    }).catch(() => pubErr('保存失败，请检查服务端'));
  };

  loadOrg().then(() => { load(); renderDepts(); loadCompany(); fillDeptSelect(); loadStorage(); loadMsgBackup(); loadPublicConfig(); });
})();
