'use strict';
// 渲染进程桥：扫码登录 / 抓取登录态 / 管理 WebContentsView 内嵌登录浏览器
// 必须用 contextBridge 暴露（contextIsolation 下直接 window 赋值对页面不可见）
const { ipcRenderer, contextBridge } = require('electron');

const bridge = {
  openWebLogin: () => ipcRenderer.send('open-web-login'),
  grab: () => ipcRenderer.send('grab-login'),
  grabWebView: (wcId) => ipcRenderer.send('grab-login-webview', wcId),
  clearLoginSession: () => ipcRenderer.send('clear-login-session'),
  onGrabDone: (cb) => ipcRenderer.on('grab-done', (_e, data) => cb(data)),
  onMetaUpdated: (cb) => ipcRenderer.on('meta-updated', (_e, data) => cb(data)),
  onLoginCleared: (cb) => ipcRenderer.on('login-session-cleared', (_e, data) => cb(data)),
  // WebContentsView 内嵌登录浏览器（替代有视口 bug 的 <webview> 标签）
  attachLoginView: (opts) => ipcRenderer.send('attach-login-view', opts),
  resizeLoginView: (rect) => ipcRenderer.send('resize-login-view', rect),
  detachLoginView: () => ipcRenderer.send('detach-login-view'),
  reloadLoginView: () => ipcRenderer.send('reload-login-view'),
  grabLoginView: () => ipcRenderer.send('grab-login-view'),
  winCtl: (action) => ipcRenderer.send('win-ctl', action),
  onAttachDone: (cb) => ipcRenderer.on('attach-login-view-ok', (_e, data) => cb(data))
};

try {
  if (contextBridge && contextBridge.exposeInMainWorld) {
    contextBridge.exposeInMainWorld('wbShell', bridge);
  }
} catch (e) { /* 降级：直接赋值（contextIsolation 关闭时可用） */ }
if (!window.wbShell) window.wbShell = bridge;
