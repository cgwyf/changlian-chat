/* 畅联 - Electron 预加载脚本（桥接主进程与渲染进程） */
const { ipcRenderer } = require('electron');

function getClientVersion() {
  try { return require('./package.json').version || ''; } catch (e) { return ''; }
}

// 暴露给渲染进程（contextIsolation: false，renderer 可直接用 window.api）
window.api = {
  getServer: () => ipcRenderer.invoke('get-server'),
  getSession: () => ipcRenderer.invoke('get-session'),
  saveServer: (url) => ipcRenderer.invoke('save-server', url),
  // 服务端连不上时的离线页：探测恢复 / 重试 / 改地址
  probeServer: () => ipcRenderer.invoke('probe-server'),
  retryServer: () => ipcRenderer.invoke('retry-server'),
  showBootstrap: () => ipcRenderer.invoke('show-bootstrap'),
  getAutoLaunch: () => ipcRenderer.invoke('get-auto-launch'),
  setAutoLaunch: (on) => ipcRenderer.invoke('set-auto-launch', on),
  openSettings: () => ipcRenderer.send('open-settings'),
  closeHelp: () => ipcRenderer.send('close-help'),
  clientVersion: getClientVersion(),
  // 更新已回退为手动模式：不再有主进程后台检测/静默安装接口。
  // hasAutoUpdate 保留为 false 兼容标记（前端不再据此分流，统一走手动横幅）。
  hasAutoUpdate: false,
  // 原生下载：新壳才有的能力，界面据此走「真实进度 + 保存路径」通道；旧壳/网页自动降级
  hasNativeDownload: true,
  onDownloadEvent: (cb) => {
    ['dl-start', 'dl-progress', 'dl-done'].forEach((ch) => {
      ipcRenderer.on(ch, (e, data) => { try { cb(ch, data); } catch (err) {} });
    });
  },
  showInFolder: (p) => ipcRenderer.invoke('show-in-folder', p),
  // 直接打开目录（管理后台「打开文件位置」）
  openDir: (p) => ipcRenderer.invoke('open-dir', p),
  openFile: (p, name) => ipcRenderer.invoke('open-file', p, name),
  // 打开聊天里的文件 / 文件夹（文件夹会自动解压成真正的目录）
  openItem: (payload) => ipcRenderer.invoke('open-item', payload),
  // 只把 ZIP 解压成真实文件夹并落盘，不打开（接收完成时静默解压）
  unzipFolder: (payload) => ipcRenderer.invoke('unzip-folder', payload),
  // 真实文件夹传输：按目录结构逐个文件下载到本机，不经过压缩包
  downloadFolder: (payload) => ipcRenderer.invoke('download-folder', payload),
  onFolderDownload: (cb) => ipcRenderer.on('folder-dl-progress', (e, d) => { try { cb(d); } catch (err) {} }),

  // ---------- P2P 直传（文件不落服务器磁盘）----------
  // 取得 File 对象在本机的真实磁盘路径（不把文件读进内存）
  getPathForFile: (file) => {
    try { return require('electron').webUtils.getPathForFile(file); } catch (e) { return ''; }
  },
  // 发送方：把本机文件挂出来供对方直连拉取
  p2pHost: (payload) => ipcRenderer.invoke('p2p-host', payload),
  p2pHostStop: (token) => ipcRenderer.invoke('p2p-host-stop', token),
  // 接收方：先直连发送方拉取（保留目录结构）
  p2pFetchDirect: (payload) => ipcRenderer.invoke('p2p-fetch-direct', payload),
  // 接收方：直连失败时走服务端内存中转，分片写入暂存区
  p2pStageWrite: (payload) => ipcRenderer.invoke('p2p-stage-write', payload),
  p2pStageFinish: (payload) => ipcRenderer.invoke('p2p-stage-finish', payload),
  p2pStageProgress: (payload) => ipcRenderer.invoke('p2p-stage-progress', payload),
  p2pStageClear: (id) => ipcRenderer.invoke('p2p-stage-clear', id),
  onP2pProgress: (cb) => ipcRenderer.on('p2p-progress', (e, d) => { try { cb(d); } catch (err) {} }),
  hasImageWindow: true,
  openImageWindow: (url, name) => ipcRenderer.invoke('open-image-window', url, name),
  openMediaWindow: (items, index) => ipcRenderer.invoke('open-media-window', items, index),
  downloadMedia: (url, name) => ipcRenderer.invoke('media-download', url, name),
  pickDownloadDir: () => ipcRenderer.invoke('pick-download-dir'),
  // 文件默认保存位置（设置里持久化）
  getDownloadDir: () => ipcRenderer.invoke('get-download-dir'),
  setDownloadDir: (dir) => ipcRenderer.invoke('set-download-dir', dir),
  pickAndSetDownloadDir: () => ipcRenderer.invoke('pick-and-set-download-dir'),
  // 空间管理：打开存储目录 / 只读统计占用
  openDownloadDir: () => ipcRenderer.invoke('open-download-dir'),
  getStorageInfo: () => ipcRenderer.invoke('get-storage-info'),
  trashStorageFiles: (names) => ipcRenderer.invoke('trash-storage-files', names),
  openSpaceWindow: () => ipcRenderer.invoke('open-space-window'),
  // 独立设置窗口：与主窗口互相同步设置变更
  // 聊天记录备份：另存为本地文件 / 从本地文件读取（设置窗口用）
  chatBackupSave: (payload) => ipcRenderer.invoke('chat-backup-save', payload),
  chatBackupOpen: () => ipcRenderer.invoke('chat-backup-open'),
  openSettingsWindow: () => ipcRenderer.invoke('open-settings-window'),
  // 独立查找聊天内容窗口
  openSearchWindow: (payload) => ipcRenderer.invoke('open-search-window', payload),
  getSearchData: () => ipcRenderer.invoke('get-search-data'),
  searchJump: (id) => ipcRenderer.send('search-jump', id),
  onSearchJump: (cb) => ipcRenderer.on('search-jump', (e, id) => { try { cb(id); } catch (err) {} }),
  // 独立新建群聊窗口（可拖出主程序、自由缩放）
  openGroupWindow: () => ipcRenderer.invoke('open-group-window'),
  closeGroupWindow: () => ipcRenderer.invoke('close-group-window'),
  notifyGroupCreated: (group) => ipcRenderer.send('group-created', group),
  onGroupCreated: (cb) => ipcRenderer.on('group-created', (e, g) => { try { cb(g); } catch (err) {} }),
  // 独立添加群成员窗口
  openGroupAddWindow: (payload) => ipcRenderer.invoke('open-group-add-window', payload),
  getGroupAddData: () => ipcRenderer.invoke('get-group-add-data'),
  closeGroupAddWindow: () => ipcRenderer.invoke('close-group-add-window'),
  notifyGroupMembersAdded: (payload) => ipcRenderer.send('group-members-added', payload),
  onGroupMembersAdded: (cb) => ipcRenderer.on('group-members-added', (e, p) => { try { cb(p); } catch (err) {} }),
  // 独立发起私聊窗口
  openPrivateWindow: () => ipcRenderer.invoke('open-private-window'),
  closePrivateWindow: () => ipcRenderer.invoke('close-private-window'),
  notifyPrivateStarted: (p) => ipcRenderer.send('private-started', p),
  onPrivateStarted: (cb) => ipcRenderer.on('private-started', (e, p) => { try { cb(p); } catch (err) {} }),
  emitSettingsAction: (action, payload) => ipcRenderer.send('settings-action', action, payload),
  onSettingsAction: (cb) => ipcRenderer.on('settings-action', (e, action, payload) => { try { cb(action, payload); } catch (err) {} }),

  // 屏幕截图：新壳才有；网页/旧壳自动降级隐藏截图按钮
  hasScreenshot: true,
  startScreenshot: () => ipcRenderer.invoke('start-screenshot'),
  onScreenshot: (cb) => ipcRenderer.on('screenshot-captured', (e, dataUrl) => { try { cb(dataUrl); } catch (err) {} }),
  // 通知点击后把桌面窗口调到前台
  focusWindow: () => ipcRenderer.send('focus-window'),
  // 系统原生通知（藏到托盘也能弹，不依赖浏览器权限）
  nativeNotify: (data) => ipcRenderer.send('native-notify', data),
  hasNativeNotify: true,
  setTrayUnread: (count) => ipcRenderer.send('set-tray-unread', count),
  onNotifyJump: (cb) => ipcRenderer.on('notify-jump', (e, key) => { try { cb(key); } catch (err) {} }),
  // 窗口可见性：藏到托盘时来的消息也算未读
  onWinVisible: (cb) => ipcRenderer.on('win-visible', (e, v) => { try { cb(v); } catch (err) {} }),
  // 自绘标题栏按钮：min / max / close
  winControl: (action) => ipcRenderer.send('win-control', action),
};
