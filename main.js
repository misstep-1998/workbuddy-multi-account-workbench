'use strict';
// WorkBuddy 多账号工作台 · 桌面版 v2
// ① 扫码登录后自动抓取 token 并写回引擎凭据（关页面即入库）
// ② 原生操作界面（实体按键，非网页套壳）
// ③ 启动双开关：窗口版 / 网页版，数据同源自动同步

const { app, BrowserWindow, Menu, ipcMain, webContents, session, WebContentsView, Tray, dialog, nativeImage, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const { spawn } = require('child_process');
const crypto = require('crypto');

// 正常启动走硬件 GPU（内嵌网页才流畅）；软件渲染只在 WB_SOFTGPU=1 测试分支强制。
// 此前这里无条件 append swiftshader，把所有启动场景都压成软件渲染，内嵌页卡顿的根因。
app.commandLine.appendSwitch('no-sandbox');

// 预加载桥：渲染进程请求抓取 webview 登录态 → 主进程执行写回
ipcMain.on('grab-login-webview', (event, wcId) => {
  try {
    const contents = webContents.fromId(Number(wcId));
    if (!contents || contents.isDestroyed()) {
      event.reply('grab-done', { ok: false, msg: '登录页不可用，请重新打开' });
      return;
    }
    grabFromContents(contents).then((grab) => {
      if (!grab) { event.reply('grab-done', { ok: false, msg: '抓取失败' }); return; }
      const dumpPath = path.join(APP_DATA, `grab-webview-${Date.now()}.json`);
      fs.writeFileSync(dumpPath, JSON.stringify(grab, null, 2), 'utf-8');
      const ok = writeCredentialBack(grab);
      event.reply('grab-done', {
        ok,
        msg: ok
          ? '网页登录已确认；凭据以官方客户端为准，将自动同步'
          : '网页登录已识别。注意：网页扫码无法产出引擎凭据，请在官方客户端登录该账号，本软件会自动同步绑定'
      });
      logLine(`webview grab: ok=${ok} url=${grab.url.slice(0, 50)}`);
    });
  } catch (e) {
    event.reply('grab-done', { ok: false, msg: String(e).slice(0, 80) });
  }
});

// 清除扫码登录分区的登录态，使下次打开显示官方二维码页而非"选择账号"缓存
ipcMain.on('clear-login-session', (event) => {
  try {
    const ses = session.fromPartition('persist:web-login');
    ses.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'serviceworkers', 'cache', 'caches'] })
      .then(() => event.reply('login-session-cleared', { ok: true }))
      .catch((e) => event.reply('login-session-cleared', { ok: false, msg: String(e).slice(0, 100) }));
  } catch (e) {
    event.reply('login-session-cleared', { ok: false, msg: String(e).slice(0, 100) });
  }
});

// 打包后 exe 在 dist/win-unpacked/，引擎与数据放在 exe 同目录的 engine/ 下；
// 开发模式（electron .）则用源码目录下的 dist/win-unpacked。
const BASE_DIR = app.isPackaged ? path.dirname(process.execPath) : path.join(__dirname, 'dist', 'win-unpacked');
const ENGINE_EXE = path.join(BASE_DIR, 'engine/WorkBuddy多账号工作台.exe');
const ENGINE_PORT = 8765;
const ENGINE_BASE = `http://127.0.0.1:${ENGINE_PORT}`;
const ENGINE_DATA_DIR = path.join(BASE_DIR, 'engine/data');
const ACCOUNTS_DIR = path.join(ENGINE_DATA_DIR, 'accounts');
const SHELL_PORT = 8766;
const APP_VERSION = 'v3.0';
let APP_DATA = '';

let engineProc = null;
let mainWindow = null;

// ===== 签到模式（手动 / 自动）与托盘常驻 =====
// 自动模式：关闭窗口最小化到任务栏托盘，引擎保持运行，每日自动签到照常执行；
// 手动模式（新装默认）：关闭即退出，签到由用户点「立即签到全部」完成。
let tray = null;
let forceQuit = false;

function readShellCfg() {
  try {
    return Object.assign({ checkinMode: 'manual', greetMode: 'manual', greetTime: '08:20', trayTipShown: false },
      JSON.parse(fs.readFileSync(path.join(APP_DATA, 'shell_config.json'), 'utf-8')) || {});
  } catch (_) {}
  return { checkinMode: 'manual', greetMode: 'manual', greetTime: '08:20', trayTipShown: false };
}

function writeShellCfg(cfg) {
  try { fs.writeFileSync(path.join(APP_DATA, 'shell_config.json'), JSON.stringify(cfg, null, 2), 'utf-8'); } catch (_) {}
  applyCheckinMode(cfg);
}

// 任一自动任务开启（签到/自动问候）都需要托盘常驻
function isAutoMode(cfg) {
  return !!(cfg && (cfg.checkinMode === 'auto' || cfg.greetMode === 'auto'));
}
function applyCheckinMode(cfg) {
  if (isAutoMode(cfg)) ensureTray();
  else destroyTray();
}

function trayIconImage() {
  try {
    const p = path.join(BASE_DIR, 'build', 'icon.ico');
    if (fs.existsSync(p)) return nativeImage.createFromPath(p);
  } catch (_) {}
  return null;
}

function ensureTray() {
  if (tray) return;
  try {
    const icon = trayIconImage();
    tray = icon ? new Tray(icon) : new Tray(nativeImage.createEmpty());
    tray.setToolTip('WorkBuddy 多账号工作台 · 自动任务运行中');
    const menu = Menu.buildFromTemplate([
      { label: '打开工作台', click: () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } } },
      { type: 'separator' },
      { label: '退出', click: () => { forceQuit = true; if (mainWindow) mainWindow.close(); app.quit(); } }
    ]);
    tray.setContextMenu(menu);
    tray.on('click', () => { if (mainWindow) { mainWindow.show(); mainWindow.focus(); } });
    logLine('tray created (auto mode: checkin/greet)');
  } catch (e) { logLine('tray create failed: ' + e.message); }
}

function destroyTray() {
  if (!tray) return;
  try { tray.destroy(); } catch (_) {}
  tray = null;
  logLine('tray destroyed (manual checkin mode)');
}

// ===== 引擎 GET 助手 + 今日消耗快照 =====
function engineGet(p) {
  return new Promise((resolve, reject) => {
    const r = http.request(ENGINE_BASE + p, { method: 'GET', timeout: 8000 }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    r.on('error', reject);
    r.on('timeout', () => { try { r.destroy(new Error('timeout')); } catch (_) {} reject(new Error('engine timeout')); });
    r.end();
  });
}

function localDateStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// 每日消耗基线：当日首次查询时记录各账号"已用总量"，之后 今日消耗 = 当前已用 - 基线
function loadPointsSnap() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ENGINE_DATA_DIR, 'points_snap.json'), 'utf-8')) || {};
  } catch (_) {}
  return {};
}

function savePointsSnap(snap) {
  try { fs.writeFileSync(path.join(ENGINE_DATA_DIR, 'points_snap.json'), JSON.stringify(snap, null, 2), 'utf-8'); } catch (_) {}
}

// 记录一次各账号"已用总量"快照（滚动历史基线）。由 /__wb_points__ 与定时器共用。
// 自动模式下每 30 分钟调用一次，保证 hist[today] 密集、上一天最后一条记录尽量晚，
// 明日"今日消耗"基线精度最高。
// 旧版快照把"当天首次查询值"放在 snap.base；迁移进 hist[today]（取较小者，修复被后续快照
// 误覆写的基线），迁移完删除旧字段。此函数让今日基线 = 当天第一次记录的已用量。
function migratePointsBase(snap, today) {
  if (!snap.base || typeof snap.base !== 'object') return;
  snap.hist[today] = snap.hist[today] || {};
  for (const uid of Object.keys(snap.base)) {
    const v = parseFloat(snap.base[uid]);
    if (!isFinite(v)) continue;
    if (snap.hist[today][uid] === undefined || snap.hist[today][uid] > v) snap.hist[today][uid] = v;
  }
  delete snap.base;
}

async function recordPointsSnap() {
  const snap = loadPointsSnap();
  const today = localDateStr();
  snap.date = today;
  snap.hist = snap.hist || {};
  snap.hist[today] = snap.hist[today] || {};
  migratePointsBase(snap, today);
  const b = await engineGet('/api/balances');
  for (const r of (b.rows || [])) {
    const usedTotal = (r.packages || []).reduce((s, p) => s + (p.unit === 'credits' ? (parseFloat(p.used) || 0) : 0), 0);
    // 基线语义：hist[today] = 当天第一次记录的值（只在为空时写入）。
    // 此前每次快照都覆写 hist[today]，导致基线被污染成最新值、今日消耗恒为 0 —— 已修复。
    if (snap.hist[today][r.uid] === undefined) snap.hist[today][r.uid] = usedTotal;
  }
  // 只保留最近 8 天
  const ds = Object.keys(snap.hist).sort();
  if (ds.length > 8) ds.slice(0, ds.length - 8).forEach((d) => { delete snap.hist[d]; });
  savePointsSnap(snap);
}
let webViewWindow = null;
const loginWindows = new Map();

// ---------- 内嵌登录浏览器（WebContentsView 方案） ----------
// <webview> 标签在 Electron 33 打包应用里存在 guest 视口高度同步 bug（宽度跟随、高度永远卡在默认 150px），
// 表现为官方登录页内容缩成一小条、下方大片空白。改用主进程 WebContentsView：setBounds 完全可控。
const LOGIN_URL = 'https://www.workbuddy.cn/login/?platform=usercenter&state=0&redirect_uri=https%3A%2F%2Fwww.workbuddy.cn%2Fprofile%2Fgrowth-center';
// 已登录账号要停留的应用内页（个人中心/成长中心）。登录态保存在 persist 分区 Cookie 中，
// 已进入登录态的账号再次打开标签时直接加载本页，不能再走一遍 state 登录流程——那是"离开就掉登录"的根因。
const APP_HOME_URL = 'https://www.workbuddy.cn/profile/growth-center';
// 官方页的二维码是微信 qrconnect 跨域 iframe（默认仅 ~336x182，二维码在里面更小）。
// 双层放大：① 父页面 CSS 把 iframe 元素撑到铺满可视区；② 对微信 OOPIF 帧单独 setZoomFactor
// （跨域 iframe 的缩放独立于主页面，必须单独施加）。
const LOGIN_QR_CSS_MAIN =
  '[class*="qrcode"]{' +
    'position:fixed!important;left:50%!important;top:50%!important;transform:translate(-50%,-50%)!important;' +
    'width:94vw!important;height:86vh!important;max-width:none!important;' +
    'margin:0!important;padding:0!important;overflow:visible!important;z-index:9999!important}' +
  '[class*="qrcode"] iframe{' +
    'width:100%!important;height:100%!important;border:none!important}' +
  '[class*="qrcode"] img,[class*="qrcode"] canvas{' +
    'width:auto!important;height:auto!important;max-width:100%!important;max-height:100%!important}';
let loginView = null;
let loginViewPartition = '';
let loginViewQrZoom = 2.0;

// 微信 qrconnect 页支持 href 参数注入自定义 CSS —— WorkBuddy 官方正是用它把二维码压成 200x200。
// 我们用 webRequest 拦截 qrconnect 请求，把 href 换成"放大版"CSS：二维码 430px、占满可视区。
const QR_CONNECT_CSS =
  'body{background:#fff !important}' +
  '.impowerBox .info{display:none}' +
  '.impowerBox .title{display:none}' +
  '.impowerBox .qrcode{width:430px!important;height:430px!important;border:none!important;margin-top:6px!important}' +
  '.wrp_code{width:430px!important;height:430px!important;overflow:visible!important}' +
  '.wrp_code img{width:430px!important;height:430px!important}' +
  '.impowerBox .qrcode img{width:430px!important;height:430px!important}' +
  '.status{padding-top:8px!important}' +
  '.qlogin_mod{padding-top:10px}';
const QR_CONNECT_HREF = 'data:text/css;base64,' + Buffer.from(QR_CONNECT_CSS, 'utf-8').toString('base64');

function registerQrCssInterceptor(partitionName) {
  try {
    const ses = session.fromPartition(partitionName);
    ses.webRequest.onBeforeRequest({ urls: ['*://open.weixin.qq.com/connect/qrconnect*'] }, (details, callback) => {
      try {
        const u = new URL(details.url);
        u.searchParams.set('href', QR_CONNECT_HREF);
        logLine('qrconnect intercepted: href replaced');
        callback({ redirectUrl: u.toString() });
      } catch (_) { callback({}); }
    });
    logLine('qrconnect css interceptor registered for ' + partitionName);
  } catch (e) {
    logLine('qrconnect interceptor err: ' + e.message);
  }
}

// 微信 qrconnect 是跨域 OOPIF 帧，它的缩放独立于主页面，遍历所有 webContents 单独施加
function zoomWeixinFrames(factor) {
  try {
    webContents.getAllWebContents().forEach((wc) => {
      try {
        if (!wc.isDestroyed() && /open\.weixin\.qq\.com|qrconnect/.test(wc.getURL())) {
          wc.setZoomFactor(factor);
        }
      } catch (_) {}
    });
  } catch (_) {}
}

// 登录视图销毁后 webContents 会变成 undefined；所有异步回调统一走此守卫，避免主进程崩溃
function viewAlive(view) {
  return !!(view && view.webContents && !view.webContents.isDestroyed());
}

// 官方登录页原样展示：不再注入二维码放大样式、不再改写微信 qrconnect 样式。
// 这样手机号登录等官方提供的所有登录方式都能正常显示和使用。
function applyLoginViewChrome() { /* no-op：保留函数占位兼容历史调用 */ }

function grabLoginViewNow() {
  if (!viewAlive(loginView)) return;
  grabFromContents(loginView.webContents).then((grab) => {
    if (!grab) { if (mainWindow) mainWindow.webContents.send('grab-done', { ok: false, msg: '抓取失败，请确认已登录' }); return; }
    const dumpPath = path.join(APP_DATA, `grab-webview-${Date.now()}.json`);
    fs.writeFileSync(dumpPath, JSON.stringify(grab, null, 2), 'utf-8');
    const ok = writeCredentialBack(grab);
    if (mainWindow) mainWindow.webContents.send('grab-done', {
      ok,
      msg: ok
        ? '网页登录已确认；凭据以官方客户端为准，将自动同步'
        : '网页登录已识别。注意：网页扫码无法产出引擎凭据，请在官方客户端登录该账号，本软件会自动同步绑定'
    });
    logLine(`login-view grab: ok=${ok} url=${grab.url.slice(0, 50)}`);
  }).catch(() => {});
}

ipcMain.on('attach-login-view', (event, opts) => {
  try {
    const o = opts || {};
    if (!mainWindow) { event.reply('attach-login-view-ok', { error: 'window gone' }); return; }
    if (loginView) {
      try { mainWindow.contentView.removeChildView(loginView); } catch (_) {}
      try { loginView.webContents.destroy(); } catch (_) {}
      loginView = null;
    }
    // 切换标签时停掉上一分区的登录轮询，避免旧轮询器卡住新会话的启动判断
    stopStateLogin(loginViewPartition);
    loginView = new WebContentsView({
      webPreferences: {
        partition: o.partition || 'persist:wb-acc-default',
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false
      }
    });
    mainWindow.contentView.addChildView(loginView);
    loginView.setBackgroundColor('#ffffffff');
    // 不再注册二维码放大拦截器：官方登录页怎么显示就怎么显示（含手机号等多种登录方式）。
    loginView.setBounds({
      x: Math.max(0, Math.round(o.x || 0)), y: Math.max(0, Math.round(o.y || 0)),
      width: Math.max(1, Math.round(o.width || 1)), height: Math.max(1, Math.round(o.height || 1))
    });
    try { loginView.webContents.setZoomFactor(o.zoom || 1); } catch (_) {}
    // 会话保持：已绑定账号的持久分区若已有有效登录态，直接打开应用内页（保持登录状态），
    // 不再重复走 state 登录流程——重复登录正是"离开页面就要求重新登录"的根因。
    loginViewPartition = o.partition || 'persist:wb-acc-default';
    const targetPartition = loginViewPartition;
    const targetView = loginView;
    if (targetPartition.startsWith('persist:wb-acc-') && targetPartition !== 'persist:wb-acc-default') {
      // 登录态判定：本地 cookie 可能尚未加载完 → 重试；仍不确定时以"服务端是否放行"为准，
      // 绝不能因为误判就启动 state 登录把已有会话冲掉。
      const confirmLoggedIn = async () => {
        for (let i = 0; i < 3; i++) {
          if (await isPartitionLoggedIn(targetPartition)) return true;
          await new Promise((r) => setTimeout(r, 1200));
        }
        // 二次确认：打开应用内页，若没被服务端踢回登录页就说明会话有效
        try {
          targetView.webContents.loadURL(APP_HOME_URL);
          for (let i = 0; i < 10; i++) {
            await new Promise((r) => setTimeout(r, 1200));
            if (!viewAlive(targetView)) return false;
            const u = String(targetView.webContents.getURL() || '');
            if (u && !/\/login(\/|\?)/.test(u)) return true;
          }
        } catch (_) {}
        return false;
      };
      confirmLoggedIn().then((loggedIn) => {
        if (!viewAlive(targetView) || pollAbortFor(targetPartition)) return;
        if (!loggedIn) {
          // 分区确实没有可用会话（老账号凭据失效或首次建立会话）：走官方 state 流程重新登录，
          // 登录成功后 Cookie 直接留在该持久分区，以后切换无需再扫。
          logLine(`login-view(${targetPartition.slice(14, 22)}): 尚无持久登录态，启动 state 登录`);
          startStateLogin(targetView, targetPartition);
          return;
        }
        logLine(`login-view(${targetPartition.slice(14, 22)}): 检测到已有登录态，直接打开应用内页（保持会话）`);
        try { targetView.webContents.loadURL(APP_HOME_URL); } catch (_) {}
        // 注意：此处不能发 grab-done。前端收到后会重渲染登录页 → 再次 attach → 再次通知，
        // 形成死循环（实测数分钟内上千次挂载并把引擎接口拖成 502）。
      }).catch(() => {});
    } else {
      // 兜底：默认分区仍走官方 auth/state 协议创建登录态
      startStateLogin(loginView, loginViewPartition);
    }
    loginViewQrZoom = o.qrZoom || 2.0;
    loginView.webContents.on('did-finish-load', () => {
      // 页面加载完成后延迟同步视图位置，确保可见
      setTimeout(function () {
        if (viewAlive(loginView)) {
          try {
            const r = loginView.getBounds();
            logLine(`login-view loaded: bounds=${Math.round(r.width)}x${Math.round(r.height)} url=${String(loginView.webContents.getURL()).slice(0, 60)}`);
          } catch (_) {}
        }
      }, 1500);
      // 头像/昵称识别：页面稳定后抓取。已登录账号停留应用内页时多次尝试，抓到即止。
      if (targetPartition.startsWith('persist:wb-acc-') && targetPartition !== 'persist:wb-acc-default') {
        [2500, 6000, 12000, 20000, 35000].forEach(function (ms) {
          setTimeout(function () { grabAccountAvatar(targetView, targetPartition); }, ms);
        });
      }
    });
    // 关键：绝不在 did-navigate 时抓取并发 grab-done。已登录账号打开应用内页会走到这里，
    // 一旦通知前端 → 重渲染登录页 → 重新 attach → 再次 loadURL → 再次通知，形成闪屏死循环。
    // 凭据写入只由 state 登录轮询成功后负责；手动抓取由右侧「手动抓取」按钮触发。
    loginView.webContents.on('did-navigate', (_e, url) => {
      logLine(`login-view did-navigate: ${String(url).slice(0, 90)}（仅记录，不触发抓取/通知）`);
    });
    event.reply('attach-login-view-ok', { wcId: loginView.webContents.id });
    logLine(`login view attached partition=${o.partition || 'default'} rect=${Math.round(o.width)}x${Math.round(o.height)} zoom=${o.zoom}`);
  } catch (e) {
    event.reply('attach-login-view-ok', { error: String(e).slice(0, 120) });
    logLine('attach login view error: ' + e.message);
  }
});

ipcMain.on('resize-login-view', (event, rect) => {
  if (!loginView || !mainWindow) return;
  try {
    const w = Math.max(1, Math.round(rect.width || rect.w || 1)), h = Math.max(1, Math.round(rect.height || rect.h || 1));
    const prev = loginView.getBounds();
    if (prev.width !== w || prev.height !== h) {
      let senderUrl = '';
      try { senderUrl = String(event.sender.getURL() || '').slice(0, 60); } catch (_) {}
      logLine(`login-view resize: ${Math.round(prev.width)}x${Math.round(prev.height)} -> ${w}x${h} sender=wc${event.sender.id} ${senderUrl}`);
    }
    loginView.setBounds({
      x: Math.max(0, Math.round(rect.x || 0)), y: Math.max(0, Math.round(rect.y || 0)),
      width: w, height: h
    });
  } catch (_) {}
});

ipcMain.on('detach-login-view', () => {
  if (loginView && mainWindow) {
    try { mainWindow.contentView.removeChildView(loginView); } catch (_) {}
    try { loginView.webContents.destroy(); } catch (_) {}
    loginView = null;
    logLine('login view detached');
  }
  stopStateLogin(loginViewPartition);
  loginViewPartition = '';
});

ipcMain.on('reload-login-view', () => {
  if (viewAlive(loginView)) {
    const part = loginViewPartition || 'persist:wb-acc-default';
    isPartitionLoggedIn(part).then((loggedIn) => {
      if (!viewAlive(loginView)) return;
      // 已登录账号重载应留在应用内页（保持会话）；只有临时分区/未登录才回登录页
      const url = (loggedIn && part.startsWith('persist:wb-acc-')) ? APP_HOME_URL : LOGIN_URL;
      try { loginView.webContents.loadURL(url); } catch (_) {}
    }).catch(() => {
      try { loginView.webContents.loadURL(LOGIN_URL); } catch (_) {}
    });
  }
});

ipcMain.on('grab-login-view', () => grabLoginViewNow());

// 自绘窗口控件（参考 Electron 官方 custom-title-bar / custom-window-controls 方案）
ipcMain.on('win-ctl', (_e, action) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    if (action === 'minimize') mainWindow.minimize();
    else if (action === 'maximize') mainWindow.isMaximized() ? mainWindow.unmaximize() : mainWindow.maximize();
    else if (action === 'close') mainWindow.close();
  } catch (_) {}
});

function logLine(msg) {
  try {
    const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
    console.log('[log]', line);
    fs.appendFileSync(path.join(APP_DATA, 'shell.log'), line + '\n', 'utf-8');
  } catch (_) {}
}

function httpGetJson(url, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: { 'User-Agent': 'WorkBuddyDesktop/2.0' } }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(body) }); }
        catch (e) { resolve({ status: res.statusCode, body: body || '' }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function waitForEngine(maxWaitMs = 30000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      if (Date.now() - started > maxWaitMs) return reject(new Error('engine start timeout'));
      try {
        const r = await httpGetJson(`${ENGINE_BASE}/api/config`);
        if (r.status === 200) return resolve(true);
      } catch (_) { /* not ready */ }
      setTimeout(tick, 500);
    };
    tick();
  });
}

// ---------- token 写回 ----------
function decodeJwtPayload(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, 'base64').toString('utf-8'));
  } catch (_) { return null; }
}

function findWebTokens(cookies, localStorage) {
  const jwtRe = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
  const found = [];
  const consider = (value, source) => {
    if (typeof value === 'string' && jwtRe.test(value) && value.length > 60) {
      found.push({ token: value, source, payload: decodeJwtPayload(value) || {} });
    }
  };
  (cookies || []).forEach((c) => consider(c.value, `cookie:${c.name}`));
  Object.entries(localStorage || {}).forEach(([k, v]) => consider(String(v), `ls:${k}`));
  const uidKey = (p) => {
    for (const k of ['uid', 'userId', 'user_id', 'accountId', 'sub']) {
      if (p && typeof p[k] === 'string' && p[k].length >= 8) return p[k];
    }
    return null;
  };
  found.sort((a, b) => (uidKey(b.payload) ? 1 : 0) - (uidKey(a.payload) ? 1 : 0));
  return found;
}

// ---------- 网页扫码登录的处理（2026-12-01 重设计） ----------
// 实测结论：网页扫码得到的是 web session（cookie + 加密 localStorage），不含引擎可用的
// 官方客户端离线凭据（$wbEncrypted 信封 / offline_access token）。旧逻辑把 JWT 写进注册表
// 会造成两种事故：① 覆盖掉已绑定账号可用的客户端凭据；② 产生永远 401 的假账号。
// 现在只识别登录 uid 并记录，凭据统一由"凭据自愈"任务从官方客户端同步。
function webLoginUid(grab) {
  const ls = grab.localStorage || {};
  try {
    const j = JSON.parse(ls.lamp_last_login || '');
    const u = String(j.uniqueUserId || '');
    if (u.startsWith('personal_')) return u.slice('personal_'.length);
  } catch (_) {}
  for (const t of findWebTokens(grab.cookies, grab.localStorage)) {
    const uid = t.payload.uid || t.payload.userId || t.payload.user_id || t.payload.accountId;
    if (uid) return String(uid);
  }
  return '';
}

function writeCredentialBack(grab) {
  const uid = webLoginUid(grab);
  if (!uid) {
    logLine('write-back: 未识别到登录 uid（可能未真正登录）');
    return false;
  }
  let registered = false;
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
    registered = (reg.accounts || []).some((a) => a.uid === uid);
  } catch (_) {}
  logLine(`write-back: 网页登录 uid=${uid.slice(0, 12)}，工作台${registered ? '已绑定该账号' : '未绑定该账号'}；凭据以官方客户端为准，自愈任务将自动同步`);
  return registered;
}

// ---------- 官方 auth/state 登录协议（2026-12-02 打通，扫码登录的正式实现） ----------
// 官方桌面客户端的浏览器登录流程（逆向 asar 确认）：
//   ① POST /v2/plugin/auth/state?platform=workbuddy（免认证头）→ {state, authUrl}
//   ② 浏览器打开 authUrl，用户扫码/登录完成后服务端把该登录绑定到 state
//      （网页会提示"本次登录请求来自 WorkBuddy 客户端…登录成功，请返回 WorkBuddy 继续使用"）
//   ③ 轮询 GET /v2/plugin/auth/token?state=<state> → 返回完整明文凭据
//     （accessToken/refreshToken/sessionState/scope/domain，与官方客户端 workbuddy-desktop.info 同构）
// 引擎支持明文 token（signin.py _valid_token），直接写成 .info 凭据即可被引擎使用。
// 检测某个持久化分区里是否已有有效登录态（Cookie 未过期）。
// 依据成熟多账号桌面端方案（Electron persist partition）：每个账号独立持久会话，
// 已登录就复用，不重复走登录页；只有未登录才需要重新扫码。
async function isPartitionLoggedIn(partition) {
  try {
    const ses = session.fromPartition(partition);
    // 不依赖 Cookie 过滤器的域名匹配规则，取全部后自行按域与名称筛选
    const cookies = await ses.cookies.get({});
    const now = Date.now() / 1000;
    const sess = cookies.find((c) => (c.name === 'session' || c.name === 'session_2') && c.value &&
      /(^|\.)workbuddy\.cn$/i.test(c.domain || ''));
    if (!sess) return false;
    if (sess.expirationDate && sess.expirationDate <= now) return false;
    return true;
  } catch (_) { return false; }
}

const WB_API_BASE = 'https://www.workbuddy.cn';
const WB_NOAUTH_HEADERS = {
  'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0',
  'X-No-Authorization': 'true', 'X-No-User-Id': 'true', 'X-No-Enterprise-Id': 'true',
  'X-No-Department-Info': 'true', 'X-No-Tenant-Id': 'true'
};

function notifyShell(channel, payload) {
  try { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload); } catch (_) {}
}

async function createStateLogin() {
  const r = await fetch(WB_API_BASE + '/v2/plugin/auth/state?platform=workbuddy', {
    method: 'POST', headers: WB_NOAUTH_HEADERS, body: '{}'
  });
  const body = await r.text();
  if (r.status !== 200) throw new Error('auth/state HTTP ' + r.status + ': ' + body.slice(0, 120));
  const j = JSON.parse(body);
  const d = j.data || {};
  if (!d.state || !d.authUrl) throw new Error('auth/state 响应缺少 state/authUrl');
  return { state: d.state, authUrl: d.authUrl };
}

function decodeJwtSub(token) {
  try {
    const p = token.split('.');
    if (p.length !== 3) return '';
    const b64 = p[1].replace(/-/g, '+').replace(/_/g, '/');
    const payload = JSON.parse(Buffer.from(b64 + '='.repeat((4 - (b64.length % 4)) % 4), 'base64').toString('utf-8'));
    return String(payload.sub || payload.uid || payload.userId || '');
  } catch (_) { return ''; }
}

function writeStateCredential(sess, sourceTag, sourcePartition) {
  const uid = decodeJwtSub(sess.accessToken);
  if (!uid) {
    logLine(`state-login: token 无法解析 uid，跳过写入`);
    return { ok: false, msg: '凭据缺少账号标识' };
  }
  const now = Date.now();
  const credName = `acct-${crypto.createHash('sha256').update(uid).digest('hex').slice(0, 20)}-${crypto.randomUUID().replace(/-/g, '')}.info`;
  const credential = {
    account: { uid, enterpriseId: '', uniqueUserId: 'personal_' + uid, type: 'personal' },
    auth: {
      accessToken: String(sess.accessToken),
      refreshToken: String(sess.refreshToken || ''),
      expiresIn: Number(sess.expiresIn) || 2419200,
      refreshExpiresIn: Number(sess.refreshExpiresIn) || 2591999,
      tokenType: String(sess.tokenType || 'Bearer'),
      sessionState: String(sess.sessionState || ''),
      scope: String(sess.scope || ''),
      domain: String(sess.domain || 'www.workbuddy.cn'),
      lastRefreshTime: now,
      expiresAt: now + (Number(sess.expiresIn) || 2419200) * 1000,
      refreshExpiresAt: now + (Number(sess.refreshExpiresIn) || 2591999) * 1000
    }
  };
  fs.writeFileSync(path.join(ACCOUNTS_DIR, credName), JSON.stringify(credential, null, 2), 'utf-8');

  const regPath = path.join(ACCOUNTS_DIR, 'accounts.json');
  let registry;
  try { registry = JSON.parse(fs.readFileSync(regPath, 'utf-8')); } catch (_) { registry = { accounts: [] }; }
  if (!Array.isArray(registry.accounts)) registry.accounts = [];
  const other = registry.accounts.find((a) => a.uid === uid);
  let name;
  const pmAll = /^persist:wb-acc-([a-zA-Z0-9]{1,24})$/.exec(sourcePartition || '');
  if (other) {
    other.credential = credName;
    other.bound_at = new Date().toISOString();
    name = other.name;
    // 老账号重新扫码（新随机分区）：更新注册表 + 永久映射
    if (pmAll && pmAll[1] !== 'default') {
      other.partition_key = pmAll[1];
      recordPartition(pmAll[1], uid);
    }
  } else {
    name = `扫码登录-${uid.slice(0, 8)}`;
    const acc = {
      name, uid, endpoint: 'https://copilot.tencent.com',
      credential: credName, bound_at: new Date().toISOString(),
      last_run_at: '', last_result: '', last_code: 0
    };
    // 登录从一开始就跑在该账号的独立持久分区里：把分区 key 记入注册表，
    // 这样扫码成功后切到账号标签时 Cookie / 登录态原样保留，不会要求重复扫码。
    // 同时写入独立映射文件（引擎回写注册表会丢 partition_key，映射文件不会丢）。
    if (pmAll && pmAll[1] !== 'default') {
      acc.partition_key = pmAll[1];
      recordPartition(pmAll[1], uid);
    }
    registry.accounts.push(acc);
  }
  const tmp = regPath + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2), 'utf-8');
  fs.renameSync(tmp, regPath);
  logLine(`state-login(${sourceTag}): uid=${uid.slice(0, 8)} 凭据已写入 ${name} -> ${credName.slice(0, 30)}`);
  triggerEngineRefresh(sourceTag);
  return { ok: true, uid, name };
}

const statePollers = new Map(); // partition -> { stop, timer? }
const sendMsgBusy = new Set();  // 正在发送消息的 uid，防止同分区并发窗口互相挤掉会话
function pollAbortFor(partition) {
  // 分区有活跃轮询器说明正在登录流程中，不应再走"直接打开应用页"分支
  return statePollers.has(partition);
}

// 账号选择页自动点击：分区名内嵌了目标 uid 前缀（persist:wb-acc-<uid去横线前24位>），
// 选择器（oneid-switch-account，Shadow DOM）列出可登录账号（头像 URL 含完整 uid），
// 匹配到目标账号就自动点击完成绑定；匹配不到则保留页面让用户手动选/扫码。
const AUTO_CLICK_SCRIPT = (uidPrefix) => `
  (function () {
    var target = ${JSON.stringify(uidPrefix)};
    var el = document.querySelector('oneid-switch-account');
    if (!el || !el.shadowRoot) return 'nochooser';
    function findIn(root, sel, depth) {
      if (!root || depth > 8) return null;
      try { if (root.matches && root.matches(sel)) return root; } catch (_) {}
      if (root.shadowRoot) { var r = findIn(root.shadowRoot, sel, depth + 1); if (r) return r; }
      var kids = root.children || [];
      for (var i = 0; i < kids.length; i++) { var r2 = findIn(kids[i], sel, depth + 1); if (r2) return r2; }
      return null;
    }
    var items = el.shadowRoot.querySelectorAll('oneid-list-selector-item');
    if (!items.length) return 'loading';
    for (var i = 0; i < items.length; i++) {
      var img = findIn(items[i], 'img', 0);
      var src = img ? (img.getAttribute('src') || img.src || '') : '';
      var m = src.match(/attachments\\/([0-9a-f-]{36})\\//);
      var uidN = m ? m[1].replace(/-/g, '') : '';
      if (uidN && uidN.indexOf(target) === 0) {
        var inner = findIn(items[i], '.oneid-list-selector-item', 0);
        if (inner) { inner.click(); return 'clicked:' + uidN.slice(0, 8); }
      }
    }
    return 'nomatch:' + items.length;
  })()`;

function stopStateLogin(partition) {
  const p = statePollers.get(partition);
  if (p) {
    p.stop();
    if (p.timer) clearInterval(p.timer);
    if (p.helper && !p.helper.isDestroyed()) { try { p.helper.destroy(); } catch (_) {} }
    statePollers.delete(partition);
  }
}

async function startStateLogin(view, partition) {
  stopStateLogin(partition);
  const tag = partition.replace('persist:wb-acc-', '').replace('persist:', '').slice(0, 16);
  let pollAbort = false;
  const stop = () => { pollAbort = true; };
  const poller = { stop };
  statePollers.set(partition, poller);
  try {
    const { state, authUrl } = await createStateLogin();
    logLine(`state-login(${tag}): state=${state} authUrl=${authUrl.slice(0, 100)}`);
    if (pollAbort) return;
    view.webContents.loadURL(authUrl);
    // 应用内 WebContentsView 在部分显卡环境下合成渲染异常，页面内的账号选择器列表可能一直
    // 停在 loading。已实测隐藏 BrowserWindow 加载同一页面完全正常 → 用它作为"自动点击器"，
    // 与应用内可见页面双通道并行：任何一边点击成功（或用户手动扫码），服务端都会绑定 state，
    // 主进程轮询即可拿到凭据。
    let helper = null;
    try {
      helper = new BrowserWindow({
        show: false, width: 1000, height: 700,
        webPreferences: { partition, contextIsolation: true, nodeIntegration: false }
      });
      helper.loadURL(authUrl);
    } catch (e) {
      helper = null;
      logLine(`state-login(${tag}): 辅助点击窗口创建失败（不影响手动扫码） ${String(e).slice(0, 80)}`);
    }
    poller.helper = helper;
    const closeHelper = () => {
      if (helper && !helper.isDestroyed()) { try { helper.destroy(); } catch (_) {} }
      if (poller.helper === helper) poller.helper = null;
    };
    const uidPrefix = partition.replace('persist:wb-acc-', '');
    const started = Date.now();
    let lastClickDiag = '';
    let loadingTicks = 0;
    let reloads = 0;
    const timer = setInterval(async () => {
      if (pollAbort) { clearInterval(timer); closeHelper(); statePollers.delete(partition); return; }
      // 自动点击账号选择页中与目标账号匹配的条目（辅助窗口优先，应用内视图兜底）
      // 注意：登录视图关闭后 view.webContents 会变成 undefined，必须先判空再调 isDestroyed，
      // 否则每 2.5 秒抛一次 TypeError 刷屏（旧版本 login-mx5iffar 分区就是这么坏的）。
      let clickResult = null;
      let usedTarget = '';
      try {
        if (helper && !helper.isDestroyed()) {
          usedTarget = 'helper';
          clickResult = await helper.webContents.executeJavaScript(AUTO_CLICK_SCRIPT(uidPrefix), true)
            .catch((e) => 'exec-err:' + String(e).slice(0, 80));
        }
        if (!clickResult || clickResult === 'nochooser' || clickResult === 'loading' || String(clickResult).startsWith('exec-err')) {
          if (viewAlive(view)) {
            const viewResult = await view.webContents.executeJavaScript(AUTO_CLICK_SCRIPT(uidPrefix), true)
              .catch((e) => 'exec-err:' + String(e).slice(0, 80));
            if (clickResult === null || String(viewResult).startsWith('clicked:')) { clickResult = viewResult; usedTarget = 'view'; }
          }
        }
        if (typeof clickResult === 'string' && clickResult.startsWith('clicked:')) {
          logLine(`state-login(${tag}): 已自动选择账号 ${clickResult.slice(8)}（via ${usedTarget}）`);
          loadingTicks = 0;
        } else if (clickResult !== null && String(clickResult) !== lastClickDiag) {
          lastClickDiag = String(clickResult);
          logLine(`state-login(${tag}): 自动点击诊断 -> ${lastClickDiag.slice(0, 140)}`);
        }
        // 账号列表长时间卡在 loading（组件接口偶发不触发）→ 重载页面重试
        if (clickResult === 'loading') {
          loadingTicks++;
          if (loadingTicks >= 8 && reloads < 3) {
            reloads++;
            loadingTicks = 0;
            logLine(`state-login(${tag}): 账号列表加载卡住，重载页面（第 ${reloads} 次）`);
            try { if (helper && !helper.isDestroyed()) helper.loadURL(authUrl); } catch (_) {}
            try { if (viewAlive(view)) view.webContents.loadURL(authUrl); } catch (_) {}
          }
        } else {
          loadingTicks = 0;
        }
      } catch (e) {
        logLine(`state-login(${tag}): 自动点击异常 ${String(e).slice(0, 120)}`);
      }
      if (Date.now() - started > 6 * 60 * 1000) {
        clearInterval(timer); closeHelper(); statePollers.delete(partition);
        logLine(`state-login(${tag}): 轮询超时`);
        notifyShell('grab-done', { ok: false, msg: '登录超时，请重新打开扫码页再试' });
        return;
      }
      try {
        const r = await fetch(WB_API_BASE + '/v2/plugin/auth/token?state=' + encodeURIComponent(state), { headers: WB_NOAUTH_HEADERS });
        if (r.status !== 200) return;
        const j = JSON.parse(await r.text());
        const data = j.data;
        if (data && typeof data.accessToken === 'string' && data.accessToken) {
          clearInterval(timer); closeHelper(); statePollers.delete(partition);
          const out = writeStateCredential(data, tag, partition);
          notifyShell('grab-done', out.ok
            ? { ok: true, msg: `扫码登录成功：${out.name} 凭据已写入，正在刷新账号状态…` }
            : { ok: false, msg: out.msg });
        }
      } catch (_) { /* 网络抖动，下轮再试 */ }
    }, 2500);
    poller.timer = timer;
  } catch (e) {
    logLine(`state-login(${tag}): 创建登录态失败 ${String(e).slice(0, 140)}`);
    notifyShell('grab-done', { ok: false, msg: '创建登录请求失败：' + String(e).slice(0, 80) });
    if (viewAlive(view)) view.webContents.loadURL(LOGIN_URL);
  }
}

// ---------- 无窗自动补登录：官方消耗明细的会话自愈 ----------
// 账号分区网页会话过期（用量接口跳登录页）时，用 state 协议静默重登：
// 隐藏窗口加载授权页 + 自动点选本账号 + 轮询拿 token → 写入明文凭据，
// 此后官方明细接口永久可用，无需用户手动扫码。每分区 10 分钟节流。
const wbReloginAt = new Map();
function wbEnsureRelogin(key, tag) {
  const partition = 'persist:wb-acc-' + key;
  if (statePollers.has(partition)) return;
  const last = wbReloginAt.get(key) || 0;
  if (Date.now() - last < 10 * 60 * 1000) return;
  wbReloginAt.set(key, Date.now());
  try {
    const win = new BrowserWindow({
      show: false, width: 1000, height: 700,
      webPreferences: { partition, contextIsolation: true, nodeIntegration: false }
    });
    logLine(`usage-relogin(${tag}): 网页会话失效，启动无窗 state 登录自愈`);
    Promise.resolve(startStateLogin(win, partition)).catch((e) =>
      logLine(`usage-relogin(${tag}): ${String(e.message || e).slice(0, 100)}`));
    // startStateLogin 成功/超时都不会销毁这个隐藏窗，这里兜底清理
    setTimeout(() => { try { if (!win.isDestroyed()) win.destroy(); } catch (_) {} }, 7 * 60 * 1000);
  } catch (e) {
    logLine(`usage-relogin(${tag}): 创建窗口失败 ${String(e.message || e).slice(0, 100)}`);
  }
}

// ---------- 凭据自愈：官方客户端凭据 → 引擎已绑定账号 ----------
// 官方客户端刷新/重新登录会写 %LOCALAPPDATA%/CodeBuddyExtension/Data/Public/auth/workbuddy-desktop.info。
// 引擎 autobind 只绑"新出现的 uid"，不会刷新已绑定账号的旧凭据——旧令牌一旦被服务端吊销
// （例如在客户端登出过），对应账号就永远 401。本任务检测到客户端凭据比已绑定快照更新时，
// 自动重绑并触发引擎重查状态。
function clientAuthCandidates() {
  const home = app.getPath('home');
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  return [
    path.join(local, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
    path.join(roaming, 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
    path.join(home, '.workbuddy', 'auth', 'workbuddy-desktop.info'),
    path.join(home, '.config', 'workbuddy', 'auth', 'workbuddy-desktop.info')
  ];
}

function readClientSession() {
  for (const p of clientAuthCandidates()) {
    try {
      if (!fs.existsSync(p)) continue;
      const raw = fs.readFileSync(p);
      const j = JSON.parse(raw.toString('utf-8'));
      const uid = j.account && j.account.uid;
      if (uid) return { file: p, raw, uid: String(uid), lastRefreshTime: Number((j.auth || {}).lastRefreshTime) || 0 };
    } catch (_) {}
  }
  return null;
}

// 从官方客户端凭据文件提取头像 URL（明文字段），用于桌面版登录账号的头像识别
function readClientAvatar() {
  for (const p of clientAuthCandidates()) {
    try {
      if (!fs.existsSync(p)) continue;
      const j = JSON.parse(fs.readFileSync(p, 'utf-8'));
      const uid = j.account && j.account.uid;
      const av = j.avatarUrl || (j.account && j.account.avatarUrl) || '';
      if (uid && av) return { uid: String(uid), avatar: String(av) };
    } catch (_) {}
  }
  return null;
}

// ---------- 官方凭据昵称解密 ----------
// workbuddy-desktop.info 里 account.nickname 是 $wbEncrypted 信封（AES-256-GCM），
// 密钥在官方运行时的 electron_browser_workbuddy_storage 原生绑定里（signin.py 同款机制）。
// 借官方客户端 exe 以 ELECTRON_RUN_AS_NODE=1 执行解密助手，把 uid→昵称 映射解出来。
let runtimeExeCache = null;
function findRuntimeExe() {
  if (runtimeExeCache && fs.existsSync(runtimeExeCache)) return runtimeExeCache;
  let exe = process.env.WORKBUDDY_EXE;
  if (!exe || !fs.existsSync(exe)) {
    const detectIn = (base) => {
      const cands = [];
      for (const d of ['versions', '']) {
        const dir = d ? path.join(base, d) : base;
        if (!fs.existsSync(dir)) continue;
        for (const name of fs.readdirSync(dir)) {
          const p = path.join(dir, name, 'WorkBuddy-app.exe');
          if (fs.existsSync(p)) cands.push({ name, p });
        }
      }
      cands.sort((a, b) => String(b.name).localeCompare(String(a.name), undefined, { numeric: true }));
      return cands[0] && cands[0].p;
    };
    const local = process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local');
    exe = detectIn(path.join(local, 'Programs', 'WorkBuddy')) || '';
  }
  runtimeExeCache = exe || null;
  return runtimeExeCache;
}

const NICK_HELPER_JS = `
const fs=require('fs'),crypto=require('crypto');
try{
  const raw=JSON.parse(fs.readFileSync(process.env.WB_INFO_PATH,'utf8'));
  const storage=process._linkedBinding('electron_browser_workbuddy_storage');
  const payload=JSON.parse(storage.loggerGet());
  if(!payload||payload.version!==1||!payload.atRestSecretKey) throw new Error('RUNTIME_UNAVAILABLE');
  const key=crypto.createHash('sha256').update(payload.atRestSecretKey,'utf8').digest();
  function dec(env){
    const nonce=Buffer.from(env.nonce,'base64'),tag=Buffer.from(env.authTag,'base64'),ct=Buffer.from(env.ciphertext,'base64');
    const lp=s=>{const b=Buffer.from(s,'utf8');const l=Buffer.alloc(4);l.writeUInt32BE(b.length);return Buffer.concat([l,b]);};
    const aad=Buffer.concat([Buffer.from('WB-AAD'+String.fromCharCode(0),'ascii'),Buffer.from([1]),lp('WBEV1'),lp('sym-v1'),Buffer.from([0,0,0,1]),lp(env.keyId),Buffer.from([2,0,0])]);
    const c=crypto.createDecipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
    c.setAAD(aad);c.setAuthTag(tag);
    return Buffer.concat([c.update(ct),c.final()]).toString('utf8');
  }
  function decEnv(e){ if(!e||!e.envelope) return ''; try{ return dec(JSON.parse(Buffer.from(e.envelope,'base64').toString('utf8'))); }catch(err){ return ''; } }
  const out={};
  const accs=(raw.accounts&&Array.isArray(raw.accounts)?raw.accounts:(raw.accounts?Object.values(raw.accounts):[])).slice();
  // 顶层 auth 属于当前登录账号（raw.account.uid）
  if(raw.account) accs.push(Object.assign({},raw.account,{auth:raw.auth}));
  accs.forEach(a=>{
    if(!a||!a.uid) return;
    const o={uid:String(a.uid)};
    const nk=decEnv(a.nickname); if(nk) o.nickname=nk;
    const au=a.auth||{};
    const at=decEnv(au.accessToken); if(at) o.accessToken=at;
    const rt=decEnv(au.refreshToken); if(rt) o.refreshToken=rt;
    if(au.expiresAt) o.expiresAt=au.expiresAt;
    if(au.refreshExpiresAt) o.refreshExpiresAt=au.refreshExpiresAt;
    if(au.expiresIn) o.expiresIn=au.expiresIn;
    if(au.refreshExpiresIn) o.refreshExpiresIn=au.refreshExpiresIn;
    if(au.tokenType) o.tokenType=au.tokenType;
    if(au.sessionState) o.sessionState=au.sessionState;
    if(au.domain) o.domain=au.domain;
    if(a.avatarUrl) o.avatarUrl=a.avatarUrl;
    if(o.accessToken||o.nickname) out[String(a.uid)]=o;
  });
  process.stdout.write(JSON.stringify({ok:true,nicknames:out,creds:out}));
}catch(e){process.stdout.write(JSON.stringify({ok:false,reason:String(e).slice(0,80)}));}
`;

// 官方客户端加密凭据 → 明文凭据：引擎与加油站/旅行接口都需要明文 accessToken。
// 加密信封用官方运行时（ELECTRON_RUN_AS_NODE + atRestSecretKey）解密，拿到明文后
// 写成与扫码登录同格式的 .info，账号从此不再需要重扫也能自动签到。
let credCache = { mtime: 0, map: null };
function decryptClientCreds() {
  return new Promise((resolve) => {
    let infoPath = null, mtime = 0;
    for (const p of clientAuthCandidates()) {
      try {
        if (!fs.existsSync(p)) continue;
        const m = fs.statSync(p).mtimeMs;
        if (m >= mtime) { mtime = m; infoPath = p; }
      } catch (_) {}
    }
    if (!infoPath) return resolve({});
    if (credCache.map && credCache.mtime === mtime) return resolve(credCache.map);
    const exe = findRuntimeExe();
    if (!exe) return resolve({});
    const child = spawn(exe, ['-e', NICK_HELPER_JS], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', WB_INFO_PATH: infoPath }),
      windowsHide: true
    });
    let out = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve(credCache.map || {}); }, 12000);
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        if (j && j.ok && j.creds && Object.keys(j.creds).length) {
          credCache = { mtime, map: j.creds };
          nickCache = { mtime, map: j.nicknames || {} };
          resolve(j.creds);
        } else resolve(credCache.map || {});
      } catch (_) { resolve(credCache.map || {}); }
    });
    child.on('error', () => { clearTimeout(timer); resolve(credCache.map || {}); });
  });
}

// 把解密出的明文凭据写成 .info 并登记到注册表（引擎随后即可用它签到）
async function ensurePlainCredentials() {
  let changed = false;
  try {
    const creds = await decryptClientCreds();
    if (!creds || !Object.keys(creds).length) return changed;
    const regPath = path.join(ACCOUNTS_DIR, 'accounts.json');
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
    for (const acc of (reg.accounts || [])) {
      const c = creds[String(acc.uid)];
      if (!c || !c.accessToken) continue;
      // 已经能用明文 token 就跳过
      const cur = wbCredToken(acc.uid);
      if (cur) continue;
      const now = Date.now();
      const credName = `acct-${crypto.createHash('sha256').update(String(acc.uid)).digest('hex').slice(0, 20)}-client.info`;
      const credential = {
        account: { uid: acc.uid, enterpriseId: '', uniqueUserId: 'personal_' + acc.uid, type: 'personal' },
        auth: {
          accessToken: String(c.accessToken),
          refreshToken: String(c.refreshToken || ''),
          expiresIn: Number(c.expiresIn) || 2419200,
          refreshExpiresIn: Number(c.refreshExpiresIn) || 2591999,
          tokenType: String(c.tokenType || 'Bearer'),
          sessionState: String(c.sessionState || ''),
          domain: String(c.domain || 'www.workbuddy.cn'),
          lastRefreshTime: now,
          expiresAt: Number(c.expiresAt) || (now + 2419200 * 1000),
          refreshExpiresAt: Number(c.refreshExpiresAt) || (now + 2591999 * 1000)
        }
      };
      try { fs.writeFileSync(path.join(ACCOUNTS_DIR, credName), JSON.stringify(credential, null, 2), 'utf-8'); } catch (_) { continue; }
      acc.credential = credName;
      changed = true;
      logLine(`client-cred: uid=${String(acc.uid).slice(0, 8)} 已解密并写入明文凭据 ${credName}`);
    }
    if (changed) fs.writeFileSync(regPath, JSON.stringify(reg, null, 2), 'utf-8');
  } catch (e) {
    logLine('ensurePlainCredentials error: ' + String(e.message || e).slice(0, 100));
  }
  return changed;
}

let nickCache = { mtime: 0, map: null };
function decryptClientNicknames() {
  return new Promise((resolve) => {
    let infoPath = null, mtime = 0;
    for (const p of clientAuthCandidates()) {
      try {
        if (!fs.existsSync(p)) continue;
        const m = fs.statSync(p).mtimeMs;
        if (m >= mtime) { mtime = m; infoPath = p; }
      } catch (_) {}
    }
    if (!infoPath) return resolve({});
    if (nickCache.map && nickCache.mtime === mtime) return resolve(nickCache.map);
    const exe = findRuntimeExe();
    if (!exe) return resolve({});
    const child = spawn(exe, ['-e', NICK_HELPER_JS], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1', WB_INFO_PATH: infoPath }),
      windowsHide: true
    });
    let out = '';
    const timer = setTimeout(() => { try { child.kill(); } catch (_) {} resolve(nickCache.map || {}); }, 12000);
    child.stdout.on('data', (c) => { out += c; });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const j = JSON.parse(out);
        if (j && j.ok && j.nicknames && Object.keys(j.nicknames).length) {
          nickCache = { mtime, map: j.nicknames };
          resolve(j.nicknames);
        } else resolve(nickCache.map || {});
      } catch (_) { resolve(nickCache.map || {}); }
    });
    child.on('error', () => { clearTimeout(timer); resolve(nickCache.map || {}); });
  });
}

function triggerEngineRefresh(tag) {
  // /api/stats 只读缓存；真正执行签到并刷新注册表 last_result 的是 POST /api/auto。
  // 扫码写入新凭据后必须走 auto，否则注册表 last_result 永远停在旧的 AUTH_REJECTED，
  // UI 账号管理页读这个值就一直显示"认证失效/刷新失败"。
  const r = http.request(`${ENGINE_BASE}/api/auto`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
    res.resume();
    logLine(`self-heal(${tag}): 已触发引擎真实签到（auto），HTTP ${res.statusCode}`);
  });
  r.on('error', (e) => logLine(`self-heal(${tag}): 触发引擎签到失败 ${String(e).slice(0, 80)}`));
  r.end('{}');
}

function selfHealCredentials(reason) {
  try {
    const cli = readClientSession();
    if (!cli) return false;
    const regPath = path.join(ACCOUNTS_DIR, 'accounts.json');
    let registry;
    try { registry = JSON.parse(fs.readFileSync(regPath, 'utf-8')); } catch (_) { return false; }
    const entry = (registry.accounts || []).find((a) => a.uid === cli.uid);
    if (!entry) {
      logLine(`self-heal(${reason}): 客户端当前 uid=${cli.uid.slice(0, 8)} 未在工作台绑定（引擎 autobind 会自动绑新账号），跳过`);
      return false;
    }
    const credPath = path.join(ACCOUNTS_DIR, entry.credential);
    let oldLrt = 0;
    try {
      oldLrt = Number((JSON.parse(fs.readFileSync(credPath, 'utf-8')).auth || {}).lastRefreshTime) || 0;
    } catch (_) {}
    if (cli.lastRefreshTime <= oldLrt) return false;
    // 客户端凭据比快照新 → 重绑（原样复制字节，保留官方加密格式）
    const credName = `acct-${crypto.createHash('sha256').update(entry.name).digest('hex').slice(0, 20)}-${crypto.randomUUID().replace(/-/g, '')}.info`;
    fs.writeFileSync(path.join(ACCOUNTS_DIR, credName), cli.raw);
    entry.credential = credName;
    entry.bound_at = new Date().toISOString();
    const tmp = regPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(registry, null, 2), 'utf-8');
    fs.renameSync(tmp, regPath);
    logLine(`self-heal(${reason}): uid=${cli.uid.slice(0, 8)} 检测到官方客户端凭据更新（lastRefresh ${oldLrt} → ${cli.lastRefreshTime}），已重绑为 ${credName.slice(0, 30)}`);
    triggerEngineRefresh(reason);
    return true;
  } catch (e) {
    logLine(`self-heal(${reason}): error ${String(e).slice(0, 120)}`);
    return false;
  }
}

let selfHealTimer = null;
function startSelfHealLoop() {
  selfHealCredentials('startup');
  selfHealTimer = setInterval(() => selfHealCredentials('periodic'), 5 * 60 * 1000);
  app.on('quit', () => { if (selfHealTimer) clearInterval(selfHealTimer); });
}

// 今日消耗基线滚动记录：每 30 分钟记一次各账号"已用总量"，
// 保证上一天最后一条记录尽量晚 → 明日"今日消耗"基线精度最高
let pointsSnapTimer = null;
function startPointsSnapLoop() {
  recordPointsSnap().catch(() => {});
  pointsSnapTimer = setInterval(() => recordPointsSnap().catch(() => {}), 30 * 60 * 1000);
  app.on('quit', () => { if (pointsSnapTimer) clearInterval(pointsSnapTimer); });
}

// ===== 官方消耗明细接口（网页版套餐与积分页同款） =====
// 接口：POST /billing/meter/get-user-request-usage（逐条明细，参数 {startTime,endTime,pageNum,pageSize}）
// 鉴权：Authorization Bearer —— 扫码登录写入的凭据是明文 accessToken，直接可用；
//       加密凭据（官方客户端自愈同步）回退到账号分区的网页会话（隐藏窗口页内 fetch）。
// 返回结构：{code:0, data:{total, data:[{requestId, credit, model, client, requestTime, inputTrunc, ...}]}}
const wbTokenCache = {}; // uid -> 网页会话 Bearer token（页内 fetch 成功后缓存）
// 日常闲聊话题池（随机挑一句，只发一条）
const DAILY_CHAT_TOPICS = [
  '今天潍坊的天气怎么样？出门要带伞吗？',
  '今天青州多少度？要穿外套吗？',
  '今天济南的天气如何，适合出门吗？',
  '今天北京天气怎么样？',
  '今天上海有雨吗？',
  '我今天的运势怎么样？今天做什么比较顺？',
  '今天适合穿什么颜色的衣服？',
  '中午吃什么好？推荐一个清淡的家常菜做法。',
  '帮我安排今天的三个小任务，每个不超过十分钟。',
  '今天的幸运数字是多少？给我一个。'
];

// 给指定账号发一条消息（网页版 /app 对话页）。
// 注意：网页版发出的对话**不计入成长计划活跃打卡**（官方只认客户端 agent 活动），
// 这里只提供"给账号发消息"的能力；活跃打卡需在官方客户端里使用。
// 给 Promise 加超时（避免 executeJavaScript 等页面时无限挂起）
function withTimeout(p, ms, fallback) {
  return Promise.race([
    p,
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
  ]);
}

async function sendMessageToAccount(uid, message) {
  const list = (Array.isArray(message) ? message : [message]).map((m) => String(m || '').trim()).filter((m) => m);
  if (!list.length) return { ok: false, msg: '消息内容为空' };
  const key = partitionKeyForUid(uid);
  const part = 'persist:wb-acc-' + key;
  // 用该账号自己的分区开独立窗口（与扫码登录区同一分区 = 同一个账号浏览器）。
  // 不用界面上的 loginView：它正被主界面 attach/导航占用，executeJavaScript 会排队卡死。
  const useLoginView = false;
  const win = useLoginView ? null : new BrowserWindow({
    show: false, width: 1500, height: 940,
    webPreferences: {
      partition: part, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false   // 后台继续生成回复，否则提前关闭会掐断回复
    }
  });
  const wc = useLoginView ? loginView.webContents : win.webContents;
  const BUSY_JS = `(function(){
    var b = document.querySelector('[aria-label*="停止"]');
    if (b) return true;
    var bs = document.querySelectorAll('button');
    for (var i = 0; i < bs.length; i++) {
      var al = (bs[i].getAttribute('aria-label') || '') + ' ' + (bs[i].getAttribute('title') || '');
      if (al.indexOf('停止') >= 0 || al.toLowerCase().indexOf('stop') >= 0) return true;
    }
    return false;
  })()`;
  const log = (m) => logLine('send-msg: ' + m);
  const t0 = Date.now();
  // 「在线使用 WorkBuddy」入口可能在当前页跳转，也可能 target=_blank 开新窗口
  // did-create-window 的第二个参数在不同 Electron 版本可能是 BrowserWindow / WebContents / 代理对象，
  // 统一只保存引用，后续用 executeJavaScript 能否成功来判断，不调用 isDestroyed
  let spawnedWc = null;
  const onNewWindow = (_e, nw) => {
    try { spawnedWc = (nw && nw.webContents) ? nw.webContents : nw; } catch (_) {}
  };
  wc.on('did-create-window', onNewWindow);
  try {
    const cur0 = String(wc.getURL() || '');
    if (/\/login(\/|\?)/.test(cur0)) {
      wc.removeListener('did-create-window', onNewWindow);
      return { ok: false, msg: '该账号网页登录态已失效，请在「扫码登录」里重新扫码' };
    }
    // 用该账号自己的分区，走用户验证过的路径：首页 → 点 logo → 点「在线使用 WorkBuddy」→ 对话页
    // 全程隐藏窗口，不依赖当前页状态，任何电脑装上都能自动复现
    log('加载账号首页');
    try { await wc.loadURL('https://www.workbuddy.cn/'); } catch (_) {}
    await new Promise((r) => setTimeout(r, 3500));

    // ① 点左上角 WorkBuddy logo：若在成长计划等内页，logo 回首页；首页本身也有 logo（点了不动）
    try {
      await withTimeout(wc.executeJavaScript(`(function(){
        var el = document.querySelector('.nav-logo-img') || document.querySelector('.conversation-list-logo');
        if (el) { el.click(); return 1; }
        return 0;
      })()`, true), 5000, 0);
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 1200));

    // ② 点「在线使用 WorkBuddy」：精确选择器 a.wb2-hero__online[href="/app"]，文本兜底
    // 用 CDP 可信鼠标点击（React 页面普通 el.click() 不生效）
    let opened = false;
    for (let i = 0; i < 8; i++) {
      const raw = await withTimeout(wc.executeJavaScript(`(function(){
        var el = document.querySelector('a.wb2-hero__online');
        if (!el) {
          var as = document.querySelectorAll('a');
          for (var j = 0; j < as.length; j++) {
            if ((as[j].textContent || '').replace(/\\s+/g, '').indexOf('在线使用') >= 0) { el = as[j]; break; }
          }
        }
        if (!el) return '{}';
        try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
        var r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      })()`, true), 5000, '{}');
      let pos = {};
      try { pos = JSON.parse(raw || '{}'); } catch (_) {}
      if (pos.x && pos.y) {
        try {
          if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
          await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
          await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
          opened = true;
          log('已点击「在线使用 WorkBuddy」');
          break;
        } catch (e) {
          // CDP 点击失败则退回普通 click
          await withTimeout(wc.executeJavaScript(`(function(){
            var el = document.querySelector('a.wb2-hero__online');
            if (el) { el.click(); return 1; } return 0;
          })()`, true), 5000, 0);
          opened = true;
          log('已点击「在线使用 WorkBuddy」（普通点击兜底）');
          break;
        }
      }
      await new Promise((r2) => setTimeout(r2, 1500));
    }
    if (!opened) log('首页未见「在线使用 WorkBuddy」，直连 /app 兜底');

    // ③ 等对话页就绪：优先看被新开的窗口，再回退当前窗口；若都没有则直连 /app
    const findInputWc = async () => {
      const targets = spawnedWc ? [spawnedWc, wc] : [wc];
      for (const w of targets) {
        try {
          if (typeof w.executeJavaScript !== 'function') continue;
          const r = await withTimeout(w.executeJavaScript(`(function(){
            return document.querySelector('[contenteditable="true"]') ? 1 : 0;
          })()`, true), 5000, 0);
          if (r) return w;
        } catch (_) {}
      }
      return null;
    };
    let send_wc = null;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      send_wc = await findInputWc();
      if (send_wc) { log('对话页输入框就绪（第 ' + (i + 1) + ' 次轮询）'); break; }
    }
    if (!send_wc) {
      log('入口未进对话页，直连 /app');
      // 关键修复：/app 偶发被官方重定向到 login（会话 Cookie 其实有效，属加载竞态）。
      // 每轮先访问首页（用 cookie 稳定、可刷新 agents 授权态），再直连 /app，打破 /app→login 循环。
      // 单轮约 23s，共 4 轮 ≈ 94s；连同导航与等回复仍在前端 260s 兜底内。
      for (let attempt = 0; attempt < 4; attempt++) {
        if (attempt > 0) {
          // 首页停留刷新会话，再进 /app
          try { await wc.loadURL('https://www.workbuddy.cn/'); } catch (_) {}
          await new Promise((r) => setTimeout(r, 3000));
        }
        try { await wc.loadURL('https://www.workbuddy.cn/app'); } catch (_) {}
        await new Promise((r) => setTimeout(r, 2500));
        for (let i = 0; i < 12; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          send_wc = await findInputWc();
          if (send_wc) { log('/app 直连拿到输入框（第 ' + (attempt + 1) + ' 轮）'); break; }
        }
        if (send_wc) break;
        log('第 ' + (attempt + 1) + ' 轮未拿到输入框，重试');
      }
    }
    wc.removeListener('did-create-window', onNewWindow);
    if (!send_wc) {
      let cur = '';
      try { cur = String(wc.getURL() || '').slice(0, 80); } catch (_) {}
      if (/\/login(\/|\?)/.test(cur)) return { ok: false, msg: '该账号网页登录态已失效，请在「扫码登录」里重新扫码' };
      return { ok: false, msg: '未找到对话输入框（当前页面 ' + cur + '）：该账号网页登录态可能已失效' };
    }

    // ④ 优先用最近会话发：点开左侧「最近」第一条；没有最近会话就点「新建任务」
    try {
      const pick = await withTimeout(send_wc.executeJavaScript(`(function(){
        var items = document.querySelectorAll('[data-conversation-id][role="button"], .conversation-item[data-conversation-id]');
        if (!items.length) return '{}';
        var el = items[0];
        try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
        var r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      })()`, true), 6000, '{}');
      const pos = JSON.parse(pick || '{}');
      if (pos.x && pos.y) {
        if (!send_wc.debugger.isAttached()) send_wc.debugger.attach('1.3');
        await send_wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
        await send_wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
        log('已点开最近会话');
        await new Promise((r) => setTimeout(r, 2500));
      } else {
        await withTimeout(send_wc.executeJavaScript(`(function(){
          var bs = document.querySelectorAll('.conversation-list-tab-button');
          for (var i = 0; i < bs.length; i++) {
            if ((bs[i].textContent || '').indexOf('新建任务') >= 0) { bs[i].click(); return 1; }
          }
          return 0;
        })()`, true), 6000, 0);
        log('无最近会话，已点「新建任务」');
        await new Promise((r) => setTimeout(r, 1500));
      }
    } catch (e) { log('会话选择异常：' + String(e.message || e).slice(0, 60)); }
    // 重新确认输入框（切换会话后 DOM 可能重建）
    let ready = false;
    for (let i = 0; i < 8; i++) {
      try {
        if (await withTimeout(send_wc.executeJavaScript(`!!document.querySelector('[contenteditable="true"]')`, true), 5000, false)) { ready = true; break; }
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!ready) return { ok: false, msg: '选中会话后未找到输入框' };
    const results = [];
    for (const text of list) {
      await send_wc.executeJavaScript(`(function(){
        var el = document.querySelector('[contenteditable="true"]');
        if (el) el.focus();
        return 1;
      })()`, true);
      // 静默发送：隐藏窗口不需要也不能抢前台焦点（wc.focus() 可能把窗口带到前面）
      // CDP insertText：隐藏窗口里 sendInputEvent 收不到键盘事件，CDP 才能触发 React 的 input 事件
      try {
        if (!send_wc.debugger.isAttached()) send_wc.debugger.attach('1.3');
        await send_wc.debugger.sendCommand('Input.insertText', { text: text });
      } catch (e) {
        clipboard.writeText(text);
        send_wc.sendInputEvent({ type: 'keyDown', keyCode: 'Control', modifiers: ['control'] });
        send_wc.sendInputEvent({ type: 'keyDown', keyCode: 'V', modifiers: ['control'] });
        send_wc.sendInputEvent({ type: 'keyUp', keyCode: 'V', modifiers: ['control'] });
        send_wc.sendInputEvent({ type: 'keyUp', keyCode: 'Control', modifiers: [] });
      }
      await new Promise((r) => setTimeout(r, 1500));
      const st = JSON.parse(await withTimeout(send_wc.executeJavaScript(`(function(){
        var el = document.querySelector('[contenteditable="true"]');
        var txt = el ? (el.textContent || '').trim() : '';
        var btn = null; var bs = document.querySelectorAll('button');
        for (var i = 0; i < bs.length; i++) {
          var al = bs[i].getAttribute('aria-label') || '';
          if (al.indexOf('发送') >= 0 || al.toLowerCase().indexOf('send') >= 0) { btn = bs[i]; break; }
        }
        return JSON.stringify({ text: txt, disabled: btn ? btn.disabled : null });
      })()`, true), 8000, '{}') || '{}');
      if (!st.text) return { ok: false, msg: '消息未能输入（网页会话可能已失效）' };
      if (st.disabled) return { ok: false, msg: '发送按钮不可用（该账号可能有额度或权限限制）' };
      await withTimeout(send_wc.executeJavaScript(`(function(){
        var bs = document.querySelectorAll('button');
        for (var i = 0; i < bs.length; i++) {
          var al = bs[i].getAttribute('aria-label') || '';
          if (al.indexOf('发送') >= 0 || al.toLowerCase().indexOf('send') >= 0) { bs[i].click(); return 1; }
        }
        return 0;
      })()`, true), 8000, 0);
      // 等回复**完整生成完**：出现"停止"= 生成中，消失 = 回复结束（提前关窗会掐断回复）
      let started = false, finished = false;
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 2500));
        let busy = false;
        try { busy = await withTimeout(send_wc.executeJavaScript(BUSY_JS, true), 6000, false); } catch (_) {}
        if (busy) { started = true; continue; }
        if (started) { finished = true; break; }
        if (i >= 6) { finished = true; break; }   // 一直没进入生成态：可能回复过快已完成
      }
      results.push({ text: text, finished: finished });
      await new Promise((r) => setTimeout(r, 1000));
    }
    const allDone = results.every((r) => r.finished);
    return {
      ok: true, finished: allDone, count: list.length,
      msg: allDone ? ('已发送 ' + list.length + ' 条日常对话，全部回复完成') : ('已发送 ' + list.length + ' 条，部分未等到回复结束')
    };
  } catch (e) {
    return { ok: false, msg: '发送失败：' + String(e.message || e).slice(0, 90) };
  } finally {
    if (win) { try { win.destroy(); } catch (_) {} }   // loginView 是界面上的账号浏览器，不能销毁
  }
}

// ---------- 手动会话同步：读取源账号当前会话 → 发到目标账号 ----------
// 不复制官方数据库；先在当前账号网页里读出消息 store（找不到时回退 DOM），
// 再整理成一段自包含提示词，由目标账号重新生成回复。消耗的是目标账号积分。
const EXTRACT_CONVERSATION_JS = `(function(){
  function clean(s){ return String(s == null ? '' : s).replace(/\\uFEFF|\\u200B/g, '').trim(); }
  function blocksToText(content){
    if (content == null) return '';
    if (typeof content === 'string') return clean(content);
    if (Array.isArray(content)) return content.map(blocksToText).filter(Boolean).join('\\n');
    if (typeof content === 'object'){
      var t = clean(content.text || content.content || '');
      if (t) return t;
      if (Array.isArray(content.children)) return content.children.map(blocksToText).filter(Boolean).join('\\n');
    }
    return '';
  }
  function msgText(m){
    if (!m || typeof m !== 'object') return '';
    var raw = (m.content !== undefined ? m.content : m.text);
    return blocksToText(raw).replace(/\\[wbs-reply-done\\]:[^\\n]*/g, '').trim();
  }
  function roleOf(m){
    var r = clean((m && (m.messageType || m.role || m.type)) || '').toLowerCase();
    if (/user|human/.test(r)) return 'user';
    if (/assistant|ai|bot/.test(r)) return 'assistant';
    return '';
  }
  var best = null;
  var domNodes = document.querySelectorAll('.cr-self-message__content, .cr-agent');
  if (domNodes.length >= 2) {
    var dm = [], dscore = 0;
    for (var di = 0; di < domNodes.length; di++) {
      var de = domNodes[di];
      var drole = /cr-agent/.test(String(de.className || '')) ? 'assistant' : 'user';
      var dtxt = clean(de.innerText || de.textContent || '');
      if (drole === 'assistant') {
        dtxt = dtxt.replace(/^WorkBuddy\s*(已完成|生成中)?\s*[0-9.]*s?\s*/, '').split('添加到对话')[0].trim();
      }
      if (!dtxt || dtxt.length > 8000) continue;
      dm.push({ role: drole, text: dtxt });
      dscore += Math.min(dtxt.length, 500);
    }
    if (dm.length >= 2) best = { score: dscore, messages: dm, path: 'dom[cr-message]' };
  }
  var roots = [];
  try {
    for (var k in window) {
      if (!/^(document|location|navigator|history|localStorage|sessionStorage|screen|performance|crypto|console|webkit|chrome|electron|process|require|module|exports|global)/i.test(k)) {
        try { var v = window[k]; if (v && typeof v === 'object') roots.push({ key: k, val: v }); } catch (e) {}
      }
    }
  } catch (e) {}
  try { if (window.__wbsWorkBuddyCompat) roots.push({ key: '__wbsWorkBuddyCompat', val: window.__wbsWorkBuddyCompat }); } catch (e) {}
  if (roots.length > 120) roots.length = 120;
  var seen = new Set();
  var arrays = [];
  function scan(v, depth, path){
    if (!v || typeof v !== 'object' || depth > 4) return;
    if (seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      if (arrays.length < 40) arrays.push({ path: path, len: v.length, first: v[0] && typeof v[0] === 'object' ? Object.keys(v[0]).slice(0, 14).join(',') : String(v[0]).slice(0, 40) });
      if (v.length >= 2 && v.length <= 500) {
        var msgs = [], score = 0;
        for (var i = 0; i < v.length; i++) {
          var m = v[i];
          if (!m || typeof m !== 'object') continue;
          var role = roleOf(m), txt = msgText(m);
          if (txt) { msgs.push({ role: role, text: txt }); score += Math.min(txt.length, 500); }
        }
        if (msgs.length >= 2 && (!best || score > best.score)) best = { score: score, messages: msgs, path: path };
      }
      for (var j = 0; j < Math.min(v.length, 40); j++) scan(v[j], depth + 1, path + '[' + j + ']');
      return;
    }
    var keys = Object.keys(v);
    for (var n = 0; n < Math.min(keys.length, 80); n++) {
      var kk = keys[n];
      if (/^(prototype|constructor|__proto__|nodeType|ownerDocument|window|self|top|parent)$/i.test(kk)) continue;
      try { scan(v[kk], depth + 1, path + '.' + kk); } catch (e) {}
    }
  }
  for (var r = 0; r < roots.length; r++) scan(roots[r].val, 0, roots[r].key);
  if (!best) {
    var nodes = document.querySelectorAll('[data-contentblock]');
    var arr = [];
    for (var q = 0; q < nodes.length; q++) {
      var el = nodes[q];
      var txt = clean(el.innerText || el.textContent || '');
      if (!txt || txt.length > 4000) continue;
      var p = el.parentElement, role = '';
      while (p && !role) {
        var s = ((p.className && String(p.className)) + ' ' + (p.getAttribute && (p.getAttribute('data-role') || p.getAttribute('aria-label') || ''))).toLowerCase();
        if (/user|human/.test(s)) role = 'user';
        else if (/assistant|ai|bot/.test(s)) role = 'assistant';
        p = p.parentElement;
      }
      arr.push({ role: role, text: txt });
    }
    if (arr.length >= 2) best = { score: arr.reduce(function (s, m) { return s + Math.min(m.text.length, 500); }, 0), messages: arr, path: 'dom[data-contentblock]' };
  }
  if (!best) {
    var debug = {
      url: location.href, title: document.title,
      bodyLen: document.body ? document.body.innerText.length : 0,
      roots: roots.map(function (r) { return r.key; }).slice(0, 80),
      arrays: arrays,
      contentblocks: document.querySelectorAll('[data-contentblock]').length,
      conversationItems: document.querySelectorAll('.conversation-item[data-conversation-id]').length
    };
    return JSON.stringify({ ok: false, msg: '未找到会话消息存储', debug: debug });
  }
  var title = '';
  try {
    var items = document.querySelectorAll('[data-conversation-id][data-selected="true"], [data-conversation-id][role="button"]');
    for (var z = 0; z < items.length; z++) {
      var it = items[z];
      if (it.getAttribute('data-selected') === 'true' || /selected/i.test(String(it.className || ''))) { title = clean(it.innerText || it.textContent || ''); break; }
    }
    if (!title) title = clean(document.title || '');
  } catch (e) {}
  var msgs = best.messages.slice(-12);
  var last = '';
  msgs.forEach(function (m) { if (!m.role) { m.role = last === 'user' ? 'assistant' : 'user'; } last = m.role; });
  return JSON.stringify({ ok: true, source: best.path, title: title, count: msgs.length, messages: msgs });
})()`;

function displayNameForUid(uid) {
  try {
    var meta = readMeta() || {};
    var m = meta[uid] || {};
    if (m.name) return String(m.name);
  } catch (_) {}
  try {
    var reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
    var a = (reg.accounts || []).find(function (x) { return x.uid === uid; });
    if (a && a.name) return String(a.name);
  } catch (_) {}
  return String(uid || '').slice(0, 8);
}

async function extractConversationFromAccount(uid) {
  const key = partitionKeyForUid(uid);
  const part = 'persist:wb-acc-' + key;
  const win = new BrowserWindow({
    show: false, width: 1500, height: 940,
    webPreferences: { partition: part, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  const wc = win.webContents;
  let spawnedWin = null;
  const onNewWindow = (_e, nw) => { try { spawnedWin = nw; } catch (_) {} };
  wc.on('did-create-window', onNewWindow);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const readOnce = async (w) => {
    try {
      const raw = await withTimeout(w.executeJavaScript(EXTRACT_CONVERSATION_JS, true), 9000, '{}');
      return JSON.parse(raw || '{}');
    } catch (_) { return {}; }
  };
  let openedFirst = false;
  const openFirstConversation = async () => {
    if (openedFirst) return false;
    try {
      const raw = await withTimeout(wc.executeJavaScript(`(function(){
        var items = document.querySelectorAll('[data-conversation-id][role="button"]');
        if (!items.length) items = document.querySelectorAll('.conversation-item[data-conversation-id]');
        if (!items.length) return '{}';
        var el = items[0];
        try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
        var r = el.getBoundingClientRect();
        return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      })()`, true), 6000, '{}');
      const pos = JSON.parse(raw || '{}');
      if (pos.x && pos.y) {
        if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
        await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
        openedFirst = true;
        await wait(5000);
        return true;
      }
    } catch (_) {}
    return false;
  };
  const tryRead = async () => {
    let data = {};
    for (let i = 0; i < 8; i++) {
      await wait(2000);
      await openFirstConversation();
      try {
        const u = String(wc.getURL() || '');
        if (/\/login(\/|\?)/.test(u)) return { ok: false, msg: '源账号网页登录态已失效，请重新扫码' };
      } catch (_) {}
      data = await readOnce(wc);
      if (data && data.ok) return data;
      if (spawnedWin && !spawnedWin.isDestroyed()) {
        data = await readOnce(spawnedWin.webContents);
        if (data && data.ok) return data;
      }
    }
    return data || {};
  };
  try {
    try { await wc.loadURL('https://www.workbuddy.cn/app'); } catch (_) {}
    let data = await tryRead();
    if (!data.ok) {
      try { await wc.loadURL('https://www.workbuddy.cn/'); } catch (_) {}
      await wait(3000);
      try {
        await withTimeout(wc.executeJavaScript(`(function(){
          var as = document.querySelectorAll('a,button,[role="link"],span,div');
          for (var i = 0; i < as.length; i++) {
            var el = as[i];
            var t = ((el.textContent || '') + ' ' + ((el.getAttribute && el.getAttribute('href')) || '')).replace(/\\s+/g, '');
            if (t.indexOf('在线使用WorkBuddy') >= 0 || t.indexOf('在线使用') >= 0) {
              if (el.children.length > 2) continue;
              el.click(); return 1;
            }
          }
          return 0;
        })()`, true), 6000, 0);
      } catch (_) {}
      openedFirst = false;
      data = await tryRead();
    }
    if (!data.ok) return { ok: false, msg: data.msg || '未能读取源账号当前会话（页面结构可能已更新）' };
    return data;
  } catch (e) {
    return { ok: false, msg: '读取会话失败：' + String(e.message || e).slice(0, 90) };
  } finally {
    try { wc.removeListener('did-create-window', onNewWindow); } catch (_) {}
    try { win.destroy(); } catch (_) {}
  }
}

const PROBE_DOM_JS = `(function(){
  var sels = ['[data-contentblock]','[data-message-id]','[data-conversation-id]','[class*=message]','[class*=bubble]','[class*=chat]','[class*=conversation]','[role=article]','[aria-label]'];
  var out = { url: location.href, title: document.title, bodyLen: document.body ? document.body.innerText.length : 0, text: document.body ? document.body.innerText.replace(/\\s+/g,' ').slice(0,3000) : '', counts: {}, samples: {} };
  sels.forEach(function (sel) {
    try {
      var list = document.querySelectorAll(sel);
      out.counts[sel] = list.length;
      var arr = [];
      for (var i = 0; i < Math.min(list.length, 8); i++) {
        var el = list[i];
        var attrs = [];
        try { for (var j = 0; j < Math.min(el.attributes.length, 8); j++) attrs.push([el.attributes[j].name, String(el.attributes[j].value).slice(0, 80)]); } catch (e) {}
        arr.push({ tag: el.tagName, cls: String(el.className || '').slice(0, 180), id: String(el.id || ''), attrs: attrs, text: String(el.innerText || el.textContent || '').replace(/\\s+/g, ' ').slice(0, 180) });
      }
      out.samples[sel] = arr;
    } catch (e) { out.counts[sel] = -1; }
  });
  return JSON.stringify(out);
})()`;

async function probeConversationDom(uid) {
  const key = partitionKeyForUid(uid);
  const win = new BrowserWindow({
    show: false, width: 1500, height: 940,
    webPreferences: { partition: 'persist:wb-acc-' + key, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
  });
  const wc = win.webContents;
  try {
    try { await wc.loadURL('https://www.workbuddy.cn/app'); } catch (_) {}
    let clicked = false;
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      if (!clicked) {
        try {
          const raw = await withTimeout(wc.executeJavaScript(`(function(){
            var items = document.querySelectorAll('[data-conversation-id][role="button"]');
            if (!items.length) items = document.querySelectorAll('.conversation-item[data-conversation-id]');
            if (!items.length) return '{}';
            var el = items[0];
            try { el.scrollIntoView({ block: 'center' }); } catch (e) {}
            var r = el.getBoundingClientRect();
            return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
          })()`, true), 6000, '{}');
          const pos = JSON.parse(raw || '{}');
          if (pos.x && pos.y) {
            if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
            await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
            await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pos.x, y: pos.y, button: 'left', clickCount: 1 });
            clicked = true;
            await new Promise((r) => setTimeout(r, 5000));
          }
        } catch (_) {}
      }
      try {
        const raw = await withTimeout(wc.executeJavaScript(PROBE_DOM_JS, true), 9000, '{}');
        const d = JSON.parse(raw || '{}');
        if (d.counts && d.counts['[data-conversation-id]'] > 0) return d;
      } catch (_) {}
    }
    return { ok: false, msg: '页面未就绪' };
  } catch (e) {
    return { ok: false, msg: String(e.message || e).slice(0, 100) };
  } finally {
    try { win.destroy(); } catch (_) {}
  }
}

function buildSessionSyncMessage(fromName, data) {
  var lines = [];
  lines.push('【会话同步】来源账号：' + fromName + (data.title ? '；会话：' + data.title : '') + '。');
  lines.push('下面是该账号最近 ' + (data.count || 0) + ' 条对话记录。请直接延续这个话题，不要解释同步过程，也不要把它当作新任务。');
  lines.push('');
  (data.messages || []).forEach(function (m) {
    var who = m.role === 'assistant' ? '助手' : '用户';
    var txt = String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 1800);
    if (txt) lines.push(who + '：' + txt);
  });
  lines.push('');
  lines.push('请继续这个话题。');
  return lines.join('\n').slice(0, 12000);
}

async function syncSessionBetweenAccounts(fromUid, toUid) {
  if (!fromUid || !toUid) return { ok: false, msg: '缺少来源或目标账号' };
  if (fromUid === toUid) return { ok: false, msg: '不能同步到同一个账号' };
  const fromName = displayNameForUid(fromUid);
  const toName = displayNameForUid(toUid);
  const extracted = await extractConversationFromAccount(fromUid);
  if (!extracted.ok) return extracted;
  const message = buildSessionSyncMessage(fromName, extracted);
  const sent = await sendMessageToAccount(toUid, [message]);
  return {
    ok: !!sent.ok,
    from: fromName,
    to: toName,
    title: extracted.title || '',
    count: extracted.count || 0,
    source: extracted.source || '',
    finished: !!(sent && sent.finished),
    msg: sent.ok
      ? ('已同步「' + (extracted.title || '当前会话') + '」的 ' + extracted.count + ' 条记录到 ' + toName + '，' + (sent.finished ? '回复已完成' : '部分回复未等到结束'))
      : ('同步到 ' + toName + ' 失败：' + (sent.msg || '未知错误'))
  };
}

// 成长计划活跃状态快照：连续天数 / 今日 heatmap score / 补登卡余额
// 注意：活跃打卡只认官方客户端的真实使用，网页对话不计入
async function activitySnapshot() {
  const rows = [];
  let reg = { accounts: [] };
  try { reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8')); } catch (_) {}
  for (const acc of (reg.accounts || [])) {
    const tok = wbCredToken(acc.uid);
    const row = { uid: acc.uid, name: acc.name || acc.uid, ok: false, streak: 0, monthDays: 0, todayScore: 0, cards: 0 };
    if (!tok) { row.msg = '无明文凭据'; rows.push(row); continue; }
    try {
      const st = await wbApiGet('/activity/growth/streak', tok);
      const s = (st && st.data && st.data.streak) || {};
      row.streak = Number(s.days) || 0;
      row.monthDays = Number(s.month_total_days) || 0;
      row.cards = Number((st.data && st.data.makeup_cards && st.data.makeup_cards.balance)) || 0;
      const hm = await wbApiGet('/activity/growth/heatmap', tok);
      const cells = (hm && hm.data && hm.data.cells) || [];
      const today = new Date();
      const ds = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
      const cur = cells.find((c) => c.date === ds);
      row.todayScore = Number(cur && cur.score) || 0;
      row.ok = true;
      row.msg = row.todayScore > 0 ? '今日已打卡' : '今日未打卡（需在官方客户端使用该账号）';
    } catch (e) {
      row.msg = '查询失败：' + String(e.message || e).slice(0, 60);
    }
    rows.push(row);
  }
  return rows;
}

// GET 版官方接口调用（workbuddy.cn）
function wbApiGet(pathName, token) {
  return new Promise((resolve, reject) => {
    const r = https.request('https://www.workbuddy.cn' + pathName, {
      method: 'GET', timeout: 15000,
      headers: {
        'Authorization': 'Bearer ' + token,
        'X-Client-Platform': 'web',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
        'Referer': 'https://www.workbuddy.cn/profile/growth-center',
        'Origin': 'https://www.workbuddy.cn',
        'Accept': 'application/json, text/plain, */*'
      }
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(b)); }
        catch (e) { reject(new Error('bad json(' + res.statusCode + '): ' + b.slice(0, 100))); }
      });
    });
    r.on('timeout', () => { try { r.destroy(new Error('timeout')); } catch (_) {} });
    r.on('error', reject);
    r.end();
  });
}

function wbApiPost(pathName, body, token) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const r = https.request('https://www.workbuddy.cn' + pathName, {
      method: 'POST', timeout: 15000,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
        'Authorization': 'Bearer ' + token,
        'X-Client-Platform': 'web',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
        'Referer': 'https://www.workbuddy.cn/profile/plans-usage',
        'Origin': 'https://www.workbuddy.cn',
        'Accept': 'application/json, text/plain, */*'
      }
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => {
        try { resolve(JSON.parse(b)); }
        catch (e) { reject(new Error('bad json(' + res.statusCode + '): ' + b.slice(0, 100))); }
      });
    });
    r.on('error', reject);
    r.on('timeout', () => { try { r.destroy(new Error('timeout')); } catch (_) {} reject(new Error('timeout')); });
    r.write(data);
    r.end();
  });
}

// ================= 内置每日自动任务（引擎签到 + Buddy加油站直签 + 派猫猫旅行闭环） =================
// 自动签到模式（checkinMode=auto）下生效；手动模式不跑，由用户点"立即签到全部"。
// 加油站/旅行接口与官方技能 fuel-claim.py 同源同参：
//   加油站：POST https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status（查）
//          POST https://www.codebuddy.cn/v2/billing/meter/daily-checkin（领，10001=今日已领）
//   旅行：  GET  https://www.workbuddy.cn/activity/growth/buddy/travel/status（查）
//          POST .../travel/claim（state==arrived 才发）  POST .../travel/depart（state==idle 且未达上限才发）
const CB_CN_BASE = 'https://www.codebuddy.cn';
const DAILY_TASK_DEFAULT_TIME = '08:05';
let dailyTaskRunning = false;

function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function dailyTaskStatePath() { return path.join(APP_DATA, 'daily-task-state.json'); }
function dailyTaskLogPath() { return path.join(APP_DATA, 'daily-task.log'); }
function dailyTaskLog(msg) {
  try {
    const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${msg}\n`;
    fs.appendFileSync(dailyTaskLogPath(), line);
    try { // 日志超过 256KB 截断保留后半
      const st = fs.statSync(dailyTaskLogPath());
      if (st.size > 256 * 1024) {
        const raw = fs.readFileSync(dailyTaskLogPath(), 'utf-8');
        fs.writeFileSync(dailyTaskLogPath(), raw.slice(raw.length - 128 * 1024));
      }
    } catch (_) {}
  } catch (_) {}
}
function readDailyTaskState() {
  try { return JSON.parse(fs.readFileSync(dailyTaskStatePath(), 'utf-8')); } catch (_) { return {}; }
}
function writeDailyTaskState(st) {
  try { fs.writeFileSync(dailyTaskStatePath(), JSON.stringify(st, null, 2)); } catch (_) {}
}
function dailyTaskTimeToday() {
  let t = DAILY_TASK_DEFAULT_TIME;
  try { const c = readShellCfg(); if (typeof c.dailyTaskTime === 'string' && /^\d{1,2}:\d{2}$/.test(c.dailyTaskTime)) t = c.dailyTaskTime; } catch (_) {}
  const [h, m] = t.split(':').map((x) => parseInt(x, 10) || 0);
  const d = new Date(); d.setHours(h, m, 0, 0);
  return d;
}

// 加油站接口（codebuddy.cn）
function cbApiPost(pathName, token, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body || {});
    const r = https.request(CB_CN_BASE + pathName, {
      method: 'POST', timeout: 15000,
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data),
        'Accept': 'application/json', 'Authorization': 'Bearer ' + token,
        'User-Agent': 'WorkBuddy/CheckinScript'
      }
    }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve({ sc: res.statusCode, j: JSON.parse(b) }); } catch (_) { resolve({ sc: res.statusCode, j: null }); } });
    });
    r.on('timeout', () => { try { r.destroy(new Error('timeout')); } catch (_) {} });
    r.on('error', reject);
    r.write(data); r.end();
  });
}

// 派猫猫旅行接口（workbuddy.cn，GET/POST）
function wbTravelCall(pathName, token, method, body) {
  return new Promise((resolve, reject) => {
    const data = (method === 'POST') ? JSON.stringify(body || {}) : null;
    const r = https.request('https://www.workbuddy.cn' + pathName, {
      method: method || 'GET', timeout: 15000,
      headers: Object.assign({
        'Accept': 'application/json', 'Authorization': 'Bearer ' + token,
        'User-Agent': 'WorkBuddy/CheckinScript'
      }, data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {})
    }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve({ sc: res.statusCode, j: JSON.parse(b) }); } catch (_) { resolve({ sc: res.statusCode, j: null }); } });
    });
    r.on('timeout', () => { try { r.destroy(new Error('timeout')); } catch (_) {} });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

// Buddy加油站直签：查状态 → 未领则领（10001 视为已领幂等）
async function fuelClaimFor(token, name) {
  const s = await cbApiPost('/v2/billing/meter/checkin-activity-status', token);
  if (s.sc !== 200 || !s.j || s.j.code !== 0) throw new Error('fuel status HTTP ' + s.sc + ' code ' + (s.j && s.j.code));
  const d = s.j.data || {};
  if (d.today_checked_in) return { ok: true, msg: `加油站今日已领（连领 ${d.streak_days} 天/累计 ${d.total_credits}）` };
  const c = await cbApiPost('/v2/billing/meter/daily-checkin', token);
  if (c.j && (c.j.code === 0 || c.j.code === 10001)) {
    const credit = (c.j.credit) || (c.j.data && c.j.data.credit) || 100;
    return { ok: true, msg: `加油站领取成功 +${credit}` };
  }
  throw new Error('fuel claim HTTP ' + c.sc + ' code ' + (c.j && c.j.code));
}

// Buddy加油站直签（凭据 token 直连官方接口，绕开浏览器 CORS）
// 返回详细结果：是否今天已签、是否本次领取、积分、连签天数
async function fuelCheckinDirect(token) {
  const s = await cbApiPost('/v2/billing/meter/checkin-activity-status', token, {});
  if (s.sc !== 200 || !s.j || s.j.code !== 0) throw new Error('fuel status HTTP ' + s.sc + ' code ' + (s.j && s.j.code));
  const d = s.j.data || {};
  const before = !!d.today_checked_in;
  let claimed = false, credit = Number(d.today_credit) || 0;
  let msg = before ? `今日已签过（连签 ${d.streak_days} 天/累计 ${d.total_credits}）` : '今日未签到';
  if (!before) {
    const c = await cbApiPost('/v2/billing/meter/daily-checkin', token, {});
    if (c.j && (c.j.code === 0 || c.j.code === 10001)) {
      claimed = c.j.code === 0;
      credit = Number((c.j.credit) || (c.j.data && c.j.data.credit) || d.daily_credit || 100);
      msg = claimed ? `签到成功 +${credit}` : '今日已签过（幂等返回）';
    } else {
      throw new Error('fuel claim HTTP ' + c.sc + ' code ' + (c.j && c.j.code));
    }
  }
  return {
    ok: true, checked: true, claimed: claimed, credit: credit,
    // 签到成功后连签/累计要 +1（状态接口返回的是签到前的值）
    streak: claimed ? (Number(d.streak_days) || 0) + 1 : (Number(d.streak_days) || 0),
    total: claimed ? (Number(d.total_credits) || 0) + (credit || 0) : (Number(d.total_credits) || 0),
    todayCredit: d.today_credit, msg: msg
  };
}

// 派猫猫旅行闭环：arrived→领取；idle 且未达上限→派遣（先领后派，只读失败不影响主流程）
async function travelLoopFor(token, name) {
  const st = await wbTravelCall('/activity/growth/buddy/travel/status', token, 'GET');
  if (st.sc !== 200 || !st.j || st.j.code !== 0) throw new Error('travel status HTTP ' + st.sc);
  let d = st.j.data || {};
  const acts = [];
  if (d.state === 'arrived') {
    const c = await wbTravelCall('/activity/growth/buddy/travel/claim', token, 'POST', {});
    if (c.j && c.j.code === 0) acts.push(`到达奖励 +${(c.j.data || {}).reward_credit}`);
    else acts.push('claim-failed');
  }
  const st2 = await wbTravelCall('/activity/growth/buddy/travel/status', token, 'GET');
  if (st2.sc === 200 && st2.j && st2.j.code === 0) d = st2.j.data || d;
  if (d.state === 'idle' && !d.daily_limit_reached) {
    let ids = [];
    try {
      const cfg = await wbTravelCall('/activity/growth/buddy/travel/config', token, 'GET');
      if (cfg.j && cfg.j.code === 0) ids = ((cfg.j.data || {}).locations || []).map((l) => l.id).filter((x) => x != null);
    } catch (_) {}
    const locId = ids.length ? ids[Math.floor(Math.random() * ids.length)] : 1;
    const dp = await wbTravelCall('/activity/growth/buddy/travel/depart', token, 'POST', { location_id: locId });
    if (dp.j && dp.j.code === 0) acts.push(`已派猫猫去 ${((dp.j.data || {}).location || {}).name || locId}`);
    else acts.push('depart-failed');
  } else if (d.state === 'traveling') {
    acts.push('旅行中');
  }
  return { ok: true, msg: '派猫猫旅行：' + (acts.join('，') || '无动作') };
}

async function engineAutoCheckin() {
  return new Promise((resolve) => {
    const rc = http.request(`${ENGINE_BASE}/api/auto`, { method: 'POST', timeout: 180000, headers: { 'Content-Type': 'application/json' } }, (r) => {
      let b = ''; r.on('data', (c) => { b += c; });
      r.on('end', () => resolve({ ok: r.statusCode === 200, msg: `引擎签到 HTTP ${r.statusCode} ${b.slice(0, 120)}` }));
    });
    rc.on('timeout', () => { try { rc.destroy(new Error('timeout')); } catch (_) {} });
    rc.on('error', (e) => resolve({ ok: false, msg: '引擎签到失败 ' + String(e).slice(0, 80) }));
    rc.end();
  });
}

async function runDailyRoutine(reason) {
  if (dailyTaskRunning) return { ok: false, msg: 'already-running' };
  dailyTaskRunning = true;
  // 签到前先保证账号名唯一（引擎按名索引，重名会直接拒绝执行）
  ensureUniqueAccountNames();
  // 签到前把官方加密凭据解密成明文，确保这类账号也能被引擎签到
  try { await ensurePlainCredentials(); } catch (_) {}
  const st = readDailyTaskState();
  const t0 = Date.now();
  dailyTaskLog(`每日任务开始（${reason}）`);
  const results = [];
  // ① 引擎签到（覆盖全部绑定账号：签到 + 成长中心）
  try { const r = await engineAutoCheckin(); results.push({ step: '引擎签到', ok: r.ok, msg: r.msg }); }
  catch (e) { results.push({ step: '引擎签到', ok: false, msg: String(e).slice(0, 100) }); }
  // ② 逐账号：加油站直签 + 派猫猫旅行
  let accs = [];
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
    accs = (reg.accounts || []).map((a) => ({ uid: a.uid, name: a.name || a.uid }));
  } catch (_) {}
  // ②-0 页内直签兜底：网页会话有效的账号直接调官方接口签到（引擎读不到明文凭据时唯一能成的路）
  try {
    const inPage = await runInPageCheckinAll();
    for (const r of inPage) results.push({ step: `${String(r.name).slice(0, 12)}·页内直签`, ok: r.ok, msg: r.msg });
  } catch (e) { results.push({ step: '页内直签', ok: false, msg: String(e).slice(0, 100) }); }
  for (const a of accs) {
    const tok = wbCredToken(a.uid);
    const label = String(a.name).slice(0, 12);
    if (!tok) { results.push({ step: label, ok: false, msg: '无明文凭据（跳过加油/旅行）' }); continue; }
    for (const [step, fn] of [['加油站', fuelClaimFor], ['旅行', travelLoopFor]]) {
      try {
        const r = await fn(tok, label);
        results.push({ step: `${label}·${step}`, ok: r.ok, msg: r.msg });
      } catch (e) {
        results.push({ step: `${label}·${step}`, ok: false, msg: String(e).slice(0, 100) });
      }
    }
  }
  const st2 = { lastDate: todayStr(), at: new Date().toISOString(), reason, results };
  writeDailyTaskState(st2);
  for (const r of results) dailyTaskLog(`${r.ok ? '✔' : '✘'} ${r.step}: ${r.msg}`);
  dailyTaskLog(`每日任务结束（${Math.round((Date.now() - t0) / 1000)}s）`);
  dailyTaskRunning = false;
  return st2;
}

function startDailyTaskLoop() {
  // 开机补跑：今天还没跑就先跑（引擎就绪后 20 秒）
  setTimeout(async () => {
    try {
      const st = readDailyTaskState();
      if (st.lastDate !== todayStr()) await runDailyRoutine('startup-catchup');
    } catch (_) {}
  }, 20000);
  // 每分钟检查到点执行
  const timer = setInterval(() => {
    try {
      if (readShellCfg().checkinMode !== 'auto') return; // 手动模式不跑内置每日任务
      const st = readDailyTaskState();
      if (st.lastDate === todayStr()) return;
      if (new Date() >= dailyTaskTimeToday()) runDailyRoutine('scheduled').catch(() => {});
    } catch (_) {}
  }, 60 * 1000);
  if (timer.unref) timer.unref();
}
// ================= /内置每日自动任务 =================

// ================= 每日自动问候（只给今日活跃未打卡的账号发，后台静默） =================
// 与积分签到完全独立：可单独开/关；开启后每天定时跑一轮，关窗托盘常驻。
// 判定依据：官方 growth/heatmap 当日 score===0 且查询成功的账号。
const GREET_DEFAULT_TIME = '08:20';
let greetRunning = false;

function greetStatePath() { return path.join(APP_DATA, 'greet-state.json'); }
function greetLogPath() { return path.join(APP_DATA, 'greet.log'); }
function greetLog(msg) {
  try {
    const line = `[${new Date().toLocaleString('zh-CN', { hour12: false })}] ${msg}\n`;
    fs.appendFileSync(greetLogPath(), line);
    try {
      const st = fs.statSync(greetLogPath());
      if (st.size > 256 * 1024) {
        const raw = fs.readFileSync(greetLogPath(), 'utf-8');
        fs.writeFileSync(greetLogPath(), raw.slice(raw.length - 128 * 1024));
      }
    } catch (_) {}
  } catch (_) {}
}
function readGreetState() {
  try { return JSON.parse(fs.readFileSync(greetStatePath(), 'utf-8')); } catch (_) { return {}; }
}
function writeGreetState(st) {
  try { fs.writeFileSync(greetStatePath(), JSON.stringify(st, null, 2)); } catch (_) {}
}
function greetTimeToday() {
  let t = GREET_DEFAULT_TIME;
  try { const c = readShellCfg(); if (typeof c.greetTime === 'string' && /^\d{1,2}:\d{2}$/.test(c.greetTime)) t = c.greetTime; } catch (_) {}
  const [h, m] = t.split(':').map((x) => parseInt(x, 10) || 0);
  const d = new Date(); d.setHours(h, m, 0, 0);
  return d;
}
function randomGreet() {
  return DAILY_CHAT_TOPICS[Math.floor(Math.random() * DAILY_CHAT_TOPICS.length)];
}

// 执行一轮自动问候：查活跃 → 只挑今日未打卡 → 逐账号发一条随机问候并等回复完成
async function runGreetRoutine(reason) {
  if (greetRunning) return { ok: false, msg: 'already-running' };
  greetRunning = true;
  const t0 = Date.now();
  greetLog(`自动问候开始（${reason}）`);
  try {
    const rows = await activitySnapshot();
    if (!rows.length) {
      greetLog('未查到任何账号，本轮跳过（下次再试）');
      return { ok: false, msg: '未查到账号，稍后重试' };
    }
    const targets = rows.filter((r) => r.ok && (r.todayScore || 0) === 0);
    greetLog(`共 ${rows.length} 个账号，今日未打卡 ${targets.length} 个`);
    const results = [];
    for (const r of targets) {
      const msg = randomGreet();
      try {
        const res = await withTimeout(sendMessageToAccount(r.uid, msg), 240000, { ok: false, finished: false, msg: '发送超时（4 分钟）' });
        results.push({ uid: r.uid, name: r.name, message: msg, ok: !!res.ok, finished: !!res.finished, msg: res.msg });
        greetLog(`${String(r.name).slice(0, 12)}：${msg} → ${res.msg}`);
      } catch (e) {
        results.push({ uid: r.uid, name: r.name, message: msg, ok: false, msg: String(e.message || e).slice(0, 100) });
        greetLog(`${String(r.name).slice(0, 12)}：异常 ${String(e.message || e).slice(0, 100)}`);
      }
    }
    const st = { lastDate: todayStr(), at: new Date().toISOString(), reason, targets: targets.length, results };
    writeGreetState(st);
    // 发完复核一次官方活跃，确认是否真的计入打卡
    try {
      const after = await activitySnapshot();
      st.after = after.map((r) => ({ uid: r.uid, name: r.name, ok: r.ok, todayScore: r.todayScore || 0, msg: r.msg }));
      writeGreetState(st);
      greetLog('复核活跃：' + st.after.map((r) => `${String(r.name).slice(0, 8)}=${r.todayScore}`).join(', '));
    } catch (_) {}
    greetLog(`自动问候结束（${Math.round((Date.now() - t0) / 1000)}s）`);
    return st;
  } finally {
    greetRunning = false;
  }
}

function startGreetLoop() {
  // 启动补跑：自动模式 + 今天没跑过 + 已过时间点 → 30 秒后执行
  setTimeout(async () => {
    try {
      if (readShellCfg().greetMode !== 'auto') return;
      if (readGreetState().lastDate === todayStr()) return;
      if (new Date() < greetTimeToday()) return;
      await runGreetRoutine('startup-catchup');
    } catch (_) {}
  }, 30000);
  // 每分钟检查一次：到点且今天没跑过就执行
  const timer = setInterval(() => {
    try {
      if (readShellCfg().greetMode !== 'auto') return;
      if (readGreetState().lastDate === todayStr()) return;
      if (new Date() >= greetTimeToday()) runGreetRoutine('scheduled').catch(() => {});
    } catch (_) {}
  }, 60 * 1000);
  if (timer.unref) timer.unref();
}
// ================= /每日自动问候 =================

function wbRangeStart(days) {
  const d = new Date(Date.now() - (days - 1) * 24 * 60 * 60 * 1000);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

// ===== 页内直签（引擎读不到明文凭据时的兜底通道） =====
// 场景：账号凭据是官方客户端加密体（引擎读不到 accessToken）→ 引擎跳过该账号，
// 但网页会话仍有效 → 直接在该账号的分区页面里调用官方接口完成「签到 + 派猫猫」。
async function inPageDailyFor(uid, key) {
  const part = 'persist:wb-acc-' + key;
  const win = new BrowserWindow({
    show: false, width: 1100, height: 800,
    webPreferences: { partition: part, contextIsolation: true, nodeIntegration: false }
  });
  try {
    try { await win.loadURL('https://www.workbuddy.cn/profile/growth-center'); } catch (_) {}
    await new Promise((r) => setTimeout(r, 4000));
    const js = `(async () => {
      const out = { url: location.href, login: false, status: null, claim: null, travel: [] };
      if (/\\/login(\\/|$|\\?)/.test(location.href)) return JSON.stringify(out);
      out.login = true;
      const H = { 'Content-Type': 'application/json', 'Accept': 'application/json' };
      const tok = (function(){ try { return sessionStorage.getItem('growth-center-token') || ''; } catch (e) { return ''; } })();
      if (tok) H['Authorization'] = 'Bearer ' + tok;
      const call = async (url, method, body) => {
        try {
          const opt = { method: method || 'GET', credentials: 'include', headers: H };
          if (body) opt.body = JSON.stringify(body);
          const r = await fetch(url, opt);
          const t = await r.text();
          let j = null; try { j = JSON.parse(t); } catch (e) {}
          return { sc: r.status, j: j, txt: t.slice(0, 200) };
        } catch (e) { return { sc: 0, j: null, txt: String(e).slice(0, 80) }; }
      };
      // ① 签到状态
      const st = await call('https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status', 'POST', {});
      out.status = st.j && st.j.data ? st.j.data : null;
      out.statusCode = st.sc;
      // ② 今日未签 → 签到
      if (out.status && out.status.today_checked_in === false) {
        const c = await call('https://www.codebuddy.cn/v2/billing/meter/daily-checkin', 'POST', {});
        out.claim = { sc: c.sc, code: c.j ? c.j.code : null, credit: (c.j && (c.j.credit || (c.j.data && c.j.data.credit))) || 0, msg: (c.j && c.j.msg) || c.txt.slice(0, 80) };
      }
      // ③ 签到后再查一次状态
      const st2 = await call('https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status', 'POST', {});
      if (st2.j && st2.j.data) out.status = st2.j.data;
      // ④ 派猫猫旅行：先领后派
      const ts = await call('/activity/growth/buddy/travel/status', 'GET');
      let d = (ts.j && ts.j.data) || {};
      if (d.state === 'arrived') {
        const cl = await call('/activity/growth/buddy/travel/claim', 'POST', {});
        out.travel.push(cl.j && cl.j.code === 0 ? '已领取到达奖励 +' + ((cl.j.data || {}).reward_credit || 0) : 'claim-failed');
      }
      const ts2 = await call('/activity/growth/buddy/travel/status', 'GET');
      if (ts2.j && ts2.j.data) d = ts2.j.data;
      if (d.state === 'idle' && !d.daily_limit_reached) {
        let ids = [];
        const cfg = await call('/activity/growth/buddy/travel/config', 'GET');
        if (cfg.j && cfg.j.code === 0) ids = ((cfg.j.data || {}).locations || []).map((l) => l.id).filter((x) => x != null);
        const locId = ids.length ? ids[Math.floor(Math.random() * ids.length)] : 1;
        const dp = await call('/activity/growth/buddy/travel/depart', 'POST', { location_id: locId });
        if (dp.j && dp.j.code === 0) out.travel.push('已派猫猫去 ' + (((dp.j.data || {}).location || {}).name) || locId));
        else out.travel.push('depart-failed');
      } else if (d.state === 'traveling') { out.travel.push('旅行中'); }
      out.travelState = d.state || '';
      return JSON.stringify(out);
    })()`;
    const raw = await win.webContents.executeJavaScript(js, true);
    let d = {};
    try { d = JSON.parse(raw || '{}'); } catch (_) {}
    return d;
  } catch (e) {
    return { login: false, error: String(e.message || e).slice(0, 100) };
  } finally {
    try { win.destroy(); } catch (_) {}
  }
}

// 签到结果写回 account_stats.json（键=唯一账号名），让界面统计显示真实签到状态
function writeStatsEntry(uid, name, patch) {
  try {
    const p = path.join(ENGINE_DATA_DIR, 'account_stats.json');
    let d = {};
    try { d = JSON.parse(fs.readFileSync(p, 'utf-8')); } catch (_) {}
    if (!d.accounts || typeof d.accounts !== 'object') d.accounts = {};
    d.version = d.version || 1;
    d.updated_at = new Date().toISOString();
    const key = String(name || uid);
    d.accounts[key] = Object.assign({ uid: uid, credential_exists: true }, d.accounts[key] || {}, patch);
    fs.writeFileSync(p, JSON.stringify(d, null, 2), 'utf-8');
    return true;
  } catch (_) { return false; }
}

// 对全部账号执行真实签到：优先用明文凭据直连官方接口（快、准），
// 没有明文凭据时退回页内 fetch（网页会话有效即可）
async function runInPageCheckinAll() {
  const out = [];
  let reg = { accounts: [] };
  try { reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8')); } catch (_) {}
  for (const acc of (reg.accounts || [])) {
    const uid = acc.uid;
    const key = partitionKeyForUid(uid);
    const tok = wbCredToken(uid);
    let r = {};
    let mode = 'page';
    if (tok) {
      mode = 'token';
      try {
        const f = await fuelCheckinDirect(tok);
        let tmsg = '';
        try {
          const t = await travelLoopFor(tok, acc.name);
          tmsg = (t && t.msg) ? String(t.msg).replace(/^派猫猫旅行：/, '') : '';
        } catch (e) { tmsg = '旅行失败：' + String(e.message || e).slice(0, 60); }
        r = {
          login: true, status: { today_checked_in: true, streak_days: f.streak, total_credits: f.total, today_credit: f.todayCredit },
          claim: f.claimed ? { code: 0, credit: f.credit } : null,
          checked: true, claimed: f.claimed, credit: f.credit, streak: f.streak,
          msg: f.msg + (tmsg ? '，' + tmsg : '')
        };
      } catch (e) {
        r = { login: true, error: String(e.message || e).slice(0, 90), msg: '直签失败：' + String(e.message || e).slice(0, 70) };
      }
    } else {
      try { r = await inPageDailyFor(uid, key); } catch (e) { r = { login: false, error: String(e.message || e).slice(0, 80) }; }
    }
    const st = r.status || {};
    const checked = !!st.today_checked_in || !!r.checked;
    const claimed = !!(r.claim && r.claim.code === 0) || !!r.claimed;
    const ok = checked || claimed;
    let msg = r.msg;
    if (!msg) {
      if (!r.login) msg = '网页登录态已失效且无明文凭据，需重新扫码登录';
      else if (claimed) msg = '签到成功 +' + ((r.claim && r.claim.credit) || 100);
      else if (checked) msg = '今日已签到';
      else msg = '签到未成功（官方接口未确认）';
    }
    out.push({ uid: uid, name: acc.name || uid, ok: ok, checked: checked, claimed: claimed, msg: msg, mode: mode, streak: st.streak_days || r.streak, credit: st.today_credit || r.credit });
    if (ok) {
      writeStatsEntry(uid, acc.name || uid, {
        uid: uid, today: st.today_credit || r.credit || 100, total: st.total_credits || st.total || 0,
        streak: st.streak_days || r.streak || 0, checked: true, status: claimed ? 'OK' : 'ALREADY',
        checked_at: new Date().toISOString(), report: msg
      });
    }
    dailyTaskLog(`${ok ? '✔' : '✘'} 真实签到 ${String(acc.name || uid).slice(0, 12)}(${mode}): ${msg}`);
  }
  return out;
}

// 从账号凭据文件读明文 accessToken（扫码登录写入的 .info 是明文；官方客户端同步的是加密体，读不到返回 null）
function wbCredToken(uid) {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
    const acc = (reg.accounts || []).find((a) => a.uid === uid);
    if (!acc || !acc.credential) return null;
    const c = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, acc.credential), 'utf-8'));
    const tok = c.auth && c.auth.accessToken;
    return (typeof tok === 'string' && tok.length > 40) ? tok : null;
  } catch (_) { return null; }
}

// 分页拉取明细（pageSize 100，最多 10 页 = 1000 条，30 天足够）
async function wbFetchRecords(token, startDate, endDate) {
  const out = [];
  let total = 0, page = 1, lastErr = '';
  do {
    const j = await wbApiPost('/billing/meter/get-user-request-usage',
      { startTime: startDate + ' 00:00:00', endTime: endDate + ' 23:59:59', pageNum: page, pageSize: 100 }, token);
    if (j.code !== 0) throw new Error((j.msg || 'API error') + ' (' + j.code + ')');
    const d = (j.data || {});
    const rows = Array.isArray(d.data) ? d.data : [];
    total = Number(d.total) || 0;
    out.push(...rows);
    page++;
    if (!rows.length) break;
  } while (out.length < total && page <= 10);
  if (!out.length && lastErr) throw new Error(lastErr);
  return { records: out, total };
}

// 加密凭据账号的兜底：隐藏窗口加载套餐页（网页会话内），页内 fetch 官方接口（带 cookie + sessionStorage Bearer）
async function wbInPageFetch(key, startDate, endDate) {
  const win = new BrowserWindow({
    show: false, width: 900, height: 700,
    webPreferences: { partition: 'persist:wb-acc-' + key, contextIsolation: true, nodeIntegration: false }
  });
  try {
    await win.loadURL('https://www.workbuddy.cn/profile/plans-usage');
    await new Promise((r) => setTimeout(r, 3000));
    const js = `(async () => {
      const tok = sessionStorage.getItem('growth-center-token') || '';
      const H = Object.assign({'Content-Type':'application/json'}, tok ? {'Authorization':'Bearer '+tok} : {});
      const body = {startTime: ${JSON.stringify(startDate)} + ' 00:00:00', endTime: ${JSON.stringify(endDate)} + ' 23:59:59', pageNum: 1, pageSize: 100};
      const call = (p) => fetch(p, {method:'POST', credentials:'include', headers:H, body: JSON.stringify(body)}).then(r=>r.json()).catch(e=>({err:String(e)}));
      const records = await call('/billing/meter/get-user-request-usage');
      return JSON.stringify({ok: !records.err, url: location.href, token: tok, records});
    })()`;
    const out = await win.webContents.executeJavaScript(js, true);
    const parsed = JSON.parse(out);
    if (/\/login(\/|$|\?)/.test(parsed.url || '')) throw new Error('网页登录态已失效');
    return parsed;
  } finally { try { win.destroy(); } catch (_) {} }
}

// 明细行标准化 + 按日聚合
function wbNormalizeRecords(rows) {
  const list = rows.map((x) => ({
    time: String(x.requestTime || x.time || '').slice(0, 19),
    model: String(x.model || ''),
    client: String(x.client || ''),
    credits: parseFloat(x.credit ?? x.credits ?? 0) || 0,
    input: String(x.inputTrunc || x.input || '').slice(0, 60)
  })).filter((x) => x.time).sort((a, b) => (b.time > a.time ? 1 : -1));
  const dayMap = {};
  for (const r of list) {
    const d = r.time.slice(0, 10);
    dayMap[d] = Math.round(((dayMap[d] || 0) + r.credits) * 100) / 100;
  }
  const days = Object.keys(dayMap).sort().map((d) => ({ date: d, credits: dayMap[d] }));
  return { list, days };
}

function grabFromContents(contents) {
  return contents.session.cookies.get({}).then((cookies) =>
    contents.executeJavaScript(`
      (function(){
        var out = {};
        for (var i = 0; i < localStorage.length; i++) {
          var k = localStorage.key(i);
          out[k] = localStorage.getItem(k);
        }
        return JSON.stringify(out);
      })()
    `).then((raw) => {
      let ls = {};
      try { ls = JSON.parse(raw); } catch (_) {}
      return {
        grabbedAt: new Date().toISOString(),
        url: contents.getURL(),
        cookies: cookies.map((c) => ({ name: c.name, domain: c.domain, value: c.value })),
        localStorage: ls
      };
    })
  ).catch((e) => {
    logLine(`grab error: ${String(e).slice(0, 120)}`);
    return null;
  });
}

function grabFromWindow(win) { return grabFromContents(win.webContents); }

// 登录完成（跳到非登录页）或窗口关闭 → 自动抓取写回
function autoGrabAndClose(win) {
  if (win.isDestroyed()) return;
  grabFromWindow(win).then((grab) => {
    if (!grab) return;
    const dumpPath = path.join(APP_DATA, `grab-${Date.now()}.json`);
    fs.writeFileSync(dumpPath, JSON.stringify(grab, null, 2), 'utf-8');
    logLine(`auto-grab: url=${grab.url.slice(0, 60)} cookies=${grab.cookies.length} ls=${Object.keys(grab.localStorage).length}`);
    writeCredentialBack(grab);
    try { win.close(); } catch (_) {}
  });
}

// ---------- 登录窗口 ----------
function openWebLogin() {
  const partition = 'persist:web-login';
  const win = new BrowserWindow({
    width: 1100, height: 760,
    title: '网页登录 · WorkBuddy（扫码或手机号）',
    webPreferences: { partition, contextIsolation: true, preload: path.join(__dirname, 'preload.js') }
  });
  loginWindows.set(partition, win);
  logLine('login window opened');

  win.loadURL('https://www.workbuddy.cn/login/?platform=usercenter&state=0&redirect_uri=https%3A%2F%2Fwww.workbuddy.cn%2Fprofile%2Fgrowth-center');

  let loggedIn = false;
  win.webContents.on('did-navigate', (_e, url) => {
    logLine(`login navigate -> ${url.slice(0, 90)}`);
    if (!loggedIn && !/\/login(\/|$|\?)/.test(url)) {
      loggedIn = true;
      logLine('login detected (navigated away from /login)');
      setTimeout(() => autoGrabAndClose(win), 2500); // 等 token 落库
    }
  });
  win.on('closed', () => {
    loginWindows.delete(partition);
    if (!loggedIn) autoGrabAndClose(win); // 用户手动关窗口也兜底抓取
  });
}

// 网页版面板（第二个开关）
function openWebPanel() {
  if (webViewWindow && !webViewWindow.isDestroyed()) { webViewWindow.focus(); return; }
  webViewWindow = new BrowserWindow({
    width: 1280, height: 860,
    title: 'WorkBuddy 多账号工作台 · 网页版',
    webPreferences: { partition: 'persist:web-panel', contextIsolation: true }
  });
  webViewWindow.loadURL(ENGINE_BASE);
  webViewWindow.on('closed', () => { webViewWindow = null; });
  logLine('web panel window opened');
}

// ---------- 壳 HTTP 服务：UI + API 代理 + 触发 ----------
const UI_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WorkBuddy 多账号工作台</title>
<style>
:root{
  --bg:#0a0e18; --bg2:#0d1320; --side:#0e1524; --panel:#131c2e; --panel2:#182237;
  --line:rgba(255,255,255,.075); --line2:rgba(255,255,255,.13);
  --text:#e9eefb; --muted:#8894ad; --dim:#5c6880;
  --blue:#5b8cff; --purple:#9b6bff; --cyan:#22d3ee; --gold:#fbbf24;
  --green:#34d399; --red:#fb7185; --orange:#fb923c;
  --grad:linear-gradient(135deg,#5b8cff 0%,#9b6bff 100%);
  --grad-gold:linear-gradient(135deg,#fbbf24 0%,#fb923c 100%);
  --shadow:0 8px 30px rgba(0,0,0,.28);
}
/* 主题：深色（默认）/ 浅色 / 灰色，用户可切换并本地持久化 */
html[data-theme="light"]{
  --bg:#f4f6fa; --bg2:#e9edf4; --side:#ffffff; --panel:#ffffff; --panel2:#f1f4f9;
  --line:rgba(24,36,60,.10); --line2:rgba(24,36,60,.18);
  --text:#18233a; --muted:#5b6880; --dim:#8b97ab;
  --shadow:0 8px 30px rgba(20,32,55,.10);
}
html[data-theme="gray"]{
  --bg:#242a33; --bg2:#2b323c; --side:#2f3641; --panel:#333b47; --panel2:#3b4451;
  --line:rgba(255,255,255,.09); --line2:rgba(255,255,255,.16);
  --text:#e8ecf2; --muted:#aab4c3; --dim:#7f8a9b;
  --shadow:0 8px 30px rgba(0,0,0,.25);
}
html[data-theme="light"] .sidebar{background:linear-gradient(180deg,#ffffff 0%,#eef1f6 100%)}
html[data-theme="gray"] .sidebar{background:linear-gradient(180deg,#333b47 0%,#262c35 100%)}
html[data-theme="light"] .topbar{background:rgba(255,255,255,.86)}
html[data-theme="gray"] .topbar{background:rgba(43,50,60,.88)}
html[data-theme="light"] .nav-item.active{color:#1d4ed8}
html[data-theme="light"] .login-stage-bar{background:#e8ecf3;border-color:var(--line)}
html[data-theme="light"] .engine-box{background:rgba(24,36,60,.035)}
*{margin:0;padding:0;box-sizing:border-box}
html,body{height:100%}
body{
  background:var(--bg); color:var(--text);
  font-family:"Segoe UI Variable","Segoe UI","Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif;
  font-size:14px; line-height:1.5; overflow:hidden;
  -webkit-font-smoothing:antialiased;
}
::-webkit-scrollbar{width:9px;height:9px}
::-webkit-scrollbar-track{background:transparent}
::-webkit-scrollbar-thumb{background:rgba(255,255,255,.13);border-radius:9px;border:2px solid transparent;background-clip:padding-box}
::-webkit-scrollbar-thumb:hover{background:rgba(255,255,255,.22);background-clip:padding-box}

/* ---------- 布局 ---------- */
.app{display:flex;height:100vh;width:100vw}
.sidebar{
  width:232px;flex:0 0 232px;display:flex;flex-direction:column;
  background:linear-gradient(180deg,#0f1728 0%,#0b1120 100%);
  border-right:1px solid var(--line);position:relative;z-index:5;
}
.sidebar::after{content:"";position:absolute;top:0;right:-1px;width:1px;height:100%;background:linear-gradient(180deg,transparent,rgba(91,140,255,.35),transparent)}
.brand{height:70px;display:flex;align-items:center;gap:11px;padding:0 18px;border-bottom:1px solid var(--line)}
.brand-mark{
  width:38px;height:38px;border-radius:11px;background:transparent;
  display:flex;align-items:center;justify-content:center;
  flex:0 0 auto;overflow:hidden;
}
.brand-mark img{width:100%;height:100%;object-fit:contain}
.brand-name{font-size:14.5px;font-weight:700;letter-spacing:.2px;line-height:1.15}
.brand-sub{font-size:10.5px;color:var(--muted);letter-spacing:.5px;margin-top:2px}
.nav-wrap{padding:16px 10px;flex:1;overflow-y:auto}
.nav-label{font-size:10px;color:var(--dim);letter-spacing:1.5px;text-transform:uppercase;padding:0 10px;margin:14px 0 7px}
.nav-item{
  display:flex;align-items:center;gap:11px;padding:10px 12px;border-radius:10px;
  color:var(--muted);cursor:pointer;font-size:13.5px;font-weight:500;margin-bottom:3px;
  position:relative;transition:all .16s ease;user-select:none;
}
.nav-item svg{width:17px;height:17px;flex:0 0 auto;opacity:.8}
.nav-item:hover{background:rgba(255,255,255,.045);color:var(--text)}
.nav-item.active{background:linear-gradient(90deg,rgba(91,140,255,.2),rgba(155,107,255,.08));color:#fff;font-weight:600}
.nav-item.active::before{content:"";position:absolute;left:-10px;top:9px;bottom:9px;width:3px;border-radius:0 3px 3px 0;background:var(--grad)}
.nav-item.active svg{opacity:1;color:var(--blue)}
.nav-badge{margin-left:auto;font-size:10px;background:var(--grad-gold);color:#2a1a00;font-weight:700;padding:1px 7px;border-radius:20px}
.side-foot{padding:12px;border-top:1px solid var(--line)}
.engine-box{
  background:rgba(255,255,255,.035);border:1px solid var(--line);border-radius:12px;padding:11px 12px;
}
.engine-row{display:flex;align-items:center;gap:8px;font-size:11.5px;color:var(--muted)}
.engine-row + .engine-row{margin-top:6px}
.dot{width:7px;height:7px;border-radius:50%;background:var(--dim);flex:0 0 auto}
.dot.ok{background:var(--green);box-shadow:0 0 0 3px rgba(52,211,153,.14)}
.dot.warn{background:var(--gold);box-shadow:0 0 0 3px rgba(251,191,36,.14)}
.dot.bad{background:var(--red);box-shadow:0 0 0 3px rgba(251,113,133,.14)}
.version{margin-top:9px;font-size:10px;color:var(--dim);letter-spacing:.3px}

.main{flex:1;display:flex;flex-direction:column;min-width:0;background:var(--bg)}
.topbar{
  height:70px;flex:0 0 70px;display:flex;align-items:center;gap:16px;padding:0 26px;
  border-bottom:1px solid var(--line);background:rgba(13,19,32,.72);backdrop-filter:blur(14px);
  -webkit-app-region:drag;user-select:none;
}
.topbar button{ -webkit-app-region:no-drag }
.theme-switch{display:flex;align-items:center;gap:2px;padding:3px;border-radius:9px;border:1px solid var(--line2);background:rgba(127,127,127,.08)}
.theme-switch button{border:0;background:transparent;color:var(--muted);font-size:11px;padding:4px 9px;border-radius:6px;cursor:pointer}
.theme-switch button.on{background:var(--grad);color:#fff;font-weight:600}
.top-quick{display:flex;align-items:center;gap:6px}
.top-quick button{border:1px solid var(--line2);background:rgba(127,127,127,.08);color:var(--muted);font-size:12px;padding:5px 12px;border-radius:9px;cursor:pointer;transition:all .15s}
.top-quick button:hover{color:var(--text);border-color:var(--blue);background:rgba(91,140,255,.12)}
.gear-wrap{position:relative}
.gear-btn{width:32px;height:32px;border:1px solid var(--line2);background:rgba(127,127,127,.08);color:var(--muted);border-radius:9px;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:all .15s}
.gear-btn svg{width:16px;height:16px}
.gear-btn:hover{color:var(--text);border-color:var(--blue);background:rgba(91,140,255,.12)}
.mode-switch{display:flex;align-items:center;gap:4px}
.mode-switch button{border:1px solid var(--line2);background:transparent;color:var(--muted);font-size:12px;padding:6px 14px;border-radius:8px;cursor:pointer;transition:all .15s}
.mode-switch button.on{background:var(--grad);color:#fff;font-weight:600;border-color:transparent}
.mode-note{font-size:11px;color:var(--dim);line-height:1.6;margin-top:8px}
/* 积分大仪表盘：总积分 / 总消耗 / 今日消耗 三合一 */
.dash{border-radius:18px;padding:20px 26px;background:linear-gradient(120deg,#1e2a4a,#3b2a68 55%,#14322e);border:1px solid rgba(91,140,255,.28);margin-bottom:14px}
.dash-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:14px}
/* 科技风仪表盘：圆环刻度 + 霓虹光弧 + 中央大数字 */
.gauge{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:flex-start;padding:4px 0 0}
.gauge svg{width:158px;height:158px;display:block}
.gauge .g-track{fill:none;stroke:rgba(255,255,255,.08);stroke-width:4.5}
.gauge .g-arc{fill:none;stroke-width:4.5;stroke-linecap:round;transform:rotate(-90deg);transform-origin:60px 60px;transition:stroke-dashoffset .8s ease;filter:drop-shadow(0 0 4px rgba(255,255,255,.28))}
.gauge .g-mid{position:absolute;top:0;left:0;right:0;height:158px;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;pointer-events:none}
.gauge .g-val{font-size:26px;font-weight:800;letter-spacing:-.5px;font-variant-numeric:tabular-nums;line-height:1.1;text-shadow:0 0 14px rgba(0,0,0,.45)}
.gauge .g-val small{font-size:12px;font-weight:500;margin-left:3px;opacity:.85}
.gauge .g-label{font-size:11.5px;color:rgba(255,255,255,.75);margin-top:3px}
.gauge .g-legend{display:flex;flex-wrap:wrap;gap:4px 12px;justify-content:center;margin-top:6px;font-size:10.5px;color:rgba(255,255,255,.62)}
.gauge .g-legend .lg-item{display:inline-flex;align-items:center;gap:4px}
.gauge .g-legend .lg-item i{width:8px;height:8px;border-radius:50%;display:inline-block;box-shadow:0 0 6px currentColor}
.gauge .g-legend .lg-more{opacity:.6}
.refresh-bar{display:flex;align-items:center;gap:10px;margin-bottom:14px;padding:10px 16px;background:rgba(91,140,255,.08);border:1px solid rgba(91,140,255,.2);border-radius:12px}
.refresh-bar .rb-track{flex:1;height:6px;background:rgba(255,255,255,.08);border-radius:3px;overflow:hidden}
.refresh-bar .rb-fill{height:100%;width:40%;background:linear-gradient(90deg,#5b8cff,#9b6bff);border-radius:3px;animation:rbSlide 1.2s ease-in-out infinite}
.refresh-bar .rb-txt{font-size:12px;color:rgba(255,255,255,.7);white-space:nowrap;display:inline-flex;align-items:center;gap:5px}
.refresh-bar .rb-txt svg{width:13px;height:13px;animation:spin 1s linear infinite}
@keyframes rbSlide{0%{transform:translateX(-100%)}100%{transform:translateX(350%)}}
@keyframes spin{to{transform:rotate(360deg)}}
/* 近 7 天每日消耗迷你柱状图 + 最近消耗明细 */
.d7-wrap{margin-top:10px;border-top:1px dashed var(--line);padding-top:8px}
.d7-title{font-size:10.5px;color:var(--muted);margin-bottom:5px}
.d7-row{display:flex;gap:8px;align-items:flex-end;height:56px}
.d7-col{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;gap:3px}
.d7-bar{width:100%;max-width:26px;background:linear-gradient(180deg,var(--red),#fda4af);border-radius:4px 4px 2px 2px;min-height:3px}
.d7-lbl{font-size:9px;color:var(--dim);white-space:nowrap}
.usage-item{display:flex;align-items:center;gap:10px;padding:8px 12px;border-bottom:1px solid var(--line);font-size:12px}
.usage-item:last-child{border-bottom:none}
.usage-item .u-who{flex:0 0 90px;font-weight:600;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.usage-item .u-time{flex:0 0 140px;color:var(--muted);font-size:11px;font-variant-numeric:tabular-nums}
.usage-item .u-model{flex:0 0 130px;color:var(--blue);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.usage-item .u-input{flex:1;color:var(--dim);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.usage-item .u-credit{flex:0 0 60px;text-align:right;font-variant-numeric:tabular-nums}
.dash-cell{text-align:center;padding:6px 0}
.dash-cell + .dash-cell{border-left:1px solid rgba(255,255,255,.12)}
.dash-val{font-size:34px;font-weight:800;line-height:1.15;letter-spacing:-.5px}
.dash-val small{font-size:13px;font-weight:500;margin-left:3px;opacity:.85}
.dash-label{font-size:12px;color:rgba(255,255,255,.72);margin-top:4px}
.dash-sub{font-size:10.5px;color:rgba(255,255,255,.45);margin-top:2px}
.dash-gold{color:#fcd34d}.dash-red{color:#fda4af}.dash-green{color:#86efac}
.dash-foot{display:flex;justify-content:space-between;align-items:center;margin-top:12px;padding-top:10px;border-top:1px solid rgba(255,255,255,.1);font-size:11px;color:rgba(255,255,255,.55)}
/* 设置弹窗：菜单式二级结构 */
.set-menu{display:flex;flex-direction:column;gap:8px;margin:14px 0 4px}
.set-menu-item{display:flex;align-items:center;gap:12px;padding:13px 14px;border:1px solid var(--line2);border-radius:12px;cursor:pointer;transition:all .15s;background:rgba(127,127,127,.05)}
.set-menu-item:hover{border-color:var(--blue);background:rgba(91,140,255,.1)}
.set-menu-item svg{width:17px;height:17px;color:var(--blue);flex:0 0 auto}
.set-menu-item .sm-title{font-size:13.5px;font-weight:600;color:var(--text)}
.set-menu-item .sm-sub{font-size:11px;color:var(--dim);margin-top:2px}
.set-menu-item .sm-arrow{margin-left:auto;color:var(--dim);font-size:16px}
.add-acct-box{margin-top:16px;display:flex;align-items:center;justify-content:center;gap:12px;padding:20px;border:1.5px dashed var(--line2);border-radius:14px;cursor:pointer;color:var(--muted);transition:all .18s;background:rgba(127,127,127,.03)}
.add-acct-box:hover{border-color:var(--blue);color:var(--text);background:rgba(91,140,255,.07)}
.add-acct-box .add-plus{width:34px;height:34px;border-radius:10px;background:var(--grad);color:#fff;font-size:22px;font-weight:600;display:flex;align-items:center;justify-content:center;line-height:1}
.add-acct-box .add-text{font-size:13px;font-weight:600}
.add-acct-box .add-sub{font-size:11px;color:var(--dim);font-weight:400;margin-top:2px}
.set-row{margin:14px 0}
.set-row .set-label{font-size:12px;color:var(--muted);margin-bottom:8px}
.about-head{display:flex;align-items:center;gap:14px;margin-bottom:14px}
.about-head img{width:56px;height:56px;border-radius:14px;background:rgba(127,127,127,.1)}
.about-head .about-name{font-size:15px;font-weight:700}
.about-head .about-ver{font-size:11px;color:var(--dim);margin-top:3px}
.about-feats{font-size:12px;color:var(--muted);line-height:1.9}
.about-feats b{color:var(--text)}
.win-ctls{display:flex;align-items:center;gap:3px;margin-left:4px}
.win-ctls button{width:27px;height:27px;border:1px solid var(--line2);border-radius:7px;background:rgba(127,127,127,.08);color:var(--muted);font-size:13px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center}
.win-ctls button:hover{background:rgba(127,127,127,.2);color:var(--text)}
.win-ctls button.wclose:hover{background:#e81123;color:#fff;border-color:#e81123}
.crumb{font-size:12px;color:var(--dim)}
.crumb b{color:var(--text);font-weight:600;font-size:15px;display:block;margin-top:1px}
.topbar-right{margin-left:auto;display:flex;align-items:center;gap:10px}
.clock{font-size:11.5px;color:var(--muted);text-align:right;line-height:1.25}
.clock b{display:block;color:var(--text);font-size:13px;font-variant-numeric:tabular-nums}
.pill{
  display:inline-flex;align-items:center;gap:7px;padding:6px 12px;border-radius:20px;
  background:rgba(52,211,153,.1);border:1px solid rgba(52,211,153,.25);
  color:var(--green);font-size:11.5px;font-weight:600;
}
.pill.off{background:rgba(251,113,133,.1);border-color:rgba(251,113,133,.25);color:var(--red)}
.view{flex:1;overflow-y:auto;padding:24px 26px 34px;position:relative}

/* ---------- 通用组件 ---------- */
.h1{font-size:22px;font-weight:700;letter-spacing:-.3px;line-height:1.2}
.h2{font-size:15.5px;font-weight:650;letter-spacing:-.1px;display:flex;align-items:center;gap:8px}
.h2 .bar{width:3px;height:15px;border-radius:3px;background:var(--grad)}
.sub{color:var(--muted);font-size:12.5px;margin-top:5px}
.section{margin-top:22px}
.section-head{display:flex;align-items:center;margin-bottom:12px;gap:10px}
.section-head .more{margin-left:auto;font-size:11.5px;color:var(--blue);cursor:pointer;white-space:nowrap;display:inline-flex;align-items:center;gap:3px}
.section-head .more svg{width:13px;height:13px}
.btn{
  display:inline-flex;align-items:center;justify-content:center;gap:7px;
  padding:9px 16px;border-radius:10px;border:1px solid transparent;cursor:pointer;
  font-size:12.5px;font-weight:600;font-family:inherit;transition:all .16s ease;white-space:nowrap;
}
.btn svg{width:15px;height:15px;flex:0 0 auto}
.btn:active{transform:translateY(1px) scale(.99)}
.btn-primary{background:var(--grad);color:#fff;box-shadow:0 4px 16px rgba(91,140,255,.25)}
.btn-primary:hover{filter:brightness(1.12);box-shadow:0 6px 22px rgba(91,140,255,.38)}
.btn-gold{background:var(--grad-gold);color:#2b1a00;box-shadow:0 4px 16px rgba(251,191,36,.22)}
.btn-gold:hover{filter:brightness(1.08)}
.btn-ghost{background:rgba(255,255,255,.05);border-color:var(--line2);color:var(--text)}
.btn-ghost:hover{background:rgba(255,255,255,.1)}
.btn-green{background:rgba(52,211,153,.14);border-color:rgba(52,211,153,.3);color:var(--green)}
.btn-green:hover{background:rgba(52,211,153,.22)}
.btn-sm{padding:6px 11px;font-size:11.5px;border-radius:8px}
.card{
  background:linear-gradient(160deg,rgba(255,255,255,.025),rgba(255,255,255,0));
  background-color:var(--panel);border:1px solid var(--line);border-radius:16px;padding:18px;
  box-shadow:var(--shadow);
}
.card-hover{transition:transform .18s ease,border-color .18s ease}
.card-hover:hover{transform:translateY(-2px);border-color:var(--line2)}
.grid{display:grid;gap:14px}
.g4{grid-template-columns:repeat(4,minmax(0,1fr))}
.g1{grid-template-columns:minmax(0,1fr);max-width:320px}
.g3{grid-template-columns:repeat(3,minmax(0,1fr))}
.g2{grid-template-columns:repeat(2,minmax(0,1fr))}
@media(max-width:1050px){.g4{grid-template-columns:repeat(2,1fr)}.g3{grid-template-columns:repeat(2,1fr)}}

/* ---------- Hero ---------- */
.hero{
  position:relative;overflow:hidden;border-radius:18px;padding:24px 26px;
  background:linear-gradient(120deg,#172554 0%,#1e1b4b 45%,#2e1065 100%);
  border:1px solid rgba(155,107,255,.22);box-shadow:var(--shadow);
}
.hero::before{
  content:"";position:absolute;width:380px;height:380px;right:-90px;top:-170px;border-radius:50%;
  background:radial-gradient(circle,rgba(91,140,255,.35),transparent 65%);pointer-events:none;
}
.hero::after{
  content:"";position:absolute;width:300px;height:300px;right:120px;bottom:-210px;border-radius:50%;
  background:radial-gradient(circle,rgba(155,107,255,.3),transparent 65%);pointer-events:none;
}
.hero-in{position:relative;z-index:1;display:flex;align-items:center;gap:24px}
.hero-txt{flex:1;min-width:0}
.hero h1{font-size:23px;font-weight:750;letter-spacing:-.4px;margin-bottom:6px}
.hero h1 span{background:linear-gradient(90deg,#93c5fd,#c4b5fd);-webkit-background-clip:text;background-clip:text;color:transparent}
.hero p{color:#b9c3de;font-size:12.8px;max-width:520px}
.hero-actions{display:flex;gap:9px;margin-top:17px;flex-wrap:wrap}
.hero-badge{
  display:inline-flex;align-items:center;gap:6px;font-size:11px;color:#c7d2fe;
  background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.14);
  padding:4px 10px;border-radius:20px;margin-bottom:12px;white-space:nowrap;
}
.hero-badge svg{width:13px;height:13px;flex:0 0 auto}
.hero-ring{width:112px;height:112px;flex:0 0 auto;position:relative}
.hero-ring svg{width:100%;height:100%;transform:rotate(-90deg)}
.hero-ring .ring-bg{fill:none;stroke:rgba(255,255,255,.1);stroke-width:9}
.hero-ring .ring-fg{fill:none;stroke:url(#ringGrad);stroke-width:9;stroke-linecap:round;transition:stroke-dashoffset .6s ease}
.hero-ring .ring-txt{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center}
.hero-ring .ring-txt b{font-size:24px;font-weight:750;line-height:1}
.hero-ring .ring-txt span{font-size:10px;color:#a5b4d4;margin-top:3px}

/* ---------- 统计卡 ---------- */
.stat{
  position:relative;overflow:hidden;border-radius:15px;padding:16px 17px;
  background:var(--panel);border:1px solid var(--line);box-shadow:var(--shadow);
  transition:transform .18s ease,border-color .18s ease;
}
.stat:hover{transform:translateY(-2px);border-color:var(--line2)}
.stat-top{display:flex;align-items:center;justify-content:space-between}
.stat-label{font-size:11.5px;color:var(--muted);font-weight:500}
.stat-icon{width:30px;height:30px;border-radius:9px;display:flex;align-items:center;justify-content:center}
.stat-icon svg{width:16px;height:16px}
.stat-icon.blue{background:rgba(91,140,255,.14);color:var(--blue)}
.stat-icon.gold{background:rgba(251,191,36,.14);color:var(--gold)}
.stat-icon.green{background:rgba(52,211,153,.14);color:var(--green)}
.stat-icon.purple{background:rgba(155,107,255,.14);color:var(--purple)}
.stat-val{font-size:27px;font-weight:750;letter-spacing:-.8px;margin-top:11px;font-variant-numeric:tabular-nums;line-height:1.1}
.stat-val small{font-size:13px;font-weight:500;color:var(--muted);margin-left:3px}
.stat-foot{font-size:10.8px;color:var(--dim);margin-top:7px;display:flex;align-items:center;gap:5px}
.stat-foot .up{color:var(--green)}
.stat-foot .warn{color:var(--gold)}

/* ---------- 账号卡 ---------- */
.acct-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:13px}
@media(max-width:900px){.acct-grid{grid-template-columns:1fr}}
.acct{
  position:relative;overflow:hidden;background:var(--panel);border:1px solid var(--line);
  border-radius:15px;padding:15px 16px;box-shadow:var(--shadow);transition:all .18s ease;
}
.acct:hover{transform:translateY(-2px);border-color:var(--line2)}
.acct::before{content:"";position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--green);opacity:.85}
.acct.inactive::before{background:var(--red)}
.acct-head{display:flex;align-items:center;gap:11px}
.avatar{
  width:38px;height:38px;border-radius:11px;flex:0 0 auto;display:flex;align-items:center;justify-content:center;
  font-size:13px;font-weight:750;color:#fff;background:var(--grad);letter-spacing:.3px;
}
.avatar.v2{background:linear-gradient(135deg,#f59e0b,#ef4444)}
.avatar.v3{background:linear-gradient(135deg,#06b6d4,#3b82f6)}
.avatar.v4{background:linear-gradient(135deg,#10b981,#14b8a6)}
.avatar-img{width:100%;height:100%;border-radius:inherit;object-fit:cover}
.modal-mask{position:fixed;inset:0;background:rgba(4,9,20,.62);backdrop-filter:blur(4px);display:flex;align-items:center;justify-content:center;z-index:99999}
.modal-box{width:380px;max-width:90vw;background:var(--panel);border:1px solid var(--line2);border-radius:16px;padding:22px;box-shadow:0 24px 70px rgba(0,0,0,.5)}
.modal-box.set-lg{width:580px;min-height:420px;padding:26px 28px}
.modal-box h3{font-size:15px;margin-bottom:6px}
.modal-box .sub{font-size:12px;margin-bottom:14px}
.modal-box input{width:100%;height:38px;border-radius:9px;border:1px solid var(--line2);background:var(--bg);color:var(--text);padding:0 11px;font-size:13px;outline:none}
.modal-box input:focus{border-color:var(--blue)}
.modal-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:18px}
.rename-btn{margin-left:8px;font-size:10px;padding:2px 6px;border-radius:6px;border:1px solid var(--line2);background:transparent;color:var(--muted);cursor:pointer;white-space:nowrap;vertical-align:middle}
.rename-btn:hover{color:var(--blue);border-color:var(--blue)}
.del-btn{margin-left:4px;font-size:10px;padding:2px 6px;border-radius:6px;border:1px solid rgba(248,113,113,.35);background:transparent;color:var(--red,#f87171);cursor:pointer;white-space:nowrap;vertical-align:middle}
.del-btn:hover{background:rgba(248,113,113,.12);border-color:var(--red,#f87171)}
.acct-note{font-size:10.5px;color:var(--gold,#fbbf24);margin-left:6px;font-weight:400}
.acct-name{font-size:13.5px;font-weight:650;line-height:1.2}
.acct-uid{font-size:10.5px;color:var(--dim);font-family:ui-monospace,Consolas,monospace;margin-top:3px}
.status-tag{margin-left:auto;font-size:10.5px;font-weight:650;padding:4px 9px;border-radius:20px;display:inline-flex;align-items:center;gap:5px}
.status-tag.ok{background:rgba(52,211,153,.12);color:var(--green)}
.status-tag.bad{background:rgba(251,113,133,.12);color:var(--red)}
.status-tag.warn{background:rgba(251,191,36,.12);color:var(--gold)}
.acct-metrics{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px;margin-top:14px;padding-top:13px;border-top:1px solid var(--line)}
.metric-label{font-size:10px;color:var(--dim)}
.metric-val{font-size:14px;font-weight:650;margin-top:2px;font-variant-numeric:tabular-nums}
.metric-val.gold{color:var(--gold)}
.metric-val.green{color:var(--green)}
.metric-val.blue{color:var(--blue)}
.acct-report{margin-top:11px;font-size:10.8px;color:var(--muted);background:rgba(255,255,255,.03);padding:7px 10px;border-radius:8px;line-height:1.45}
.note-box{margin:0 0 14px;padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:rgba(91,140,255,.06)}
.note-title{font-size:13px;font-weight:700;color:var(--text);margin-bottom:6px}
.note-line{font-size:11.5px;color:var(--muted);line-height:1.7}
.note-line b{color:var(--text)}

/* ---------- 提示/列表 ---------- */
.alert{
  display:flex;gap:11px;padding:12px 14px;border-radius:12px;font-size:12px;line-height:1.5;
  background:rgba(251,191,36,.08);border:1px solid rgba(251,191,36,.2);color:#fde68a;margin-bottom:10px;
}
.alert.info{background:rgba(91,140,255,.08);border-color:rgba(91,140,255,.2);color:#bfdbfe}
.alert svg{width:16px;height:16px;flex:0 0 auto;margin-top:1px}
.list-row{display:flex;align-items:center;gap:10px;padding:11px 0;border-bottom:1px solid var(--line);font-size:12.5px}
.list-row:last-child{border-bottom:none}
.list-row .lbl{color:var(--muted)}
.list-row .val{margin-left:auto;font-weight:600;font-variant-numeric:tabular-nums}
.empty{text-align:center;padding:36px 14px;color:var(--dim);font-size:12.5px}
.empty svg{width:38px;height:38px;opacity:.4;margin-bottom:10px}

/* ---------- 扫码登录视图 ---------- */
.login-tabs{display:flex;gap:8px;align-items:center;margin-bottom:12px;flex-wrap:wrap}
.login-tab{
  display:inline-flex;align-items:center;gap:7px;padding:7px 14px;border-radius:10px;cursor:pointer;
  background:rgba(255,255,255,.04);border:1px solid var(--line);color:var(--muted);font-size:12px;font-weight:550;
  transition:all .15s;
}
.login-tab:hover{background:rgba(255,255,255,.08);color:var(--text)}
.login-tab.active{background:rgba(96,165,250,.16);border-color:var(--blue);color:#93c5fd}
.login-tab .lt-dot{width:7px;height:7px;border-radius:50%;background:#34d399;box-shadow:0 0 0 3px rgba(52,211,153,.15)}
.login-tab .lt-avatar{width:18px;height:18px;border-radius:50%;object-fit:cover;flex:0 0 auto}
.login-tab.new{border-style:dashed}
.login-tab.new.active{border-style:solid}
.login-layout{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:16px;align-items:start}
@media(max-width:900px){.login-layout{grid-template-columns:1fr}}
.login-stage{
  background:var(--panel);border:1px solid var(--line);border-radius:18px;overflow:hidden;
  box-shadow:var(--shadow);display:flex;flex-direction:column;
  height:calc(100vh - 210px);min-height:560px;
}
.login-stage.full{grid-column:1 / -1;height:calc(100vh - 170px);min-height:600px}
.login-stage-bar{
  height:46px;flex:0 0 46px;display:flex;align-items:center;gap:9px;padding:0 14px;
  background:rgba(255,255,255,.03);border-bottom:1px solid var(--line);font-size:12px;color:var(--muted);
}
.login-stage-bar .dots{display:flex;gap:5px;margin-right:4px}
.login-stage-bar .dots i{width:8px;height:8px;border-radius:50%;display:block}
.login-stage-bar .url{
  flex:1;background:rgba(0,0,0,.25);border:1px solid var(--line);border-radius:7px;
  padding:5px 11px;font-size:10.5px;color:var(--dim);font-family:ui-monospace,Consolas,monospace;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.login-stage-bar .btn-sm{padding:5px 10px}
#loginWvBox{flex:1;width:100%;min-height:400px;background:#fff;display:block;position:relative;overflow:hidden}
.login-side{display:flex;flex-direction:column;gap:14px}
.step-card{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:17px;box-shadow:var(--shadow)}
.step-card h3{font-size:13.5px;font-weight:650;margin-bottom:13px;display:flex;align-items:center;gap:8px}
.step-card h3 svg{width:16px;height:16px;flex:0 0 auto;color:var(--blue)}
.checkin-status{
  background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin:16px 0;
  font-size:12.5px;color:var(--muted);
}
.checkin-status.run{border-color:rgba(91,140,255,.4);color:var(--blue)}
.checkin-status.err{border-color:rgba(248,113,113,.4);color:var(--red)}
.checkin-status.done{color:var(--text)}
.ci-sum{font-size:13px;font-weight:650;margin-bottom:10px}
.ci-sum b{color:var(--gold);font-size:16px}
.ci-list{display:flex;flex-direction:column;gap:6px}
.ci-row{display:flex;align-items:center;gap:10px;font-size:12px}
.ci-name{font-weight:600;min-width:130px}
.ci-res{color:var(--muted)}
.ci-gain{margin-left:auto;font-weight:700;color:var(--green)}
.ci-row.bad .ci-res,.ci-row.bad .ci-gain{color:var(--red)}
.ci-report{font-size:10.5px;color:var(--dim);padding-left:140px;margin-top:-3px}
.alert svg{width:16px;height:16px;flex:0 0 auto;margin-top:1px}
.step{display:flex;gap:11px;margin-bottom:14px}
.step:last-child{margin-bottom:0}
.step-n{
  width:22px;height:22px;border-radius:7px;background:rgba(91,140,255,.15);color:var(--blue);
  font-size:11px;font-weight:750;display:flex;align-items:center;justify-content:center;flex:0 0 auto;
}
.step-b{font-size:11.8px;color:var(--muted);line-height:1.5}
.step-b b{color:var(--text);font-weight:600;display:block;margin-bottom:2px;font-size:12.2px}
.login-tip{font-size:11px;color:var(--dim);line-height:1.6;margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}
.login-tip b{color:var(--gold)}

/* ---------- 积分条 ---------- */
.bal-head{display:flex;align-items:flex-end;gap:14px;margin-bottom:15px}
.bal-big{font-size:40px;font-weight:780;letter-spacing:-1.5px;background:var(--grad-gold);-webkit-background-clip:text;background-clip:text;color:transparent;line-height:1}
.bar-track{height:6px;background:rgba(255,255,255,.07);border-radius:10px;overflow:hidden;margin-top:10px}
.bar-fill{height:100%;border-radius:10px;background:var(--grad);transition:width .5s ease}
.bar-fill.gold{background:var(--grad-gold)}
.expiry-item{display:flex;align-items:center;gap:10px;padding:9px 0;border-bottom:1px solid var(--line);font-size:11.8px}
.expiry-item:last-child{border-bottom:none}
.expiry-item .amt{font-weight:700;color:var(--gold);font-variant-numeric:tabular-nums}
.expiry-item .when{color:var(--muted)}
.expiry-item .days{margin-left:auto;font-size:10.5px;color:var(--dim)}
.expiry-block{margin-top:10px;padding-top:8px;border-top:1px solid var(--line)}
.exp-title{font-size:11px;font-weight:600;color:var(--muted);margin-bottom:4px}
.rec-block{margin-top:8px;padding-top:8px;border-top:1px solid var(--line)}
.rec-title{font-size:11px;font-weight:600;color:var(--muted);margin-bottom:4px}
.usage-item.inline{display:flex;align-items:center;gap:6px;padding:2px 0;font-size:10.5px;border-bottom:1px solid rgba(255,255,255,.04)}
.usage-item.inline:last-child{border-bottom:none}
.usage-item.inline .u-time{color:var(--dim);font-size:9.5px;width:80px;flex-shrink:0}
.usage-item.inline .u-model{color:var(--text);font-size:10.5px;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.usage-item.inline .u-input{color:var(--muted);font-size:9.5px;max-width:100px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.usage-item.inline .u-credit{margin-left:auto;font-weight:700;font-size:11px;flex-shrink:0}

/* ---------- Toast ---------- */
#toast{
  position:fixed;left:50%;bottom:28px;transform:translate(-50%,14px);
  background:#1c2740;border:1px solid var(--line2);color:var(--text);
  padding:11px 18px;border-radius:12px;font-size:12.5px;box-shadow:0 12px 36px rgba(0,0,0,.45);
  opacity:0;pointer-events:none;transition:all .22s ease;z-index:999;display:flex;align-items:center;gap:9px;
}
#toast.show{opacity:1;transform:translate(-50%,0)}
#toast svg{width:16px;height:16px;color:var(--green)}
#toast.err svg{color:var(--red)}
  /* 启动闪屏：先只显示头像 + 小加载圈（实色背景完全盖住界面），
     数据加载完成后才淡出、露出工具界面——加载与工具绝不同时出现 */
  .splash {
    position: fixed; inset: 0; z-index: 999; display: flex; flex-direction: column;
    align-items: center; justify-content: center; gap: 26px;
    background: var(--bg, #0a0e18);
    transition: opacity .45s ease, visibility .45s;
  }
  .splash.hide { opacity: 0; visibility: hidden; pointer-events: none; }
  .splash-cat { width: 200px; height: 200px; object-fit: contain;
    animation: splashFloat 2.6s ease-in-out infinite;
    filter: drop-shadow(0 12px 26px rgba(20, 40, 90, .55)); }
  @keyframes splashFloat {
    0%, 100% { transform: translateY(0) scale(1); }
    50% { transform: translateY(-12px) scale(1.04); }
  }
  .splash-ring { width: 26px; height: 26px; border-radius: 50%;
    border: 3px solid rgba(234, 241, 255, .22); border-top-color: #7db4ff;
    animation: splashSpin .9s linear infinite; }
  @keyframes splashSpin { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) {
    .splash-cat { animation: none; } .splash-ring { animation-duration: 1.6s; }
  }
</style>
</head>
<body>
<div class="app">
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-mark">
        <img alt="logo" src="data:image/png;base64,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">
      </div>
      <div>
        <div class="brand-name">WorkBuddy</div>
        <div class="brand-sub">多账号工作台</div>
      </div>
    </div>
    <div class="nav-wrap">
      <div class="nav-label">工作区</div>
      <div class="nav-item active" data-view="overview">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg>
        总览
      </div>
      <div class="nav-item" data-view="accounts">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
        账号管理
      </div>
      <div class="nav-item" data-view="credits">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="5" width="20" height="14" rx="2.5"/><path d="M2 10h20"/><path d="M6 15h4"/></svg>
        积分明细
      </div>
      <div class="nav-item" data-view="checkin">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>
        签到中心
      </div>
      <div class="nav-label">账户</div>
      <div class="nav-item" data-view="login">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14h1M20 20h1M14 20h3"/></svg>
        扫码登录
        <span class="nav-badge">NEW</span>
      </div>
    </div>
    <div class="side-foot">
      <div class="engine-box">
        <div class="engine-row"><span class="dot" id="sideDot"></span><span id="sideStatus">正在连接引擎…</span></div>
        <div class="engine-row"><span class="dot ok"></span><span id="sideAccounts">账号 —</span></div>
        <div class="version">DESKTOP v3.0 · 数据同源</div>
      </div>
    </div>
  </aside>

  <div class="main">
    <header class="topbar">
      <div class="crumb"><b id="crumbTitle">总览</b><span id="crumbSub">工作台首页</span></div>
      <div class="topbar-right">
        <div class="pill" id="connPill"><span class="dot ok"></span><span id="connText">已连接</span></div>
        <div class="gear-wrap">
          <button type="button" class="gear-btn" id="gearBtn" title="设置与关于" onclick="openSettings()">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          </button>
        </div>
        <div class="win-ctls" title="窗口控制">
          <button type="button" title="最小化" onclick="winCtl('minimize')">─</button>
          <button type="button" title="最大化/还原" onclick="winCtl('maximize')">□</button>
          <button type="button" class="wclose" title="关闭" onclick="winCtl('close')">×</button>
        </div>
      </div>
    </header>
    <main class="view" id="view"></main>
  </div>
</div>
<div id="toast"></div>
<div class="splash" id="wbSplash">
  <img class="splash-cat" src="/__wb_splash__" alt="" onerror="this.style.display='none'">
  <span class="splash-ring"></span>
</div>
<script src="/ui.js"></script>
</body>
</html>
`;

const UI_JS = "'use strict';\r\n/* WorkBuddy 多账号工作台 · 桌面版 UI v3 */\r\n\r\nvar ICONS = {\r\n  check: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M20 6 9 17l-5-5\"/></svg>',\r\n  warn: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z\"/><path d=\"M12 9v4M12 17h.01\"/></svg>',\r\n  qr: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"3\" y=\"3\" width=\"7\" height=\"7\" rx=\"1\"/><rect x=\"14\" y=\"3\" width=\"7\" height=\"7\" rx=\"1\"/><rect x=\"3\" y=\"14\" width=\"7\" height=\"7\" rx=\"1\"/><path d=\"M14 14h3v3h-3zM20 14h1M20 20h1M14 20h3\"/></svg>',\r\n  refresh: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M21 12a9 9 0 1 1-3-6.7L21 8\"/><path d=\"M21 3v5h-5\"/></svg>',\r\n  coin: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 7v10M9 10h6M9 14h6\"/></svg>',\r\n  fire: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M12 22c4 0 7-2.7 7-6.5 0-3-2-5-3.5-6.5.2 2-1 3-2 3.5C13 9 12 6.5 12 3c0 0-5 4-5 10.5C7 19 9 22 12 22Z\"/></svg>',\r\n  users: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2\"/><circle cx=\"9\" cy=\"7\" r=\"4\"/><path d=\"M22 21v-2a4 4 0 0 0-3-3.87\"/></svg>',\r\n  clock: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 7v5l3 2\"/></svg>',\r\n  arrow: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M5 12h14M13 6l6 6-6 6\"/></svg>',\r\n  inbox: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.6\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M22 12h-6l-2 3h-4l-2-3H2\"/><path d=\"M5.5 5h13l3.5 7v5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5l3.5-7Z\"/></svg>',\r\n  shield: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M12 2 4 6v6c0 5 3.4 8.6 8 10 4.6-1.4 8-5 8-10V6l-8-4Z\"/></svg>'\r\n};\r\n\r\nvar $ = function (s) { return document.querySelector(s); };\r\nvar $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };\r\nvar state = { stats: null, accounts: null, balances: null, view: 'overview', busy: false, checkinResult: null,\r\n  loginAccounts: null,   // 完整 uid 的账号列表（来自 /__wb_accounts_raw__）\r\n  loginTab: null,        // 当前登录标签：'acc:<key>' 或 'new'\r\n  newLoginKey: null      // 新账号预先分配的持久分区 key（避免扫码后再换分区丢登录态）\r\n};\r\n\r\n// 主题：深色 / 白色 / 灰色，选择保存到本机 localStorage\r\nfunction setTheme(t) {\r\n  if (['dark', 'light', 'gray'].indexOf(t) < 0) t = 'dark';\r\n  document.documentElement.setAttribute('data-theme', t);\r\n  try { localStorage.setItem('wb-theme', t); } catch (e) {}\r\n  $$('.theme-switch button').forEach(function (b) {\r\n    b.classList.toggle('on', b.getAttribute('data-theme-name') === t);\r\n  });\r\n}\r\ntry { setTheme(localStorage.getItem('wb-theme') || 'dark'); } catch (e) { setTheme('dark'); }\r\n\r\n// 应用版本号（与侧边栏 DESKTOP v3.0、package.json 保持一致）\r\nvar APP_VERSION = 'v3.0';\r\n\r\n// 设置面板：菜单式二级结构——打开只显示选项入口（界面配色 / 语言 / 关于），点进去才显示内容\r\nfunction openSettings() {\r\n  var mask = document.createElement('div');\r\n  mask.className = 'modal-mask';\r\n  mask.innerHTML = '<div class=\"modal-box set-lg\"><h3>' + t('设置', 'Settings') + '</h3>' +\r\n    '<div class=\"sub\">' + t('选择要查看或调整的选项。', 'Choose an option to view or adjust.') + '</div>' +\r\n    '<div class=\"set-menu\" id=\"setMenu\">' +\r\n    '<div class=\"set-menu-item\" onclick=\"showSetPane(\\'theme\\')\">' +\r\n      '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><circle cx=\"9\" cy=\"9\" r=\"1.2\" fill=\"currentColor\"/><circle cx=\"15\" cy=\"9\" r=\"1.2\" fill=\"currentColor\"/><circle cx=\"9\" cy=\"15\" r=\"1.2\" fill=\"currentColor\"/><circle cx=\"15\" cy=\"15\" r=\"1.2\" fill=\"currentColor\"/></svg>' +\r\n      '<div><div class=\"sm-title\">' + t('背景颜色 / 界面配色', 'Theme Color') + '</div><div class=\"sm-sub\">' + t('深色、白色、灰色三种界面配色', 'Dark, light or gray theme') + '</div></div><span class=\"sm-arrow\">›</span></div>' +\r\n    '<div class=\"set-menu-item\" onclick=\"showSetPane(\\'lang\\')\">' +\r\n      '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z\"/></svg>' +\r\n      '<div><div class=\"sm-title\">' + t('语言 / Language', 'Language / 语言') + '</div><div class=\"sm-sub\">' + t('切换界面显示语言', 'Switch UI language') + '</div></div><span class=\"sm-arrow\">›</span></div>' +\r\n    '<div class=\"set-menu-item\" onclick=\"showSetPane(\\'about\\')\">' +\r\n      '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\"><circle cx=\"12\" cy=\"12\" r=\"9\"/><path d=\"M12 8h.01M12 11v5\"/></svg>' +\r\n      '<div><div class=\"sm-title\">' + t('关于', 'About') + '</div><div class=\"sm-sub\">' + t('应用图标、版本号与功能说明', 'Icon, version and features') + '</div></div><span class=\"sm-arrow\">›</span></div>' +\r\n    '<div class=\"set-menu-item\" onclick=\"showSetPane(\\'feedback\\')\">' +\r\n      '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.8\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z\"/></svg>' +\r\n      '<div><div class=\"sm-title\">' + t('问题反馈', 'Feedback') + '</div><div class=\"sm-sub\">' + t('遇到问题或有建议？写下来告诉我们', 'Found an issue or suggestion? Tell us') + '</div></div><span class=\"sm-arrow\">›</span></div>' +\r\n    '</div>' +\r\n    '<div id=\"setPane\"></div>' +\r\n    '<div class=\"modal-actions\"><button class=\"btn btn-primary btn-sm\" id=\"setOk\">' + t('完成', 'Done') + '</button></div></div>';\r\n  document.body.appendChild(mask);\r\n  function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }\r\n  mask.querySelector('#setOk').onclick = close;\r\n  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });\r\n\r\n  // 二级内容区：显示某个选项的具体内容，带返回按钮\r\n  window.showSetPane = function (kind) {\r\n    var pane = mask.querySelector('#setPane');\r\n    var menu = mask.querySelector('#setMenu');\r\n    if (kind === 'theme') {\r\n      var cur = localStorage.getItem('wb-theme') || 'dark';\r\n      menu.style.display = 'none';\r\n      pane.innerHTML = '<div class=\"set-row\"><div class=\"set-label\">' + t('背景颜色 / 界面配色', 'Theme Color') + '</div>' +\r\n        '<div class=\"theme-switch\">' +\r\n        '<button type=\"button\" data-theme-name=\"dark\" onclick=\"setTheme(\\'dark\\')\">' + t('深色', 'Dark') + '</button>' +\r\n        '<button type=\"button\" data-theme-name=\"light\" onclick=\"setTheme(\\'light\\')\">' + t('白色', 'Light') + '</button>' +\r\n        '<button type=\"button\" data-theme-name=\"gray\" onclick=\"setTheme(\\'gray\\')\">' + t('灰色', 'Gray') + '</button>' +\r\n        '</div></div>' +\r\n        '<div class=\"modal-actions\" style=\"justify-content:flex-start\"><button class=\"btn btn-ghost btn-sm\" onclick=\"backSetMenu()\">' + t('‹ 返回', '‹ Back') + '</button></div>';\r\n      pane.querySelectorAll('.theme-switch button').forEach(function (b) {\r\n        b.classList.toggle('on', b.getAttribute('data-theme-name') === cur);\r\n      });\r\n    } else if (kind === 'lang') {\r\n      var curL = getLang();\r\n      menu.style.display = 'none';\r\n      pane.innerHTML = '<div class=\"set-row\"><div class=\"set-label\">' + t('语言 / Language', 'Language / 语言') + '</div>' +\r\n        '<div class=\"theme-switch\">' +\r\n        '<button type=\"button\" class=\"' + (curL === 'zh' ? 'on' : '') + '\" onclick=\"setLang(\\'zh\\')\">中文</button>' +\r\n        '<button type=\"button\" class=\"' + (curL === 'en' ? 'on' : '') + '\" onclick=\"setLang(\\'en\\')\">English</button>' +\r\n        '</div></div>' +\r\n        '<div class=\"mode-note\">' + t('切换后立即生效并记住。部分历史页面文案会在刷新后全部更新。', 'Applies immediately and is remembered. Some pages update fully after refresh.') + '</div>' +\r\n        '<div class=\"modal-actions\" style=\"justify-content:flex-start\"><button class=\"btn btn-ghost btn-sm\" onclick=\"backSetMenu()\">' + t('‹ 返回', '‹ Back') + '</button></div>';\r\n    } else if (kind === 'about') {\r\n      menu.style.display = 'none';\r\n      pane.innerHTML = '<div class=\"about-head\">' +\r\n        '<img src=\"/__wb_app_icon__\" alt=\"\" onerror=\"this.style.display=\\'none\\'\">' +\r\n        '<div><div class=\"about-name\">' + t('WorkBuddy 多账号工作台', 'WorkBuddy Multi-Account Workbench') + '</div>' +\r\n        '<div class=\"about-ver\">' + t('版本 ', 'Version ') + APP_VERSION + ' · ' + t('便携版', 'Portable') + '</div></div></div>' +\r\n        '<div class=\"about-feats\">' +\r\n        '<b>' + t('多账号管理', 'Multi-account') + '</b>' + t('：扫码登录多个 WorkBuddy 账号，凭据自动抓取入库，支持自定义备注名称。', ': sign in to multiple accounts via QR code with auto credential capture and custom notes.') + '<br>' +\r\n        '<b>' + t('自动识别', 'Auto recognition') + '</b>' + t('：登录后自动识别账号头像与昵称，无需手动填写。', ': avatars and nicknames are recognized automatically.') + '<br>' +\r\n        '<b>' + t('积分明细', 'Points detail') + '</b>' + t('：汇总各账号余额、今日消耗与临期积分提醒。', ': balances, daily usage and expiring-point alerts.') + '<br>' +\r\n        '<b>' + t('数据同源', 'Same data source') + '</b>' + t('：与官方客户端数据互通，本地加密存储，随开随用。', ': interoperates with the official client; data stays on your machine.') +\r\n        '</div>' +\r\n        '<div class=\"modal-actions\" style=\"justify-content:flex-start\"><button class=\"btn btn-ghost btn-sm\" onclick=\"backSetMenu()\">' + t('‹ 返回', '‹ Back') + '</button></div>';\r\n    } else if (kind === 'feedback') {\r\n      menu.style.display = 'none';\r\n      // 反馈页：顶部居中 Logo（透明底头像）+ 一句话 + 底部居中一排圆形小图标（抖音），为后续 GitHub 等图标预留扩展位\r\n      pane.innerHTML = '<div style=\"display:flex;flex-direction:column;min-height:200px;align-items:center\">' +\r\n        '<div style=\"flex:1\"></div>' +\r\n        '<img src=\"/__wb_logo__\" alt=\"\" style=\"width:72px;height:72px;object-fit:contain;align-self:center;border-radius:50%;filter:drop-shadow(0 4px 10px rgba(0,0,0,.25))\">' +\r\n        '<div style=\"text-align:center;font-size:14px;line-height:1.7;color:var(--text,#e8ecf5);margin-top:16px\">' +\r\n          t('此软件完全免费开源，如有问题及时反馈', 'This software is completely free and open source. Please report any issues.') +\r\n        '</div>' +\r\n        '<div id=\"fbLinks\" style=\"display:flex;justify-content:center;align-items:center;gap:18px;padding:18px 0 6px\">' +\r\n          '<img id=\"fbDouyin\" src=\"/__wb_douyin_icon__\" alt=\"\" title=\"' + t('抖音主页', 'Douyin') + '\" ' +\r\n            'style=\"width:32px;height:32px;cursor:pointer;border-radius:50%;transition:transform .2s\">' +\r\n          '<img id=\"fbGithub\" src=\"/__wb_github_icon__\" alt=\"\" title=\"' + t('开源仓库（GitHub）', 'GitHub repo') + '\" ' +\r\n            'style=\"width:32px;height:32px;cursor:pointer;border-radius:50%;transition:transform .2s\">' +\r\n        '</div>' +\r\n        '<div style=\"flex:1\"></div>' +\r\n      '</div>';\r\n      pane.querySelector('#fbDouyin').onclick = function () {\r\n        fetch('/__wb_open_douyin__').catch(function () {});\r\n        toast(t('正在打开抖音主页…', 'Opening Douyin profile…'));\r\n      };\r\n      pane.querySelector('#fbDouyin').addEventListener('mouseenter', function () {\r\n        this.style.transform = 'scale(1.15)';\r\n      });\r\n      pane.querySelector('#fbDouyin').addEventListener('mouseleave', function () {\r\n        this.style.transform = 'scale(1)';\r\n      });\r\n      pane.querySelector('#fbGithub').onclick = function () {\r\n        fetch('/__wb_open_github__').catch(function () {});\r\n        toast(t('正在打开开源仓库…', 'Opening GitHub repo…'));\r\n      };\r\n      pane.querySelector('#fbGithub').addEventListener('mouseenter', function () {\r\n        this.style.transform = 'scale(1.15)';\r\n      });\r\n      pane.querySelector('#fbGithub').addEventListener('mouseleave', function () {\r\n        this.style.transform = 'scale(1)';\r\n      });\r\n    }\r\n  };\r\n  window.backSetMenu = function () {\r\n    mask.querySelector('#setPane').innerHTML = '';\r\n    mask.querySelector('#setMenu').style.display = 'flex';\r\n  };\r\n}\r\n\r\n// 切换签到模式：写入壳配置；自动模式会让主进程创建托盘图标（关闭窗口→后台常驻）\r\nfunction setCheckinMode(mode) {\r\n  fetch('/__wb_shell_config__', { method: 'POST', headers: { 'Content-Type': 'application/json' },\r\n    body: JSON.stringify({ checkinMode: mode }) })\r\n    .then(function (r) { return r.json(); })\r\n    .then(function (d) {\r\n      if (!d || !d.ok) throw new Error('保存失败');\r\n      state.shellCfg = d.config;\r\n      toast(mode === 'auto' ? '已开启自动每日签到（关闭窗口将最小化到托盘后台运行）' : '已切换为手动签到模式');\r\n      // 刷新设置弹窗里的选中态与说明文字\r\n      var sw = document.getElementById('modeSwitch');\r\n      if (sw) {\r\n        sw.querySelectorAll('button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-mode') === mode); });\r\n        var note = document.getElementById('modeNote');\r\n        if (note) note.textContent = mode === 'auto'\r\n          ? '已开启自动签到：关闭窗口时应用会最小化到任务栏托盘（右下角）继续后台运行，每天自动签到照常执行；首次关闭会弹窗提示。'\r\n          : '手动模式（默认）：关闭应用即完全退出，签到由你在签到中心点「立即签到全部」完成。';\r\n      }\r\n      if (state.view === 'checkin') render('checkin');\r\n    })\r\n    .catch(function (e) { toast('签到模式切换失败：' + e.message, true); });\r\n}\r\n\r\nfunction winCtl(action) {\r\n  if (window.wbShell && window.wbShell.winCtl) window.wbShell.winCtl(action);\r\n}\r\n\r\nfunction randomPartitionKey() {\r\n  return (Date.now().toString(36) + Math.random().toString(36).slice(2)).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24);\r\n}\r\n\r\nfunction toast(msg, err) {\r\n  var t = $('#toast');\r\n  t.innerHTML = (err ? ICONS.warn : ICONS.check) + '<span></span>';\r\n  t.querySelector('span').textContent = msg;\r\n  t.classList.toggle('err', !!err);\r\n  t.classList.add('show');\r\n  clearTimeout(t._h);\r\n  t._h = setTimeout(function () { t.classList.remove('show'); }, 2600);\r\n}\r\n\r\nfunction api(path, options) {\r\n  var ctl = new AbortController();\r\n  var timer = setTimeout(function () { ctl.abort(); }, 12000);\r\n  var opt = Object.assign({ signal: ctl.signal }, options || {});\r\n  return fetch('/shell-api' + path, opt).then(function (r) {\r\n    clearTimeout(timer);\r\n    if (!r.ok) throw new Error('HTTP ' + r.status);\r\n    return r.json();\r\n  }).catch(function (e) { clearTimeout(timer); throw e; });\r\n}\r\n\r\nfunction trigger(path) {\r\n  var i = new Image();\r\n  i.src = '/' + path + '?t=' + Date.now();\r\n}\r\n\r\nfunction esc(s) {\r\n  return String(s == null ? '' : s).replace(/[&<>\"']/g, function (c) {\r\n    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '\"': '&quot;', \"'\": '&#39;' }[c];\r\n  });\r\n}\r\n\r\n/* ---------- 多语言（中文 / English） ---------- */\r\nfunction getLang() { try { return localStorage.getItem('wb-lang') || 'zh'; } catch (e) { return 'zh'; } }\r\n// t('中文', 'English')：按当前语言返回对应文案\r\nfunction t(zh, en) { return (getLang() === 'en' && en != null) ? en : zh; }\r\nfunction setLang(l) {\r\n  try { localStorage.setItem('wb-lang', l); } catch (e) {}\r\n  applyLangChrome();\r\n  render(state.view);\r\n  toast(l === 'en' ? 'Switched to English' : '已切换为中文');\r\n}\r\n// 静态外壳（侧边栏/侧底栏）的文字随语言切换\r\nfunction applyLangChrome() {\r\n  var en = getLang() === 'en';\r\n  var map = { overview: t('总览', 'Overview'), accounts: t('账号管理', 'Accounts'), credits: t('积分明细', 'Points Detail'), checkin: t('签到中心', 'Check-in'), login: t('扫码登录', 'QR Login') };\r\n  document.querySelectorAll('.nav-item').forEach(function (n) {\r\n    var v = n.getAttribute('data-view');\r\n    var txt = map[v];\r\n    if (!txt) return;\r\n    // 只替换文本节点（保留 svg 图标与徽标）\r\n    var nodes = Array.prototype.filter.call(n.childNodes, function (x) { return x.nodeType === 3 && x.textContent.trim(); });\r\n    if (nodes.length) nodes[0].textContent = txt;\r\n    else n.appendChild(document.createTextNode(txt));\r\n  });\r\n  var labels = document.querySelectorAll('.nav-label');\r\n  if (labels[0]) labels[0].textContent = t('工作区', 'Workspace');\r\n  if (labels[1]) labels[1].textContent = t('账户', 'Account');\r\n  var ver = document.querySelector('.side-foot .version');\r\n  if (ver) ver.textContent = en ? 'DESKTOP v3.0 · Same data source' : 'DESKTOP v3.0 · 数据同源';\r\n}\r\n\r\nfunction avatarClass(name) {\r\n  var n = String(name || '');\r\n  if (/ddec/i.test(n)) return 'v2';\r\n  if (/62b0/i.test(n)) return '';\r\n  return 'v3';\r\n}\r\n\r\nfunction initials(name) {\r\n  var n = String(name || '?');\r\n  var m = n.match(/([0-9a-fA-F]{4,})/);\r\n  if (m) return m[1].slice(0, 4).toUpperCase();\r\n  return n.slice(0, 2).toUpperCase();\r\n}\r\n\r\nfunction fmtClock(ts) {\r\n  if (!ts) return '—';\r\n  var d = new Date(ts);\r\n  return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);\r\n}\r\n\r\nfunction greet() {\r\n  var h = new Date().getHours();\r\n  if (h < 6) return '夜深了';\r\n  if (h < 11) return '早上好';\r\n  if (h < 14) return '中午好';\r\n  if (h < 18) return '下午好';\r\n  return '晚上好';\r\n}\r\n\r\nfunction setClock() {\r\n  var d = new Date();\r\n  var t = $('#clockTime'), dt = $('#clockDate');\r\n  if (t) t.textContent = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);\r\n  if (dt) dt.textContent = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) + ' · ' + ['周日','周一','周二','周三','周四','周五','周六'][d.getDay()];\r\n}\r\n\r\n/* ---------- 页面渲染 ---------- */\r\nvar meta = {\r\n  overview: [t('总览', 'Overview'), t('工作台首页', 'Dashboard home')],\r\n  accounts: [t('账号管理', 'Accounts'), t('绑定账号与凭据状态', 'Bound accounts & credentials')],\r\n  credits: [t('积分明细', 'Points Detail'), t('余额·消耗·临期明细', 'Balance · Usage · Expiring')],\r\n  checkin: [t('签到中心', 'Check-in'), t('签到状态与自动计划', 'Status & auto plan')],\r\n  login: [t('扫码登录', 'QR Login'), t('在应用内完成账号登录', 'Sign in inside the app')]\r\n};\r\n\r\nfunction render(view) {\r\n  if (!meta[view]) view = 'overview';\r\n  state.view = view;\r\n  applyLangChrome();\r\n  // 离开扫码登录页时卸载内嵌浏览器视图（WebContentsView 是覆盖层，需手动摘除）\r\n  if (view !== 'login' && window.wbShell && window.wbShell.detachLoginView) window.wbShell.detachLoginView();\r\n  $$('.nav-item').forEach(function (n) { n.classList.toggle('active', n.dataset.view === view); });\r\n  $('#crumbTitle').textContent = meta[view][0];\r\n  $('#crumbSub').textContent = meta[view][1];\r\n  var box = $('#view');\r\n  var htmlOut = '';\r\n  try {\r\n    if (view === 'overview') htmlOut = viewOverview();\r\n    else if (view === 'accounts') htmlOut = viewAccounts();\r\n    else if (view === 'credits') htmlOut = viewCredits();\r\n    else if (view === 'checkin') htmlOut = viewCheckin();\r\n    else if (view === 'login') htmlOut = viewLogin();\r\n    window.__lastRender = { view: view, htmlLen: htmlOut.length, metaKeys: Object.keys(meta) };\r\n    box.innerHTML = htmlOut;\r\n  } catch (e) {\r\n    box.innerHTML = '<div class=\"card\"><div class=\"h2\">渲染出错</div><pre style=\"color:var(--red);font-size:12px;margin-top:8px;white-space:pre-wrap\">' + String(e && e.stack || e) + '</pre></div>';\r\n    window.__renderError = String(e && e.stack || e);\r\n  }\r\n  box.scrollTop = 0;\r\n  if (view === 'login') setupLoginView();\r\n  return htmlOut;\r\n}\r\n\r\n// 今日消耗：官方明细优先（/__wb_usage__），取不到的账号回退本地基线估算\r\nfunction todayUsedMerged() {\r\n  var off = {};\r\n  ((state.usage && state.usage.rows) || []).forEach(function (r) { off[r.uid] = r; });\r\n  var rows = (state.points && state.points.rows) || [];\r\n  var sum = 0, officialN = 0;\r\n  rows.forEach(function (r) {\r\n    var o = off[r.uid];\r\n    if (o && o.todayCredits != null && !o.error) { sum += o.todayCredits; officialN++; }\r\n    else sum += r.todayUsed || 0;\r\n  });\r\n  return { v: Math.round(sum * 100) / 100, officialN: officialN, total: rows.length };\r\n}\r\n\r\n// Apple Watch 活动环风格仪表盘：每个账号一条独立彩色光弧（同心多环），\r\n// 用量多的弧长、用量少的弧短。rings: [{frac: 0~1, color}]\r\nvar GAUGE_PALETTE = ['#fbbf24', '#22d3ee', '#34d399', '#a78bfa', '#fb7185', '#60a5fa',\r\n                     '#f472b6', '#4ade80', '#38bdf8', '#c084fc', '#fb923c', '#2dd4bf'];\r\nfunction gaugeRings(valStr, label, legendHtml, rings, glowColor) {\r\n  var R0 = 52, STEP = 7.5;\r\n  var arcs = '';\r\n  rings.slice(0, 8).forEach(function (rg, idx) {\r\n    var r = R0 - idx * STEP;\r\n    if (r < 6) return;\r\n    var C = 2 * Math.PI * r;\r\n    var f = Math.max(0.015, Math.min(1, rg.frac || 0));\r\n    arcs += '<circle class=\"g-track\" cx=\"60\" cy=\"60\" r=\"' + r.toFixed(1) + '\"/>' +\r\n      '<circle class=\"g-arc\" cx=\"60\" cy=\"60\" r=\"' + r.toFixed(1) + '\" stroke=\"' + rg.color + '\" stroke-dasharray=\"' + C.toFixed(1) + '\" stroke-dashoffset=\"' + (C * (1 - f)).toFixed(1) + '\"/>';\r\n  });\r\n  return '<div class=\"gauge\">' +\r\n    '<svg viewBox=\"0 0 120 120\">' + arcs + '</svg>' +\r\n    '<div class=\"g-mid\"><div class=\"g-val\" style=\"color:' + glowColor + '\">' + valStr + '</div><div class=\"g-label\">' + esc(label) + '</div></div>' +\r\n    (legendHtml ? '<div class=\"g-legend\">' + legendHtml + '</div>' : '') +\r\n    '</div>';\r\n}\r\nfunction gaugeLegend(items) {\r\n  // items: [{name}] → 彩点图例（最多 8 个，多余的折叠为\"等 N 个\"）\r\n  var shown = items.slice(0, 8);\r\n  var extra = items.length - shown.length;\r\n  var html = shown.map(function (p, i) {\r\n    return '<span class=\"lg-item\"><i style=\"background:' + GAUGE_PALETTE[i % GAUGE_PALETTE.length] + '\"></i>' + esc(p.name || ('账号' + (i + 1))) + '</span>';\r\n  }).join('');\r\n  if (extra > 0) html += '<span class=\"lg-item lg-more\">等 ' + extra + ' 个</span>';\r\n  return html;\r\n}\r\n\r\nfunction viewOverview() {\r\n  var s = state.stats || {}, a = state.accounts || {}, b = state.balances || {};\r\n  var accts = acctList();\r\n  var checked = accts.filter(function (x) { return x.checked; }).length;\r\n  var rate = accts.length ? Math.round(checked / accts.length * 100) : 0;\r\n  var circ = 2 * Math.PI * 46;\r\n  var offset = circ * (1 - rate / 100);\r\n  var total = s.total || 0, today = s.today || 0;\r\n  var bestStreak = accts.reduce(function (m, x) { return Math.max(m, x.streak || 0); }, 0);\r\n  var html = '';\r\n\r\n  // 版本更新提示：有新版时在顶部显示提示条\r\n  if (state.updateInfo) {\r\n    var ui = state.updateInfo;\r\n    html += '<div style=\"display:flex;align-items:center;gap:10px;padding:10px 16px;margin-bottom:12px;' +\r\n      'border-radius:10px;background:linear-gradient(120deg,#1e3a5f,#2d5a8f);border:1px solid rgba(91,140,255,.3)\">' +\r\n      '<svg width=\"18\" height=\"18\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"#7db4ff\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\" style=\"flex-shrink:0\"><path d=\"M21 12a9 9 0 1 1-3-6.7L21 8\"/><path d=\"M21 3v5h-5\"/></svg>' +\r\n      '<div style=\"flex:1;font-size:13px;color:#eaf1ff\">' +\r\n        t('发现新版本 ', 'New version available: ') + '<b>' + esc(ui.version || '') + '</b>' +\r\n        (ui.note ? ' · ' + esc(ui.note) : '') +\r\n      '</div>' +\r\n      '<button class=\"btn btn-primary btn-sm\" onclick=\"openUpdateUrl()\">' + t('查看更新', 'View Update') + '</button>' +\r\n      '<button class=\"btn btn-ghost btn-sm\" onclick=\"dismissUpdate()\" style=\"color:#aab8d8\">✕</button>' +\r\n    '</div>';\r\n  }\r\n\r\n  // 开屏刷新中：数据还没拉回来时显示\"正在同步数据\"进度条\r\n  if (state.refreshing) {\r\n    html += '<div class=\"refresh-bar\"><div class=\"rb-track\"><div class=\"rb-fill\"></div></div>' +\r\n      '<span class=\"rb-txt\">' + ICONS.refresh + ' ' + t('正在同步数据…', 'Syncing data…') + '</span></div>';\r\n  }\r\n\r\n  // 积分大仪表盘：Apple Watch 风格双仪表——可用积分 / 今日消耗，每账号一条彩色光弧\r\n  var t3 = (state.points && state.points.totals) || {};\r\n  var remainV = Math.round(t3.remain || 0);\r\n  var tu = todayUsedMerged();\r\n  var todayUsedV = tu.v;\r\n  // 按账号拆环：官方明细优先，取不到的账号用本地基线估算\r\n  var offMap = {};\r\n  ((state.usage && state.usage.rows) || []).forEach(function (r) { offMap[r.uid] = r; });\r\n  var per = ((state.points && state.points.rows) || []).map(function (r, i) {\r\n    var o = offMap[r.uid];\r\n    var tdy = (o && o.todayCredits != null && !o.error) ? o.todayCredits : (r.todayUsed || 0);\r\n    return { name: r.displayName || r.name || ('账号' + (i + 1)), remain: r.remain || 0, today: tdy };\r\n  });\r\n  if (!per.length && remainV) per = [{ name: '积分', remain: remainV, today: todayUsedV }];\r\n  var maxRemain = Math.max.apply(null, per.map(function (p) { return p.remain; }).concat([1]));\r\n  var maxToday = Math.max.apply(null, per.map(function (p) { return p.today; }).concat([50]));\r\n  var remainRings = per.map(function (p, i) { return { frac: p.remain / maxRemain, color: GAUGE_PALETTE[i % GAUGE_PALETTE.length] }; });\r\n  var todayRings = per.map(function (p, i) { return { frac: p.today / maxToday, color: GAUGE_PALETTE[i % GAUGE_PALETTE.length] }; });\r\n  var lg = gaugeLegend(per);\r\n  html += '<div class=\"dash\"><div class=\"dash-grid gauge2\">' +\r\n    gaugeRings(remainV.toLocaleString() + '<small>' + t('分', 'pts') + '</small>', t('可用积分', 'Available Points'), lg, remainRings, '#fcd34d') +\r\n    gaugeRings((Math.round(todayUsedV * 100) / 100).toLocaleString() + '<small>' + t('分', 'pts') + '</small>', t('今日消耗', 'Used Today'), lg, todayRings, '#5eead4') +\r\n    '</div>' +\r\n    '<div class=\"dash-foot\"><span>' + t('环上每条光弧代表一个账号：用量多弧长、用量少弧短', 'Each arc is one account: longer arc = more points') + '</span>' +\r\n    '<button class=\"btn btn-ghost btn-sm\" onclick=\"doRefreshPoints()\">' + ICONS.refresh + ' ' + t('刷新积分', 'Refresh') + '</button></div></div>';\r\n\r\n  html += '<div class=\"hero\"><div class=\"hero-in\"><div class=\"hero-txt\">' +\r\n    '<div class=\"hero-badge\">' + ICONS.shield + ' 本地运行 · 数据不出机</div>' +\r\n    '<h1>' + greet() + '，<span>工作台已就绪</span></h1>' +\r\n    '<p>当前绑定 <b>' + (s.bound || a.count || 0) + '</b> 个账号，今日已获得 <b>' + today + '</b> 积分。' +\r\n    '一键签到会在后台静默执行，无需打开任何网页。</p>' +\r\n    '<div class=\"hero-actions\">' +\r\n      '<button class=\"btn btn-primary\" onclick=\"doCheckin()\">' + ICONS.check + ' 一键签到全部账号</button>' +\r\n      '<button class=\"btn btn-ghost\" onclick=\"render(\\'login\\')\">' + ICONS.qr + ' 扫码登录</button>' +\r\n      '<button class=\"btn btn-ghost\" onclick=\"doRefresh()\">' + ICONS.refresh + ' 刷新数据</button>' +\r\n    '</div></div>' +\r\n    '<div class=\"hero-ring\"><svg viewBox=\"0 0 112 112\">' +\r\n      '<defs><linearGradient id=\"ringGrad\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0%\" stop-color=\"#5b8cff\"/><stop offset=\"100%\" stop-color=\"#9b6bff\"/></linearGradient></defs>' +\r\n      '<circle class=\"ring-bg\" cx=\"56\" cy=\"56\" r=\"46\"/>' +\r\n      '<circle class=\"ring-fg\" cx=\"56\" cy=\"56\" r=\"46\" stroke-dasharray=\"' + circ.toFixed(1) + '\" stroke-dashoffset=\"' + offset.toFixed(1) + '\"/>' +\r\n      '</svg><div class=\"ring-txt\"><b>' + rate + '%</b><span>今日签到</span></div></div>' +\r\n    '</div></div>';\r\n  html += statusBoxHtml();\r\n\r\n  html += '<div class=\"section\"><div class=\"grid g4\">' +\r\n    statCard(t('总消耗量', 'Total Used'), Math.round(t3.used || 0).toLocaleString(), t('分', 'pts'), 'coin gold', t('各账号历史消耗合计', 'All-time usage')) +\r\n    statCard(t('今日获得', 'Earned Today'), today.toLocaleString(), t('分', 'pts'), 'check green', t('今日已签到 ' + checked + '/' + accts.length + ' 个', 'Checked in ' + checked + '/' + accts.length)) +\r\n    statCard(t('累计签到', 'Total Check-in'), (s.total || 0).toLocaleString(), t('分', 'pts'), 'users blue', t('各账号累计签到积分', 'All accounts total')) +\r\n    statCard(t('最长连续', 'Best Streak'), bestStreak, t('天', 'd'), 'fire purple', t('坚持签到中', 'Keep it up')) +\r\n  '</div></div>';\r\n\r\n  html += '<div class=\"section\"><div class=\"section-head\"><div class=\"h2\"><span class=\"bar\"></span>账号概览</div>' +\r\n    '<span class=\"more\" onclick=\"render(\\'accounts\\')\">查看全部 ' + ICONS.arrow + '</span></div>';\r\n  html += accts.length ? '<div class=\"acct-grid\">' + accts.map(accountCard).join('') + '</div>' : emptyBox('暂无绑定账号，点击上方「扫码登录」添加');\r\n  html += '</div>';\r\n\r\n  html += '<div class=\"section\"><div class=\"grid g2\">' +\r\n    '<div class=\"card\"><div class=\"section-head\" style=\"margin-bottom:8px\"><div class=\"h2\"><span class=\"bar\"></span>' + t('运行计划', 'Run Plan') + '</div></div>' +\r\n      '<div class=\"list-row\"><span class=\"lbl\">' + t('下次自动签到', 'Next auto check-in') + '</span><span class=\"val\">' + esc((s.next_auto || {}).text || '—') + '</span></div>' +\r\n      '<div class=\"list-row\"><span class=\"lbl\">' + t('数据更新时间', 'Data updated at') + '</span><span class=\"val\">' + esc((s.updated_at || '').slice(11, 16) || '—') + '</span></div>' +\r\n      '<div class=\"list-row\"><span class=\"lbl\">' + t('引擎状态', 'Engine') + '</span><span class=\"val\" style=\"color:var(--green)\">' + t('运行中', 'Running') + '</span></div>' +\r\n      '<div class=\"list-row\"><span class=\"lbl\">' + t('数据目录', 'Data directory') + '</span><span class=\"val\" style=\"font-size:10.5px;color:var(--muted)\">' + esc(a.directory || '—') + '</span></div>' +\r\n    '</div></div></div>';\r\n  return html;\r\n}\r\n\r\nfunction statCard(label, val, unit, icon, foot) {\r\n  var color = icon.split(' ')[1] || 'blue';\r\n  return '<div class=\"stat\"><div class=\"stat-top\"><span class=\"stat-label\">' + esc(label) + '</span>' +\r\n    '<span class=\"stat-icon ' + color + '\">' + ICONS[color === 'gold' ? 'coin' : color === 'green' ? 'check' : color === 'purple' ? 'fire' : 'users'] + '</span></div>' +\r\n    '<div class=\"stat-val\">' + esc(val) + '<small>' + esc(unit) + '</small></div>' +\r\n    '<div class=\"stat-foot\">' + esc(foot) + '</div></div>';\r\n}\r\n\r\n// 按 uid 前缀合并本地 meta（头像/昵称/备注）：签到中心、积分钱包、账号管理统一用它，\r\n// 保证识别到的头像和名称在各页面都正常显示\r\nfunction acctMeta(x) {\r\n  var meta = (state.loginAccounts || []).filter(function (a) {\r\n    return String(a.uid || '').indexOf(String(x.uid || '').replace(/…$/, '')) === 0;\r\n  })[0] || {};\r\n  var name = meta.custom_name && meta.name ? meta.name : (meta.nickname || x.name || '');\r\n  return { meta: meta, avatar: meta.avatar || '', name: name };\r\n}\r\n\r\nfunction accountCard(x) {\r\n  // 用它判断会导致其它正常账号被误标\"已停用\"。健康只看签到状态/凭据错误码。\r\n  var bad = /AUTH_REJECTED|AUTH_ERROR|INVALID|EXPIRED|NO_CRED|MISSING/i.test(x.status || '') ||\r\n            /AUTH_REJECTED|AUTH_ERROR/i.test(x.report || '');\r\n  var ok = !bad;\r\n  var status = ok ? '正常' : (/AUTH_REJECTED/i.test(x.status || '') ? '凭据失效' : '异常');\r\n  var cls = ok ? 'ok' : 'bad';\r\n  var m = acctMeta(x);\r\n  var av = m.avatar;\r\n  var avHtml = av ? '<img class=\"avatar-img\" src=\"' + esc(av) + '\" alt=\"\">' : esc(initials(m.name));\r\n  var note = m.meta.custom_name && m.meta.name && m.meta.name !== x.name ? ' <span class=\"acct-note\">备注：' + esc(m.meta.name) + '</span>' : '';\r\n  var bal = (state.balances && state.balances.rows || []).filter(function (r) {\r\n    return String(r.uid || '').indexOf(String(x.uid || '').replace(/…$/, '')) === 0;\r\n  })[0] || {};\r\n  var pr = pointRow(x);\r\n  return '<div class=\"acct ' + (ok ? '' : 'inactive') + '\">' +\r\n    '<div class=\"acct-head\"><div class=\"avatar ' + avatarClass(x.name) + '\">' + avHtml + '</div>' +\r\n      '<div><div class=\"acct-name\">' + esc(m.name) + note +\r\n        '<button class=\"rename-btn\" onclick=\"renameAccount(\\'' + esc(x.uid) + '\\')\" title=\"自定义名称\">改名</button>' +\r\n        '<button class=\"del-btn\" onclick=\"deleteAccount(\\'' + esc(x.uid) + '\\')\" title=\"删除账号\">删除</button></div>' +\r\n        '<div class=\"acct-uid\">UID ' + esc(x.uid) + '</div></div>' +\r\n      '<span class=\"status-tag ' + cls + '\"><span class=\"dot ' + (ok ? 'ok' : 'bad') + '\"></span>' + status + '</span></div>' +\r\n    '<div class=\"acct-metrics\">' +\r\n      '<div><div class=\"metric-label\">累计积分</div><div class=\"metric-val gold\">' + (x.total || 0).toLocaleString() + '</div></div>' +\r\n      '<div><div class=\"metric-label\">今日积分</div><div class=\"metric-val green\">+' + (x.today || 0) + '</div></div>' +\r\n      '<div><div class=\"metric-label\">现有积分</div><div class=\"metric-val gold\">' + (bal.balance != null ? Math.round(bal.balance).toLocaleString() : '—') + '</div></div>' +\r\n      '<div><div class=\"metric-label\">今日消耗</div><div class=\"metric-val\" style=\"color:var(--red)\">' + (pr ? pr.todayUsed : 0) + '</div></div>' +\r\n      '<div><div class=\"metric-label\">连续签到</div><div class=\"metric-val blue\">' + (x.streak || 0) + ' 天</div></div>' +\r\n    '</div>' +\r\n    (x.report ? '<div class=\"acct-report\">' + esc(x.report) + '</div>' : '') +\r\n  '</div>';\r\n}\r\n\r\n// 积分详情行：按 uid 前缀双向匹配（引擎侧与本地侧都可能是完整或截断 uid）\r\nfunction pointRow(x) {\r\n  return ((state.points && state.points.rows) || []).filter(function (r) {\r\n    var a = String(r.uid || ''), b = String(x.uid || '').replace(/…$/, '');\r\n    if (!a || !b) return false;\r\n    return a.indexOf(b) === 0 || b.indexOf(a) === 0;\r\n  })[0] || null;\r\n}\r\n\r\nfunction expiryBlock(rows) {\r\n  if (!rows || !rows.length) return emptyBox('暂无积分数据');\r\n  var out = '';\r\n  rows.forEach(function (r) {\r\n    var ex = (r.packages || []).filter(function (p) { return p.code === '__EXPIRY__'; })[0];\r\n    if (!ex || !ex.expiry_items || !ex.expiry_items.length) return;\r\n    var items = ex.expiry_items.slice().sort(function (a, b) { return (a.days || 999) - (b.days || 999); }).slice(0, 5);\r\n    out += '<div style=\"font-size:11.5px;color:var(--muted);margin:4px 0 3px\"><b style=\"color:var(--text)\">' + esc(r.name) + '</b> · 共 ' + ex.expiry_items.length + ' 批待到期</div>';\r\n    items.forEach(function (it) {\r\n      var soon = (it.days || 99) <= 7;\r\n      out += '<div class=\"expiry-item\"><span class=\"amt\">' + Math.round(it.remain || 0) + ' 分</span>' +\r\n        '<span class=\"when\">' + esc(String(it.end || '').slice(5, 16)) + '</span>' +\r\n        '<span class=\"days\" style=\"' + (soon ? 'color:var(--red)' : '') + '\">' + (it.days || '—') + ' 天后</span></div>';\r\n    });\r\n  });\r\n  return out || '<div class=\"alert info\">' + ICONS.shield + '<span>当前没有即将到期的积分批次。</span></div>';\r\n}\r\n\r\nfunction emptyBox(msg) {\r\n  return '<div class=\"empty\">' + ICONS.inbox + '<div>' + esc(msg) + '</div></div>';\r\n}\r\n\r\n// 账号列表：优先引擎数据；引擎接口失败/为空（如某个坏账号导致整体报错）时，\r\n// 用本地注册表 /__wb_accounts_raw__ 数据兜底渲染，保证单个坏账号不再拖垮整个界面\r\nfunction acctList() {\r\n  var eng = (state.accounts && state.accounts.accounts) || [];\r\n  // uid 归一化（完整 uuid / 短 hex 统一取前 8 位）：保证引擎列表与签到数据稳定匹配，\r\n  // 不会因任一侧 uid 格式差异导致签到天数显示为 0\r\n  function uid8(u) {\r\n    var s = String(u || '').toLowerCase().replace(/…$/, '');\r\n    var m = s.match(/^([0-9a-f]{8,})/);\r\n    return m ? m[1].slice(0, 8) : s.slice(0, 8);\r\n  }\r\n  // 合并签到数据（state.stats.accounts 有 checked/streak/total/today）\r\n  var statMap = {};\r\n  ((state.stats && state.stats.accounts) || []).forEach(function (x) {\r\n    statMap[uid8(x.uid)] = x;\r\n  });\r\n  if (eng.length) {\r\n    return eng.map(function (a) {\r\n      var s = statMap[uid8(a.uid)] || {};\r\n      return {\r\n        name: a.name, uid: a.uid,\r\n        credential_exists: a.credential_exists,\r\n        last_result: a.last_result, expires_at: a.expires_at,\r\n        last_run_at: a.last_run_at, active: a.active, status: a.status, report: a.report,\r\n        total: s.total || 0, today: s.today || 0, streak: s.streak || 0,\r\n        checked: s.checked || false, checked_at: s.checked_at || ''\r\n      };\r\n    });\r\n  }\r\n  // 引擎列表为空/失败：用签到数据本身渲染（保底展示签到天数，不因引擎抖动清零）\r\n  var statList = ((state.stats && state.stats.accounts) || []);\r\n  if (statList.length) {\r\n    return statList.map(function (x) {\r\n      return {\r\n        name: x.name || ('账号 ' + uid8(x.uid)), uid: x.uid, credential_exists: true,\r\n        last_result: x.last_result || '', expires_at: '', last_run_at: x.checked_at || '',\r\n        active: false, status: x.status || '', report: x.report || '',\r\n        total: x.total || 0, today: x.today || 0, streak: x.streak || 0,\r\n        checked: !!x.checked, checked_at: x.checked_at || ''\r\n      };\r\n    });\r\n  }\r\n  return (state.loginAccounts || []).map(function (m) {\r\n    return { name: m.name || m.nickname || '账号', uid: m.uid, credential_exists: true,\r\n      last_result: '', expires_at: '', last_run_at: '', active: false, status: '', report: '',\r\n      total: 0, today: 0, streak: 0, checked: false };\r\n  });\r\n}\r\n\r\nfunction viewAccounts() {\r\n  var a = state.accounts || {}, s = state.stats || {};\r\n  var list = acctList();\r\n  var html = '';\r\n  html += '<div class=\"section\"><div class=\"section-head\"><div class=\"h2\"><span class=\"bar\"></span>已绑定账号 <span style=\"color:var(--muted);font-weight:400;font-size:12px\">(' + list.length + ')</span></div>' +\r\n    '<span class=\"more\" onclick=\"loadData(\\'accounts\\')\">' + ICONS.refresh + ' 刷新</span></div>';\r\n  html += list.length ? '<div class=\"acct-grid\">' + list.map(function (r, i) {\r\n    // active 表示\"引擎当前正在使用的账号\"，不是健康状态；健康只看凭据存在与最近结果\r\n    var badResult = /AUTH_REJECTED|AUTH_ERROR|INVALID|EXPIRED|NO_CRED|MISSING/i.test(r.last_result || '');\r\n    var ok = r.credential_exists !== false && !badResult;\r\n    var meta = (state.loginAccounts || []).filter(function (a) { return String(a.uid || '').indexOf(String(r.uid || '').replace(/…$/, '')) === 0; })[0] || {};\r\n    var av = meta.avatar || '';\r\n    var avHtml = av ? '<img class=\"avatar-img\" src=\"' + esc(av) + '\" alt=\"\">' : esc(initials(r.name));\r\n    var note = meta.custom_name && meta.name && meta.name !== r.name ? ' <span class=\"acct-note\">备注：' + esc(meta.name) + '</span>' : '';\r\n    return '<div class=\"acct ' + (ok ? '' : 'inactive') + '\">' +\r\n      '<div class=\"acct-head\"><div class=\"avatar ' + (i % 2 ? 'v2' : '') + '\">' + avHtml + '</div>' +\r\n        '<div><div class=\"acct-name\">' + esc(r.name) + note +\r\n          '<button class=\"rename-btn\" onclick=\"renameAccount(\\'' + esc(r.uid) + '\\')\" title=\"自定义名称\">改名</button>' +\r\n          '<button class=\"del-btn\" onclick=\"deleteAccount(\\'' + esc(r.uid) + '\\')\" title=\"删除账号\">删除</button></div>' +\r\n          '<div class=\"acct-uid\">UID ' + esc(r.uid) + '</div></div>' +\r\n        '<span class=\"status-tag ' + (ok ? 'ok' : 'bad') + '\"><span class=\"dot ' + (ok ? 'ok' : 'bad') + '\"></span>' + (ok ? '正常' : '异常') + '</span></div>' +\r\n      '<div class=\"acct-metrics\">' +\r\n        '<div><div class=\"metric-label\">凭据</div><div class=\"metric-val\" style=\"font-size:12px\">' + (r.credential_exists === false ? '缺失' : '有效') + '</div></div>' +\r\n        '<div><div class=\"metric-label\">最近签到</div><div class=\"metric-val\" style=\"font-size:12px\">' + esc(r.last_result || '—') + '</div></div>' +\r\n      '</div>' +\r\n      '<div class=\"acct-report\">最近运行：' + esc(String(r.last_run_at || '—').slice(0, 16).replace('T', ' ')) + '</div>' +\r\n    '</div>';\r\n  }).join('') : emptyBox('暂无绑定账号');\r\n  html += '<div class=\"add-acct-box\" onclick=\"render(\\'login\\')\" title=\"前往扫码登录\">' +\r\n    '<div class=\"add-plus\">+</div>' +\r\n    '<div><div class=\"add-text\">添加账号</div><div class=\"add-sub\">点击前往扫码登录，扫码后自动入库</div></div>' +\r\n    '</div>';\r\n  html += '</div>';\r\n  return html;\r\n}\r\n\r\nfunction viewCredits() {\r\n  var p = state.points || {};\r\n  var rows = (p.rows && p.rows.length ? p.rows : (state.balances && state.balances.rows || []).map(function (r) {\r\n    var used = (r.total || 0) - (r.balance || 0);\r\n    return { uid: r.uid, name: r.name, displayName: acctMeta(r).name, avatar: acctMeta(r).avatar,\r\n      plan: r.plan, status: r.status, remain: r.balance, totalGained: r.total, usedTotal: Math.round(used), todayUsed: 0, expiringSoon: [] };\r\n  }));\r\n  var tot = p.totals || {};\r\n  var tu = todayUsedMerged();\r\n  var usageRows = {};\r\n  ((state.usage && state.usage.rows) || []).forEach(function (r) { usageRows[r.uid] = r; });\r\n  // 引擎余额原始数据（提取过期信息）\r\n  var balRows = (state.balances && state.balances.rows) || [];\r\n  var html = '';\r\n  html += '<div class=\"section\"><div class=\"grid g4\">' +\r\n    statCard(t('剩余积分', 'Remaining'), Math.round(tot.remain || 0).toLocaleString(), t('分', 'pts'), 'coin gold', t('汇总 ' + rows.length + ' 个账号实时余额', 'Live balance of ' + rows.length + ' accounts')) +\r\n    statCard(t('积分总额', 'Total Earned'), Math.round(tot.gained || 0).toLocaleString(), t('分', 'pts'), 'check green', t('各账号累计获得积分', 'Points earned by all accounts')) +\r\n    statCard(t('今日消耗', 'Used Today'), tu.v.toLocaleString(), t('分', 'pts'), 'fire purple', tu.officialN === tu.total && tu.total > 0 ? t('官方消耗明细 · 精确', 'Official records · exact') : t('官方明细部分可用，含本地估算', 'Official partial, local estimate')) +\r\n    statCard(t('总共消耗', 'Total Used'), Math.round(tot.used || 0).toLocaleString(), t('分', 'pts'), 'users blue', t('各账号历史消耗合计', 'All-time usage')) +\r\n  '</div></div>';\r\n  html += '<div class=\"section\"><div class=\"section-head\"><div class=\"h2\"><span class=\"bar\"></span>' + t('各账号余额与消耗', 'Per-account balance & usage') + '</div>' +\r\n    '<span class=\"more\" onclick=\"doRefreshPoints()\">' + ICONS.refresh + ' ' + t('刷新实时余额', 'Refresh') + '</span></div>';\r\n  html += rows.length ? '<div class=\"grid g2\">' + rows.map(function (r) {\r\n    var pct = r.totalGained ? Math.max(0, Math.min(100, Math.round((r.remain || 0) / r.totalGained * 100))) : 0;\r\n    var u = usageRows[r.uid] || {};\r\n    var hasOfficial = u.records && u.records.length > 0;\r\n    // 近 7 天每日消耗（官方明细优先，无官方时用本地 todayUsed 显示一条）\r\n    var last7 = (u.days || []).slice(-7);\r\n    var max7 = Math.max.apply(null, [1].concat(last7.map(function (x) { return x.credits; })));\r\n    var bars = last7.map(function (x) {\r\n      var h = Math.max(3, Math.round(x.credits / max7 * 42));\r\n      return '<div class=\"d7-col\"><div class=\"d7-bar\" style=\"height:' + h + 'px\"></div><div class=\"d7-lbl\">' + esc(x.date.slice(5)) + '</div></div>';\r\n    }).join('');\r\n    // 过期信息（从引擎余额 packages __EXPIRY__ 提取 ≤10 天）\r\n    var balRow = balRows.filter(function (b) { return String(b.uid || '') === String(r.uid || ''); })[0] || {};\r\n    var exPkg = (balRow.packages || []).filter(function (p) { return p.code === '__EXPIRY__'; })[0];\r\n    var exItems = (exPkg && exPkg.expiry_items || []).filter(function (it) { return (it.days || 999) <= 10; })\r\n      .sort(function (a, b) { return (a.days || 999) - (b.days || 999); });\r\n    var expHtml = exItems.length ? '<div class=\"expiry-block\"><div class=\"exp-title\">' + t('10 天内过期', 'Expiring ≤10d') + '（' + exItems.length + ' 批）</div>' +\r\n      exItems.map(function (it) {\r\n        var soon = (it.days || 99) <= 3;\r\n        return '<div class=\"expiry-item\"><span class=\"amt\">' + Math.round(it.remain || 0) + ' 分</span>' +\r\n          '<span class=\"when\">' + esc(String(it.end || '').slice(5, 16)) + '</span>' +\r\n          '<span class=\"days\" style=\"' + (soon ? 'color:var(--red);font-weight:700' : '') + '\">' + (it.days || '—') + ' 天后</span></div>';\r\n      }).join('') + '</div>' : '';\r\n    // 最近消耗明细（官方数据；无官方时显示本地今日消耗摘要）\r\n    var recHtml = '';\r\n    if (hasOfficial) {\r\n      recHtml = '<div class=\"rec-block\"><div class=\"rec-title\">' + t('最近消耗明细', 'Recent records') + '</div>' +\r\n        u.records.slice(0, 6).map(function (rec) {\r\n          return '<div class=\"usage-item inline\"><span class=\"u-time\">' + esc(rec.time) + '</span>' +\r\n            '<span class=\"u-model\">' + esc(rec.model || rec.client || '—') + '</span>' +\r\n            '<span class=\"u-input\">' + esc((rec.input || '').slice(0, 40)) + '</span>' +\r\n            '<span class=\"u-credit\" style=\"' + (rec.credits > 0 ? 'color:var(--red);font-weight:700' : 'color:var(--dim)') + '\">' + rec.credits + '</span></div>';\r\n        }).join('') + '</div>';\r\n    } else if (r.todayUsed > 0) {\r\n      recHtml = '<div class=\"rec-block\"><div class=\"rec-title\">' + t('今日消耗（本地统计）', 'Today usage (local)') + '</div>' +\r\n        '<div class=\"usage-item\"><span class=\"u-time\">' + t('今日', 'Today') + '</span>' +\r\n        '<span class=\"u-model\">' + t('桌面版引擎', 'Desktop engine') + '</span>' +\r\n        '<span class=\"u-credit\" style=\"color:var(--red);font-weight:700\">' + r.todayUsed + ' 分</span></div></div>';\r\n    }\r\n    return '<div class=\"card card-hover\"><div class=\"acct-head\"><div class=\"avatar ' + avatarClass(r.name) + '\">' +\r\n      (r.avatar ? '<img class=\"avatar-img\" src=\"' + esc(r.avatar) + '\" alt=\"\">' : esc(initials(r.displayName || r.name))) + '</div>' +\r\n      '<div><div class=\"acct-name\">' + esc(r.displayName || r.name) + '</div><div class=\"acct-uid\">' + esc(r.plan || '默认套餐') + ' · ' + esc(r.status || '') + '</div></div>' +\r\n      '<div style=\"margin-left:auto;text-align:right\"><div style=\"font-size:20px;font-weight:750;color:var(--gold)\">' + Math.round(r.remain || 0).toLocaleString() + '</div>' +\r\n      '<div style=\"font-size:10px;color:var(--dim)\">' + t('剩余积分', 'Remaining') + '</div></div></div>' +\r\n      '<div class=\"acct-metrics\">' +\r\n        '<div><div class=\"metric-label\">' + t('积分总额', 'Total Earned') + '</div><div class=\"metric-val gold\">' + (r.totalGained || 0).toLocaleString() + '</div></div>' +\r\n        '<div><div class=\"metric-label\">' + t('今日消耗', 'Used Today') + '</div><div class=\"metric-val\" style=\"color:var(--red)\">' + ((u.todayCredits != null && !u.error) ? u.todayCredits : (r.todayUsed || 0)) + '</div></div>' +\r\n        '<div><div class=\"metric-label\">' + t('总共消耗', 'Total Used') + '</div><div class=\"metric-val blue\">' + (r.usedTotal || 0).toLocaleString() + '</div></div>' +\r\n        '<div><div class=\"metric-label\">' + t('剩余比例', 'Remaining') + '</div><div class=\"metric-val green\">' + pct + '%</div></div>' +\r\n      '</div>' +\r\n      '<div class=\"bar-track\" style=\"margin-top:10px\"><div class=\"bar-fill gold\" style=\"width:' + pct + '%\"></div></div>' +\r\n      (last7.length ? '<div class=\"d7-wrap\"><div class=\"d7-title\">' + t('近 7 天每日消耗', 'Daily usage, last 7 days') + (hasOfficial ? '' : '（本地）') + '</div><div class=\"d7-row\">' + bars + '</div>' +\r\n        (hasOfficial ? '<div style=\"font-size:10px;color:var(--dim);margin-top:4px\">' + t('近 7 天合计 ', 'Last 7 days total ') + '<b style=\"color:var(--red)\">' + last7.reduce(function (s, x) { return s + x.credits; }, 0).toLocaleString() + '</b>' + t(' 分（官方明细）', ' pts (official)') + '</div>'\r\n        : '<div style=\"font-size:10px;color:var(--dim);margin-top:4px\">' + t('官方明细不可用，显示本地统计', 'Official records unavailable, showing local estimate') + '</div>') + '</div>' : '') +\r\n      expHtml + recHtml +\r\n      '</div>';\r\n  }).join('') : emptyBox('暂无积分数据');\r\n  html += '</div></div>';\r\n  return html;\r\n}\r\n\r\n\r\n// ---------- 成长计划活跃状态（与积分签到是两套机制） ----------\r\n// 取某账号的活跃状态：{ok:是否查到, active:今天是否打卡, cards:补登卡张数}\r\nfunction actInfo(uid) {\r\n  var rows = state.activity || [];\r\n  var key = String(uid || '').slice(0, 8);   // 统计里是 8 位短前缀，活跃数据是完整 uuid\r\n  for (var i = 0; i < rows.length; i++) {\r\n    if (String(rows[i].uid || '').slice(0, 8) === key) {\r\n      return { ok: !!rows[i].ok, active: (rows[i].todayScore || 0) > 0, cards: rows[i].cards || 0 };\r\n    }\r\n  }\r\n  return { ok: false, active: false, cards: 0 };\r\n}\r\nfunction loadActivity(cb) {\r\n  // 注意：shell 自有接口不能用 api()（它会加 /shell-api 前缀转发给引擎 → 404）\r\n  fetch('/__wb_activity__').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }).then(function (d) {\r\n    state.activity = (d && d.rows) || [];\r\n    if (cb) cb(state.activity);\r\n  }).catch(function () { state.activity = []; if (cb) cb([]); });\r\n}\r\n// 日常问候语库（每次随机挑一句，只发一条）——自然日常闲聊，参考常见问候语整理\r\nvar DAILY_CHAT_TOPICS = [\r\n  '今天潍坊的天气怎么样？出门要带伞吗？',\r\n  '今天青州多少度？要穿外套吗？',\r\n  '今天济南的天气如何，适合出门吗？',\r\n  '今天北京天气怎么样？',\r\n  '今天上海有雨吗？',\r\n  '我今天的运势怎么样？今天做什么比较顺？',\r\n  '今天适合穿什么颜色的衣服？',\r\n  '中午吃什么好？推荐一个清淡的家常菜做法。',\r\n  '帮我安排今天的三个小任务，每个不超过十分钟。',\r\n  '今天的幸运数字是多少？给我一个。'\r\n];\r\n// 给指定账号随机发一句日常问候：全程后台隐藏窗口操作，不切换视图、不跳转网页对话框。\r\n// 后端在该账号自己的持久分区里完成 首页 →「在线使用 WorkBuddy」→ 对话页发消息，等回复结束再关窗。\r\nfunction sendDailyChat(uid) {\r\n  // 防抖：同一账号正在发送时忽略重复点击，避免多窗口互相挤掉会话\r\n  if (!window.__greetBusy) window.__greetBusy = {};\r\n  if (window.__greetBusy[uid]) { toast(t('该账号正在发送中，请稍候', 'Already sending to this account'), true); return; }\r\n  window.__greetBusy[uid] = true;\r\n  var msg = DAILY_CHAT_TOPICS[Math.floor(Math.random() * DAILY_CHAT_TOPICS.length)];\r\n  toast(t('后台发送中：', 'Sending in background: ') + msg);\r\n  // 后端最多等约 4 分钟（等回复生成完），这里留 260 秒兜底\r\n  var ctl = new AbortController();\r\n  var timer = setTimeout(function () { ctl.abort(); }, 260000);\r\n  fetch('/__wb_send_msg__', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: uid, message: msg }), signal: ctl.signal })\r\n    .then(function (r) { clearTimeout(timer); return r.json(); })\r\n    .then(function (d) {\r\n      if (d && d.ok) { toast(d.msg || t('已发送', 'Sent')); loadActivity(function () { if (state.view === 'checkin') render('checkin'); }); }\r\n      else toast((d && d.msg) || t('发送失败', 'Send failed'), true);\r\n    })\r\n    .catch(function (e) { toast(t('发送失败：', 'Send failed: ') + e.message, true); })\r\n    .finally(function () { window.__greetBusy[uid] = false; });\r\n}\r\n\r\n// 切换问候模式：manual 手动点「打个招呼」；auto 每天定时、只给今日活跃未打卡的账号发\r\nfunction setGreetMode(mode) {\r\n  fetch('/__wb_shell_config__', { method: 'POST', headers: { 'Content-Type': 'application/json' },\r\n    body: JSON.stringify({ greetMode: mode }) })\r\n    .then(function (r) { return r.json(); })\r\n    .then(function (d) {\r\n      if (!d || !d.ok) throw new Error('保存失败');\r\n      state.shellCfg = d.config;\r\n      toast(mode === 'auto'\r\n        ? t('已开启自动问候：每天定时只给未打卡账号发一句，后台静默执行', 'Auto greeting on: daily, one message to accounts not yet checked in')\r\n        : t('已切换为手动问候模式', 'Switched to manual greeting'));\r\n      if (state.view === 'checkin') render('checkin');\r\n    })\r\n    .catch(function (e) { toast(t('问候模式切换失败：', 'Failed to switch greeting mode: ') + e.message, true); });\r\n}\r\n\r\n// 立即执行一次自动问候（只挑今日未打卡账号），用于手动验证\r\nfunction runGreetNow() {\r\n  toast(t('正在后台检查活跃状态并问候未打卡账号…', 'Checking activity and greeting unchecked accounts in background…'));\r\n  fetch('/__wb_greet__', { method: 'POST' })\r\n    .then(function (r) { return r.json(); })\r\n    .then(function (d) {\r\n      if (!d || d.ok === false) throw new Error((d && (d.msg || d.error)) || '执行失败');\r\n      var ok = (d.results || []).filter(function (x) { return x.ok; }).length;\r\n      toast(t('自动问候完成：', 'Auto greeting done: ') + ok + ' / ' + (d.results || []).length + t(' 个账号已发送', ' accounts sent'));\r\n      loadActivity(function () { if (state.view === 'checkin') render('checkin'); });\r\n    })\r\n    .catch(function (e) { toast(t('自动问候失败：', 'Auto greeting failed: ') + e.message, true); });\r\n}\r\n\r\n// 给指定账号发一条消息（网页版对话页）\r\nfunction sendMsgTo(uid) {\r\n  var msg = window.prompt(t('给该账号发送一条消息（发送后会等对方回复生成完再关闭）', 'Send a message (waits until the reply finishes)'), '今天天气怎么样？');\r\n  if (!msg) return;\r\n  toast(t('发送中…', 'Sending…'));\r\n  fetch('/__wb_send_msg__', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: uid, message: msg }) })\r\n    .then(function (r) { return r.json(); })\r\n    .then(function (d) {\r\n      if (d && d.ok) toast(d.msg || t('已发送', 'Sent'));\r\n      else toast((d && d.msg) || t('发送失败', 'Send failed'), true);\r\n    })\r\n    .catch(function (e) { toast(t('发送失败：', 'Send failed: ') + e.message, true); });\r\n}\r\n\r\nfunction acctDisplayName(uid) {\r\n  var all = [];\r\n  if (state.loginAccounts && state.loginAccounts.length) all = all.concat(state.loginAccounts);\r\n  if (state.stats && state.stats.accounts) all = all.concat(state.stats.accounts);\r\n  var hit = all.filter(function (a) {\r\n    return String(a.uid || '').slice(0, 8) === String(uid || '').slice(0, 8);\r\n  })[0];\r\n  if (!hit) return String(uid || '').slice(0, 8);\r\n  return hit.name || (hit.meta && hit.meta.name) || String(uid || '').slice(0, 8);\r\n}\r\n\r\n// 手动会话同步：选目标账号 → 后端读取源账号当前会话 → 发到目标账号并等待回复\r\nfunction openSessionSync(fromUid) {\r\n  var fromName = acctDisplayName(fromUid);\r\n  var targets = (state.loginAccounts || []).filter(function (a) {\r\n    return a.uid && String(a.uid).slice(0, 8) !== String(fromUid || '').slice(0, 8);\r\n  });\r\n  if (!targets.length) { toast(t('至少需要一个其他账号才能同步', 'Need another account to sync'), true); return; }\r\n  if (document.getElementById('wbSyncMask')) return;\r\n  var mask = document.createElement('div');\r\n  mask.className = 'modal-mask';\r\n  mask.id = 'wbSyncMask';\r\n  var opts = targets.map(function (a) {\r\n    return '<option value=\"' + esc(a.uid || '') + '\">' + esc(a.name || acctDisplayName(a.uid)) + '</option>';\r\n  }).join('');\r\n  mask.innerHTML = '<div class=\"modal-box\"><h3>' + t('同步会话', 'Sync session') + '</h3>' +\r\n    '<div class=\"sub\">' + t('来源账号：', 'From: ') + esc(fromName) + '。将读取该账号当前会话的最近 12 条对话，整理后发到目标账号。' + '</div>' +\r\n    '<div style=\"font-size:12px;margin-bottom:6px\">' + t('目标账号', 'To account') + '</div>' +\r\n    '<select id=\"wbSyncTarget\" style=\"width:100%;height:38px;border-radius:9px;border:1px solid var(--line2);background:var(--bg);color:var(--text);padding:0 10px;font-size:13px;outline:none\">' + opts + '</select>' +\r\n    '<div class=\"sub\" id=\"wbSyncHint\" style=\"margin-top:10px;margin-bottom:0\">' + t('目标账号会消耗积分；源账号不变。', 'Target account will use credits. Source account unchanged.') + '</div>' +\r\n    '<div class=\"modal-actions\">' +\r\n    '<button class=\"btn btn-ghost btn-sm\" id=\"wbSyncCancel\">' + t('取消', 'Cancel') + '</button>' +\r\n    '<button class=\"btn btn-primary btn-sm\" id=\"wbSyncGo\">' + t('开始同步', 'Start sync') + '</button>' +\r\n    '</div></div>';\r\n  document.body.appendChild(mask);\r\n  function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }\r\n  mask.querySelector('#wbSyncCancel').onclick = close;\r\n  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });\r\n  mask.querySelector('#wbSyncGo').onclick = function () {\r\n    var toUid = mask.querySelector('#wbSyncTarget').value;\r\n    if (!toUid) { toast(t('请选择目标账号', 'Choose a target account'), true); return; }\r\n    var btn = this;\r\n    var hint = mask.querySelector('#wbSyncHint');\r\n    btn.disabled = true;\r\n    btn.textContent = t('正在提取…', 'Extracting…');\r\n    hint.textContent = t('正在读取源账号当前会话，请勿关闭窗口…', 'Reading source session, please keep the window open…');\r\n    var ctl = new AbortController();\r\n    var timer = setTimeout(function () { ctl.abort(); }, 240000);\r\n    fetch('/__wb_sync_session__', {\r\n      method: 'POST', headers: { 'Content-Type': 'application/json' },\r\n      body: JSON.stringify({ fromUid: fromUid, toUid: toUid }), signal: ctl.signal\r\n    }).then(function (r) { clearTimeout(timer); return r.json(); }).then(function (d) {\r\n      if (d && d.ok) { close(); toast(d.msg || t('同步完成', 'Synced')); }\r\n      else { hint.textContent = (d && d.msg) || t('同步失败', 'Sync failed'); btn.disabled = false; btn.textContent = t('重试', 'Retry'); }\r\n    }).catch(function (e) {\r\n      clearTimeout(timer);\r\n      hint.textContent = t('同步失败：', 'Sync failed: ') + e.message;\r\n      btn.disabled = false;\r\n      btn.textContent = t('重试', 'Retry');\r\n    });\r\n  };\r\n}\r\n\r\nfunction viewCheckin() {\r\n  if (!state.activity) loadActivity(function () { if (state.view === 'checkin') render('checkin'); });\r\n  var s = state.stats || {};\r\n  var accts = acctList();\r\n  var checked = accts.filter(function (x) { return x.checked; }).length;\r\n  var mode = (state.shellCfg && state.shellCfg.checkinMode) || 'manual';\r\n  var greetMode = (state.shellCfg && state.shellCfg.greetMode) || 'manual';\r\n  var html = '';\r\n  html += '<div class=\"hero\"><div class=\"hero-in\"><div class=\"hero-txt\">' +\r\n    (mode === 'auto'\r\n      ? '<div class=\"hero-badge\">' + ICONS.clock + ' ' + t('自动每日签到 · 后台静默运行', 'Auto daily check-in · runs silently') + '</div>' +\r\n        '<h1>' + t('今日签到', \"Today's Check-in\") + ' <span>' + checked + ' / ' + accts.length + '</span></h1>' +\r\n        '<p>' + t('已开启自动签到：每天 ', 'Auto check-in enabled: runs daily at ') + '<b>' + esc((s.next_auto || {}).text || '—') + '</b>' + t(' 自动执行，失败任务按 10 分钟 / 40 分钟两轮自动重试。关闭窗口时应用最小化到任务栏托盘，保持后台运行不中断。', '; failed jobs retry after 10 / 40 minutes. Closing the window keeps the app running in the tray.') + '</p>'\r\n      : '<div class=\"hero-badge\">' + ICONS.check + ' ' + t('手动签到模式 · 点击立即签到', 'Manual mode · click to check in') + '</div>' +\r\n        '<h1>' + t('今日签到', \"Today's Check-in\") + ' <span>' + checked + ' / ' + accts.length + '</span></h1>' +\r\n        '<p>' + t('「立即签到全部」就是手动签到：点一下即可完成所有账号的今日签到。想每天自动签，切换为「自动每日签到」（需保持应用在托盘后台运行）。', '\"Check in all\" is the manual action: one click signs in every account. Switch to auto mode for daily automatic check-in (app stays in tray).') + '</p>') +\r\n    '<div class=\"hero-actions\">' +\r\n      '<button class=\"btn btn-primary\" onclick=\"doCheckin()\">' + ICONS.check + ' ' + t('立即签到全部', 'Check In All Now') + '</button>' +\r\n      (mode === 'auto'\r\n        ? '<button class=\"btn btn-ghost\" onclick=\"setCheckinMode(\\'manual\\')\">' + t('切换为手动签到', 'Switch to Manual') + '</button>'\r\n        : '<button class=\"btn btn-ghost\" onclick=\"setCheckinMode(\\'auto\\')\">' + t('自动每日签到', 'Auto Daily Check-in') + '</button>') +\r\n      '<button class=\"btn btn-ghost\" onclick=\"loadData(\\'checkin\\')\">' + ICONS.refresh + ' ' + t('刷新状态', 'Refresh') + '</button></div></div></div></div>';\r\n  // 自动问候（活跃打卡）模式：自动=每天定时只给未打卡账号发；手动=点账号卡「打个招呼」\r\n  html += '<div class=\"section\"><div class=\"note-box\">' +\r\n    '<div class=\"note-title\">' + t('自动问候（活跃打卡）', 'Auto greeting (activity)') + ' · ' +\r\n      (greetMode === 'auto' ? t('自动模式', 'Auto') : t('手动模式', 'Manual')) + '</div>' +\r\n    '<div class=\"note-line\">' +\r\n      (greetMode === 'auto'\r\n        ? t('已开启：每天 ', 'Enabled: daily at ') + '<b>' + esc((state.shellCfg && state.shellCfg.greetTime) || '08:20') + '</b>' +\r\n          t(' 自动检查各账号活跃状态，只给今日未打卡的账号随机发一句日常问候，全程后台静默、不跳转页面，等回复生成完再结束。', ' — checks activity and sends one random greeting only to accounts not yet checked in today; runs silently in the background and waits for the full reply.')\r\n        : t('手动模式：点下方每个账号的「打个招呼」后台发一句；想每天自动补活跃，切换为自动问候（需保持应用在托盘后台运行）。', 'Manual mode: click \"Say hi\" on an account card to send one message in the background; switch to auto for daily activity check-in (app stays in tray).')) +\r\n    '</div></div><div class=\"hero-actions\" style=\"margin-top:10px\">' +\r\n      (greetMode === 'auto'\r\n        ? '<button class=\"btn btn-ghost\" onclick=\"setGreetMode(\\'manual\\')\">' + t('切换为手动问候', 'Switch to Manual') + '</button>'\r\n        : '<button class=\"btn btn-ghost\" onclick=\"setGreetMode(\\'auto\\')\">' + t('自动每日问候', 'Auto Daily Greeting') + '</button>') +\r\n      '<button class=\"btn btn-ghost\" onclick=\"runGreetNow()\">' + t('立即问候未打卡账号', 'Greet Unchecked Now') + '</button>' +\r\n    '</div></div>';\r\n  html += statusBoxHtml();\r\n  // 两种机制说明：积分签到（自动）+ 活跃打卡（需官方客户端）\r\n  html += '<div class=\"section\"><div class=\"note-box\">' +\r\n    '<div class=\"note-title\">' + t('两种打卡，别搞混', 'Two different check-ins') + '</div>' +\r\n    '<div class=\"note-line\"><b>' + t('① 加油站积分签到', 'Fuel check-in') + '</b>：' +\r\n      t('点「立即签到全部」即真正调用官方接口领取，每天 +100 积分、可累计连签。', 'Click \"Check In All Now\" to actually call the official API: +100 pts/day with streak.') + '</div>' +\r\n    '<div class=\"note-line\"><b>' + t('② 成长计划活跃签到', 'Growth activity') + '</b>：' +\r\n      t('官方规则是「完成一次对话才能被记录」——在账号自己的浏览器窗口里完成一次完整对话（等对方回复完）才算当天打卡，对应右侧账号的「活跃签到」栏。', 'Official rule: a completed conversation counts as that day\\'s activity — send a message in the account\\'s own browser and wait for the full reply (see the \"Activity\" column).') + '</div>' +\r\n    (state.activity && state.activity.length ? '<div class=\"note-line\" style=\"opacity:.75\">' +\r\n      t('活跃数据来自官方 growth/heatmap 与 growth/streak 接口，实时查询。', 'Activity data comes from the official growth/heatmap and growth/streak APIs, queried live.') + '</div>' : '') +\r\n  '</div></div>';\r\n  // 签到汇总卡\r\n  var totalPts = accts.reduce(function (s, x) { return s + (x.today || 0); }, 0);\r\n  var totalAll = accts.reduce(function (s, x) { return s + (x.total || 0); }, 0);\r\n  var maxStreak = accts.reduce(function (m, x) { return Math.max(m, x.streak || 0); }, 0);\r\n  var totalCheckedDays = accts.reduce(function (s, x) { return s + (x.streak || 0); }, 0);\r\n  // 分类一：领取积分的天数（加油站签到）\r\n  html += '<div class=\"section\"><div class=\"section-head\"><div class=\"h2\"><span class=\"bar\"></span>' +\r\n    t('领取积分的天数', 'Days earning points') + '</div></div><div class=\"grid g4\">' +\r\n    statCard(t('今日已签', 'Checked Today'), checked + ' / ' + accts.length, t('个', 'accts'), 'check green', t('今日已领取积分', 'Points claimed today')) +\r\n    statCard(t('今日获得', 'Earned Today'), totalPts.toLocaleString(), t('分', 'pts'), 'coin gold', t('今日签到积分', 'Today check-in points')) +\r\n    statCard(t('累计签到', 'Total Check-in'), totalAll.toLocaleString(), t('分', 'pts'), 'users blue', t('各账号累计签到积分', 'All accounts total')) +\r\n    statCard(t('最长连签', 'Best Streak'), maxStreak, t('天', 'days'), 'fire purple', t('连续领取积分天数', 'Consecutive claim days')) +\r\n  '</div></div>';\r\n  // 分类二：活跃天数（成长计划活跃打卡）——只统计\"今日是否真的打卡\"，不做跨账号累加\r\n  var act = state.activity || [];\r\n  var actOk = act.filter(function (a) { return a.ok && (a.todayScore || 0) > 0; }).length;\r\n  html += '<div class=\"section\"><div class=\"section-head\"><div class=\"h2\"><span class=\"bar\"></span>' +\r\n    t('活跃天数', 'Activity days') + '</div></div><div class=\"grid g1\">' +\r\n    statCard(t('今日已打卡', 'Checked Today'), actOk + ' / ' + (act.length || accts.length), t('个', 'accts'), 'check green', t('今天真正打了卡的账号数', 'Accounts active today')) +\r\n  '</div></div>';\r\n  html += '<div class=\"section\"><div class=\"section-head\"><div class=\"h2\"><span class=\"bar\"></span>账号签到状态</div></div>';\r\n  html += accts.length ? '<div class=\"acct-grid\">' + accts.map(function (x) {\r\n    // 与账号管理页一致：不用 active（引擎当前账号）判断健康，只看签到状态\r\n    var ok = x.status !== 'AUTH_REJECTED' && x.status !== 'AUTH_ERROR' && !/AUTH_REJECTED|AUTH_ERROR/i.test(x.report || '');\r\n    var m = acctMeta(x);\r\n    var avHtml = m.avatar ? '<img class=\"avatar-img\" src=\"' + esc(m.avatar) + '\" alt=\"\">' : esc(initials(m.name));\r\n    var act = actInfo(x.uid);\r\n    var actOk = act.ok && act.active;\r\n    var actCards = act.cards || 0;\r\n    return '<div class=\"acct ' + (ok ? '' : 'inactive') + '\">' +\r\n      '<div class=\"acct-head\"><div class=\"avatar ' + avatarClass(x.name) + '\">' + avHtml + '</div>' +\r\n        '<div><div class=\"acct-name\">' + esc(m.name) + '</div><div class=\"acct-uid\">' + esc(x.status || '') + '</div></div>' +\r\n        '<span class=\"status-tag ' + (x.checked ? 'ok' : 'warn') + '\">' + (x.checked ? '今日已签' : '待签到') + '</span></div>' +\r\n      '<div class=\"acct-metrics\">' +\r\n        '<div><div class=\"metric-label\">今日积分</div><div class=\"metric-val green\">+' + (x.today || 0) + '</div></div>' +\r\n        '<div><div class=\"metric-label\">累计</div><div class=\"metric-val gold\">' + (x.total || 0).toLocaleString() + '</div></div>' +\r\n        '<div><div class=\"metric-label\">' + t('积分签到', 'Points days') + '</div><div class=\"metric-val blue\">' + (x.streak || 0) + ' ' + t('天', 'days') + '</div></div>' +\r\n        '<div><div class=\"metric-label\">' + t('活跃签到', 'Activity') + '</div><div class=\"metric-val ' + (actOk ? 'green' : 'warn') + '\">' + (actOk ? t('已打卡', 'Done') : t('未打卡', 'No')) + '</div></div>' +\r\n        '<div><div class=\"metric-label\">' + t('补登卡', 'Make-up') + '</div><div class=\"metric-val gold\">' + (actCards || 0) + ' ' + t('张', '') + '</div></div>' +\r\n      '</div>' +\r\n      '<div class=\"acct-report\">' + esc(x.report || '') + '</div>' +\r\n      '<div style=\"margin-top:8px;display:flex;gap:8px;flex-wrap:wrap\">' +\r\n        '<button class=\"btn btn-ghost btn-sm\" onclick=\"sendDailyChat(\\'' + esc(x.uid || '') + '\\')\">' + t('打个招呼', 'Say hi') + '</button>' +\r\n        '<button class=\"btn btn-ghost btn-sm\" onclick=\"openSessionSync(\\'' + esc(x.uid || '') + '\\')\">' + t('同步会话', 'Sync session') + '</button>' +\r\n      '</div></div>';\r\n  }).join('') : emptyBox('暂无账号');\r\n  html += '</div></div>';\r\n  return html;\r\n}\r\n\r\n// 参考 Electron persist partition 多账号隔离方案：\r\n// 新账号在扫码【之前】就分配一个持久分区，扫码成功后该分区直接归此账号所有。\r\n// 登录态（Cookie / localStorage）从登录那一刻起就一直留在同一分区，切换标签不会丢。\r\nfunction freshLoginPartition() {\r\n  state.newLoginKey = randomPartitionKey();\r\n  return 'persist:wb-acc-' + state.newLoginKey;\r\n}\r\nfunction currentLoginPartition() {\r\n  if (state.loginTab && state.loginTab.indexOf('acc:') === 0) {\r\n    var key = state.loginTab.slice(4);\r\n    return 'persist:wb-acc-' + key;   // 每个账号独立持久分区 = 手机多开式隔离\r\n  }\r\n  if (!state.newLoginKey) freshLoginPartition();\r\n  return 'persist:wb-acc-' + state.newLoginKey;\r\n}\r\n\r\nfunction loginTabsHtml() {\r\n  var acts = state.loginAccounts || [];\r\n  var h = '<div class=\"login-tabs\">';\r\n  acts.forEach(function (a) {\r\n    var tab = 'acc:' + a.key;\r\n    var on = state.loginTab === tab;\r\n    var raw = a.name || '';\r\n    var short = a.custom_name ? raw : (raw.replace(/^(自动识别|扫码登录)[-－]?/, '') || a.nickname || a.uid.slice(0, 8));\r\n    var av = a.avatar ? '<img class=\"lt-avatar\" src=\"' + esc(a.avatar) + '\" alt=\"\">' : '<span class=\"lt-dot\"></span>';\r\n    h += '<button class=\"login-tab' + (on ? ' active' : '') + '\" onclick=\"switchLoginTab(\\'' + tab + '\\')\" title=\"' + esc(a.uid) + '\">' +\r\n      av + esc(short) + '</button>';\r\n  });\r\n  var newOn = !state.loginTab || state.loginTab === 'new';\r\n  h += '<button class=\"login-tab new' + (newOn ? ' active' : '') + '\" onclick=\"switchLoginTab(\\'new\\')\">+</button>';\r\n  h += '</div>';\r\n  return h;\r\n}\r\n\r\nfunction viewLogin() {\r\n  var isExisting = state.loginTab && state.loginTab.indexOf('acc:') === 0;\r\n  var part = currentLoginPartition();\r\n  state.loginPartition = part; // 供 setupLoginView 创建 webview 时使用，保证同一次渲染分区一致\r\n  var tip = isExisting\r\n    ? '当前是该账号的<b>专属独立浏览器</b>，登录态长期保留，与其他账号完全隔离、可同时在线。页面按官方原样显示。'\r\n    : '这是<b>全新独立会话</b>，官方登录页原样显示——扫码、手机号等登录方式都能用。登录态长期保留，下次切换无需重扫。';\r\n  return '<div class=\"login-wrap\">' + loginTabsHtml() +\r\n    '<div class=\"login-stage full\">' +\r\n      '<div class=\"login-stage-bar\">' +\r\n        '<span class=\"dots\"><i style=\"background:#fb7185\"></i><i style=\"background:#fbbf24\"></i><i style=\"background:#34d399\"></i></span>' +\r\n        '<span class=\"url\">' + (isExisting ? '独立会话 · ' + esc(state.loginTab.slice(4)) : '新会话 · 独立会话') + ' · 内嵌安全登录</span>' +\r\n        '<button class=\"btn btn-ghost btn-sm\" onclick=\"reloadLogin()\">' + ICONS.refresh + ' 重载</button>' +\r\n        '<button class=\"btn btn-ghost btn-sm\" onclick=\"render(\\'overview\\')\">关闭</button>' +\r\n      '</div>' +\r\n      '<div id=\"loginWvBox\"></div>' +\r\n    '</div>' +\r\n    '<div class=\"login-side\">' +\r\n      '<div class=\"step-card\"><h3>' + ICONS.qr + ' 扫码登录步骤</h3>' +\r\n        '<div class=\"step\"><div class=\"step-n\">1</div><div class=\"step-b\"><b>选账号 / 新会话</b>上方标签切换：老账号用专属浏览器保持在线，新会话点「+」扫码。</div></div>' +\r\n        '<div class=\"step\"><div class=\"step-n\">2</div><div class=\"step-b\"><b>在官方页登录</b>按 WorkBuddy 官方页面原样操作：扫码、手机号等登录方式均可，不做任何改造。</div></div>' +\r\n        '<div class=\"step\"><div class=\"step-n\">3</div><div class=\"step-b\"><b>自动抓取入库</b>登录跳转后凭据立即写入账号库，签到任务自动覆盖。</div></div>' +\r\n        '<div class=\"login-tip\">' + tip + '</div>' +\r\n        '<button class=\"btn btn-ghost btn-sm\" style=\"margin-top:12px;width:100%\" onclick=\"resetLoginTab()\">' + ICONS.refresh + ' 重置当前会话</button>' +\r\n      '</div>' +\r\n      '<div class=\"step-card\"><h3>' + ICONS.shield + ' 多开隔离说明</h3>' +\r\n        '<div class=\"sub\" style=\"font-size:11.5px;line-height:1.7\">每个账号拥有<b>独立的浏览器数据分区</b>（Cookie / 登录态各自保存），就像手机应用双开：账号间互不冲突、可同时在线。数据仅存本机，不上传不中转。</div>' +\r\n        '<button class=\"btn btn-ghost btn-sm\" style=\"margin-top:13px;width:100%\" onclick=\"grabLogin()\">' + ICONS.check + ' 手动抓取当前登录态</button>' +\r\n      '</div>' +\r\n      '<div class=\"alert info\" style=\"margin:0\">' + ICONS.warn + '<span>凭据失效的账号（如显示 AUTH_REJECTED），切到它的标签重新扫码即可恢复。</span></div>' +\r\n    '</div></div>';\r\n}\r\n\r\n// 内嵌登录浏览器：WebContentsView 方案（主进程管理，setBounds 完全可控）。\r\n// <webview> 标签在 Electron 33 打包应用存在 guest 视口高度同步 bug（宽度跟随、高度永远卡在默认 150px），\r\n// 表现为官方页内容缩成一小条、下方大片空白，已弃用。\r\n// 渲染侧只负责：量出容器在窗口内容区的位置 → 发给主进程挂载视图；窗口缩放时同步新位置。\r\n// 二维码放大 CSS 与缩放在主进程 attach 时注入（LOGIN_QR_CSS_MAIN）。\r\nvar LOGIN_URL = 'https://www.workbuddy.cn/login/?platform=usercenter&state=0&redirect_uri=https%3A%2F%2Fwww.workbuddy.cn%2Fprofile%2Fgrowth-center';\r\n\r\nfunction loginStageSize() {\r\n  var box = $('#loginWvBox');\r\n  if (!box) return null;\r\n  var r = box.getBoundingClientRect();\r\n  if (r.width < 60 || r.height < 60) return null;\r\n  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };\r\n}\r\n\r\n// 顶层同步函数：把 #loginWvBox 的当前视口位置同步给主进程的内嵌浏览器视图。\r\n// 滚出视口 → 1x1 隐藏；回到视口 → 恢复完整矩形。定期调用保证最终一致，\r\n// 修复\"恢复消息落在标签切换销毁/创建间隙被丢弃 → 视图永久卡 1x1 白屏\"的问题。\r\nfunction syncLoginViewRect() {\r\n  if (state.view !== 'login') return;\r\n  var cur = loginStageSize();\r\n  if (!cur || !window.wbShell || !window.wbShell.resizeLoginView) return;\r\n  var hidden = cur.h < 40 || cur.y + cur.h < 0 || cur.y > window.innerHeight;\r\n  if (hidden) {\r\n    // 记录诊断数据（探针可读），并要求连续 2 次判定隐藏才真正缩小：\r\n    // 单次瞬时测量（滚动惯性/布局中态）不应造成永久 1x1 白屏\r\n    (window.__wbHideLog = window.__wbHideLog || []).push({\r\n      y: cur.y, h: cur.h, ih: window.innerHeight,\r\n      sc: (document.getElementById('view') || {}).scrollTop || 0,\r\n      t: new Date().toTimeString().slice(0, 8)\r\n    });\r\n    if (window.__wbHideLog.length > 8) window.__wbHideLog.shift();\r\n    if (++syncLoginViewRect._hid < 2) return;\r\n  } else {\r\n    syncLoginViewRect._hid = 0;\r\n  }\r\n  // 关键修复：统一键名！loginStageSize 返回短键 {x,y,w,h}，而主进程 resize-login-view\r\n  // 读长键 rect.width/height。此前可见分支直接发 cur，主进程拿到 width=undefined 被钳成 1x1，\r\n  // 且去重比较把 w/width 混用导致后续恢复消息永远被误判\"相同\"不发——这正是\r\n  // \"进登录页 2 秒后白屏、切到别的标签再切回来才恢复\"的根因。\r\n  var target = hidden\r\n    ? { x: 0, y: 0, width: 1, height: 1 }\r\n    : { x: cur.x, y: cur.y, width: cur.w, height: cur.h };\r\n  // 与上次相同就不再发：400ms 定时器下避免无效 IPC 轰炸\r\n  var last = syncLoginViewRect._last;\r\n  if (last && last.x === target.x && last.y === target.y && last.w === target.width && last.h === target.height) return;\r\n  syncLoginViewRect._last = { x: target.x, y: target.y, w: target.width, h: target.height };\r\n  window.wbShell.resizeLoginView(target);\r\n}\r\n\r\nfunction setupLoginView() {\r\n  var box = $('#loginWvBox');\r\n  if (!box) return;\r\n  var rect = loginStageSize();\r\n  if (!rect) {\r\n    if (!setupLoginView._tries) setupLoginView._tries = 0;\r\n    if (setupLoginView._tries++ < 20) requestAnimationFrame(setupLoginView);\r\n    return;\r\n  }\r\n  setupLoginView._tries = 0;\r\n  // 官方登录页原样显示：1:1 缩放，不放大二维码，保证手机号等多种登录方式都能看到、点到。\r\n  var zoom = 1;\r\n  state.loginZoom = zoom;\r\n  if (window.wbShell && window.wbShell.attachLoginView) {\r\n    window.wbShell.attachLoginView({\r\n      x: rect.x, y: rect.y, width: rect.w, height: rect.h,\r\n      partition: state.loginPartition || 'persist:wb-acc-default',\r\n      zoom: zoom,\r\n      qrZoom: 1\r\n    });\r\n  }\r\n  // 窗口缩放 + 页面滚动时同步位置（全局只挂一次）\r\n  if (!window.__wbLoginResizeHook) {\r\n    window.__wbLoginResizeHook = true;\r\n    window.addEventListener('resize', syncLoginViewRect);\r\n    var viewEl = document.getElementById('view');\r\n    if (viewEl) viewEl.addEventListener('scroll', syncLoginViewRect, { passive: true });\r\n    window.addEventListener('scroll', syncLoginViewRect, true); // 捕获阶段兜底\r\n    // 保底定时器：任何时机丢失的同步（如恢复消息落在挂载间隙被丢弃）都会在 400ms 内自动补上\r\n    setInterval(syncLoginViewRect, 400);\r\n  }\r\n  syncLoginViewRect();\r\n}\r\n\r\nfunction reloadLogin() {\r\n  if (window.wbShell && window.wbShell.reloadLoginView) {\r\n    window.wbShell.reloadLoginView();\r\n    // 重载后立即恢复视图矩形：重载前视图可能已卡在 1x1（白屏），只 loadURL 不恢复尺寸=继续白屏\r\n    syncLoginViewRect();\r\n    setTimeout(syncLoginViewRect, 800);\r\n    toast('正在重载登录页');\r\n  }\r\n  else toast('当前环境不支持内嵌浏览器，请使用桌面版', true);\r\n}\r\n\r\nfunction grabLogin() {\r\n  if (window.wbShell && window.wbShell.grabLoginView) {\r\n    window.wbShell.grabLoginView();\r\n    toast('正在抓取登录凭据…');\r\n  } else if (window.wbShell && window.wbShell.grabWebView && state.loginWcId) {\r\n    window.wbShell.grabWebView(state.loginWcId);\r\n    toast('正在抓取登录凭据…');\r\n  } else {\r\n    toast('登录浏览器未就绪，请重新进入扫码登录页', true);\r\n  }\r\n}\r\n\r\n// 主进程返回挂载结果：记录 webContents id 备用\r\nif (window.wbShell && window.wbShell.onAttachDone) {\r\n  window.wbShell.onAttachDone(function (d) {\r\n    if (d && d.wcId) state.loginWcId = d.wcId;\r\n  });\r\n}\r\n\r\n// 加载完整 uid 账号列表，用于生成每个账号的隔离分区标签\r\nfunction loadLoginAccounts(cb, force) {\r\n  if (!force && state.loginAccounts) { if (cb) cb(); return; }\r\n  var ctl = new AbortController();\r\n  var timer = setTimeout(function () { ctl.abort(); }, 8000);\r\n  fetch('/__wb_accounts_raw__', { signal: ctl.signal }).then(function (r) { return r.json(); })\r\n    .then(function (d) {\r\n      clearTimeout(timer);\r\n      state.loginAccounts = (d && d.accounts) || [];\r\n      if (cb) cb();\r\n    }).catch(function () { clearTimeout(timer); state.loginAccounts = state.loginAccounts || []; if (cb) cb(); });\r\n}\r\n\r\n// 进入登录页：先确保有账号列表，再渲染（避免标签栏为空）\r\nfunction enterLogin() {\r\n  state.view = 'login';\r\n  function done() {\r\n    if (!state.loginTab) { state.loginTab = 'new'; freshLoginPartition(); }\r\n    render('login');\r\n  }\r\n  if (state.loginAccounts) done();\r\n  else loadLoginAccounts(done);\r\n}\r\n\r\nfunction switchLoginTab(tab) {\r\n  var wasNew = !state.loginTab || state.loginTab === 'new';\r\n  state.loginTab = tab;\r\n  if (tab === 'new' && !wasNew) freshLoginPartition(); // 每次点“新账号”都给一个干净的新分区\r\n  render('login');   // 用对应分区重建 webview → 切换账号浏览器\r\n}\r\n\r\nfunction resetLoginTab() {\r\n  if (state.loginTab && state.loginTab.indexOf('acc:') === 0) {\r\n    // 账号浏览器：直接重载其持久分区页面（保留登录态）\r\n    reloadLogin();\r\n    toast('已重新加载该账号的独立浏览器');\r\n  } else {\r\n    state.loginTab = 'new';\r\n    freshLoginPartition();\r\n    render('login');   // 新账号：换一个全新的持久分区\r\n    toast('已重置为全新登录会话');\r\n  }\r\n}\r\n\r\nfunction clearLoginCache() { resetLoginTab(); }\r\n\r\n// 自定义账号名称：界面内弹窗输入（不用 window.prompt，Electron 会拦截），直连本地接口保存\r\n// 引擎 /api/accounts 返回的 uid 是截断的（\"62b0662c…\"），改名前必须解析回完整 uid\r\nasync function renameAccount(uid) {\r\n  var fullUid = uid;\r\n  try {\r\n    var list = await (await fetch('/__wb_accounts_raw__')).json();\r\n    var base = String(uid || '').replace(/…$/, '');\r\n    var hit = (list.accounts || []).filter(function (a) { return String(a.uid || '').indexOf(base) === 0; })[0];\r\n    if (hit) fullUid = hit.uid;\r\n  } catch (_) {}\r\n  var cur = ((state.accounts && state.accounts.accounts) || []).filter(function (a) { return a.uid === fullUid || String(a.uid).replace(/…$/, '') === String(fullUid).replace(/…$/, ''); })[0]\r\n    || ((state.loginAccounts || []).filter(function (a) { return a.uid === fullUid; })[0]);\r\n  var initial = (cur && cur.name) || '';\r\n  if (/^(自动识别|扫码登录)/.test(initial)) initial = '';\r\n  var mask = document.createElement('div');\r\n  mask.className = 'modal-mask';\r\n  mask.innerHTML = '<div class=\"modal-box\"><h3>自定义账号名称</h3>' +\r\n    '<div class=\"sub\">起个好记的名字，方便区分多个账号。最多 24 字，留空则取消。</div>' +\r\n    '<input id=\"renameInput\" maxlength=\"24\" placeholder=\"例如：工作号 / 小号 / 积分号\" value=\"' + esc(initial) + '\">' +\r\n    '<div class=\"modal-actions\"><button class=\"btn btn-ghost btn-sm\" id=\"renameCancel\">取消</button>' +\r\n    '<button class=\"btn btn-primary btn-sm\" id=\"renameOk\">保存</button></div></div>';\r\n  document.body.appendChild(mask);\r\n  var input = mask.querySelector('#renameInput');\r\n  function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }\r\n  mask.querySelector('#renameCancel').onclick = close;\r\n  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });\r\n  input.focus(); input.select();\r\n  function submit() {\r\n    var name = String(input.value || '').trim().slice(0, 24);\r\n    if (!name) { close(); return; }\r\n    close();\r\n    // 直连壳本地路由 /api/account/rename，不经过 /shell-api 引擎代理（引擎无此路由）\r\n    fetch('/api/account/rename', {\r\n      method: 'POST', headers: { 'Content-Type': 'application/json' },\r\n      body: JSON.stringify({ uid: fullUid, name: name })\r\n    }).then(function (r) { return r.json(); }).then(function (r) {\r\n      if (!r || !r.ok) throw new Error((r && r.msg) || '保存失败');\r\n      toast('名称已保存：' + name);\r\n      state.loginAccounts = null;\r\n      loadLoginAccounts(function () {\r\n        loadData(state.view);\r\n        if (state.view === 'login') render('login');\r\n      }, true);\r\n    }).catch(function (e) { toast('改名失败：' + e.message, true); });\r\n  }\r\n  mask.querySelector('#renameOk').onclick = submit;\r\n  input.onkeydown = function (e) {\r\n    if (e.key === 'Enter') { e.preventDefault(); submit(); }\r\n    else if (e.key === 'Escape') { e.preventDefault(); close(); }\r\n  };\r\n}\r\n\r\n// 删除账号：确认后清空该账号的凭据文件、浏览器分区数据、注册表条目\r\nasync function deleteAccount(uid) {\r\n  var fullUid = uid;\r\n  try {\r\n    var list = await (await fetch('/__wb_accounts_raw__')).json();\r\n    var base = String(uid || '').replace(/…$/, '');\r\n    var hit = (list.accounts || []).filter(function (a) { return String(a.uid || '').indexOf(base) === 0; })[0];\r\n    if (hit) fullUid = hit.uid;\r\n  } catch (_) {}\r\n  var cur = ((state.accounts && state.accounts.accounts) || []).filter(function (a) { return a.uid === fullUid || String(a.uid).replace(/…$/, '') === String(fullUid).replace(/…$/, ''); })[0]\r\n    || ((state.loginAccounts || []).filter(function (a) { return a.uid === fullUid; })[0]);\r\n  var label = (cur && cur.name) || fullUid.slice(0, 8);\r\n  var mask = document.createElement('div');\r\n  mask.className = 'modal-mask';\r\n  mask.innerHTML = '<div class=\"modal-box\"><h3>删除账号</h3>' +\r\n    '<div class=\"sub\">将清空「' + esc(label) + '」的凭据、浏览器登录数据和本地记录，此操作不可恢复。确认删除？</div>' +\r\n    '<div class=\"modal-actions\"><button class=\"btn btn-ghost btn-sm\" id=\"delCancel\">取消</button>' +\r\n    '<button class=\"btn btn-primary btn-sm\" id=\"delOk\" style=\"background:linear-gradient(135deg,#ef4444,#dc2626)\">删除</button></div></div>';\r\n  document.body.appendChild(mask);\r\n  function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }\r\n  mask.querySelector('#delCancel').onclick = close;\r\n  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });\r\n  mask.querySelector('#delOk').onclick = function () {\r\n    close();\r\n    fetch('/api/account/delete', {\r\n      method: 'POST', headers: { 'Content-Type': 'application/json' },\r\n      body: JSON.stringify({ uid: fullUid })\r\n    }).then(function (r) { return r.json(); }).then(function (r) {\r\n      if (!r || !r.ok) throw new Error((r && r.msg) || '删除失败');\r\n      toast('账号已删除：' + label);\r\n      state.loginAccounts = null;\r\n      state.avatarSwept = false;\r\n      loadLoginAccounts(function () {\r\n        loadData(state.view);\r\n        if (state.view === 'login') render('login');\r\n      }, true);\r\n    }).catch(function (e) { toast('删除失败：' + e.message, true); });\r\n  };\r\n}\r\n\r\n/* ---------- 数据加载 ---------- */\r\nfunction connState(ok) {\r\n  var pill = document.getElementById('connPill');\r\n  var dot = document.getElementById('sideDot');\r\n  var sd = document.getElementById('sideStatus');\r\n  var ct = document.getElementById('connText');\r\n  if (pill && pill.classList) pill.classList.toggle('off', !ok);\r\n  if (dot) dot.className = 'dot ' + (ok ? 'ok' : 'bad');\r\n  if (sd) sd.textContent = ok ? '引擎已连接' : '引擎未连接';\r\n  if (ct) ct.textContent = ok ? '已连接' : '未连接';\r\n}\r\n\r\nfunction loadData(view) {\r\n  state.refreshing = true;\r\n  // 进入积分明细页时自动向引擎发起一次实时余额刷新（20 秒节流防轰炸），4.5 秒后回填\r\n  if (view === 'credits' && Date.now() - (state._balReqAt || 0) > 20000) {\r\n    state._balReqAt = Date.now();\r\n    trigger('__wb_balances__');\r\n    setTimeout(function () { if (state.view === 'credits') loadData('credits'); }, 4500);\r\n  }\r\n  var jobs = [];\r\n  // stats 走壳增强接口：修正引擎侧因账号改名/统计键漂移导致的\"已签却显示未签\"\r\n  // 失败自动重试 2 次（间隔 1.5s）：任何一次网络/引擎抖动都不该让签到天数清零\r\n  (function fetchStats(retries) {\r\n    fetch('/__wb_stats__').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })\r\n      .then(function (d) { state.stats = d; })\r\n      .catch(function () {\r\n        if (retries > 0) setTimeout(function () { fetchStats(retries - 1); }, 1500);\r\n      });\r\n  })(2);\r\n  jobs.push(api('/api/accounts').then(function (d) { state.accounts = d; }).catch(function () {}));\r\n  jobs.push(api('/api/balances').then(function (d) { state.balances = d; }).catch(function () {}));\r\n  // 加载完整账号列表（含头像/昵称/meta），供 accountCard 查找头像\r\n  jobs.push(fetch('/__wb_accounts_raw__').then(function (r) { return r.json(); }).then(function (d) {\r\n    state.loginAccounts = (d && d.accounts) || [];\r\n  }).catch(function () {}));\r\n  // 积分详情（余额/消耗/临期）与壳配置（签到模式）\r\n  jobs.push(fetch('/__wb_points__').then(function (r) { return r.json(); }).then(function (d) {\r\n    if (d && d.ok) state.points = d;\r\n  }).catch(function () {}));\r\n  // 官方消耗明细（30 天逐条，按账号聚合；60 秒节流）：overview/credits 都拉\r\n  if ((view === 'overview' || view === 'credits') && Date.now() - (state._usageAt || 0) > 60000) {\r\n    state._usageAt = Date.now();\r\n    (function (vw) {\r\n      fetch('/__wb_usage__', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days: 30 }) })\r\n        .then(function (r) { return r.json(); })\r\n        .then(function (d) { if (d && d.ok) { state.usage = d; if (state.view === vw) render(vw); } })\r\n        .catch(function () {});\r\n    })(view);\r\n  }\r\n  jobs.push(fetch('/__wb_shell_config__').then(function (r) { return r.json(); }).then(function (d) {\r\n    if (d && d.ok) state.shellCfg = d.config;\r\n  }).catch(function () {}));\r\n  // 版本检查：启动/每 30 分钟查一次，有新版存 state.updateInfo\r\n  if (view === 'overview' && Date.now() - (state._updateAt || 0) > 1800000) {\r\n    state._updateAt = Date.now();\r\n    fetch('/__wb_check_update__').then(function (r) { return r.json(); }).then(function (d) {\r\n      if (d && d.latest) { state.updateInfo = d.latest; if (state.view === 'overview') render('overview'); }\r\n    }).catch(function () {});\r\n  }\r\n  Promise.all(jobs).then(function () {\r\n    state.refreshing = false;\r\n    wbSplashHide(); // 数据就绪：闪屏淡出（保证至少展示 1.8s 动画）\r\n    var ok = !!(state.stats && state.stats.bound !== undefined);\r\n    connState(ok);\r\n    var sa = $('#sideAccounts');\r\n    if (sa) sa.textContent = '账号 ' + (state.stats ? state.stats.bound : (state.accounts ? state.accounts.count : 0)) + ' 个';\r\n    // 回填时始终渲染当前视图，避免旧的异步请求把用户已切换的页面覆盖回去\r\n    // login 视图含 webview，重渲染会导致登录页重载，跳过\r\n    if (state.view !== 'login') render(state.view);\r\n    // 头像自动补扫：进入总览/账号管理页时，对还没有头像的账号后台抓取一次（每会话一次）\r\n    if ((state.view === 'overview' || state.view === 'accounts') && !state.avatarSwept) {\r\n      state.avatarSwept = true;\r\n      if (window.fetch) {\r\n        fetch('/__wb_avatar_sweep__', { method: 'POST' }).catch(function () {});\r\n      }\r\n    }\r\n  });\r\n}\r\n\r\nfunction doCheckin() {\r\n  if (state.busy) { toast('签到任务正在执行中，请稍候'); return; }\r\n  state.busy = true;\r\n  setCheckinStatus('正在启动真实签到任务…', 'run');\r\n  api('/api/auto', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })\r\n    .then(function (d) {\r\n      if (!d || !d.ok) throw new Error((d && d.report) || '启动失败');\r\n      setCheckinStatus(t('签到任务已启动，正在等待真实结果…', 'Check-in started, waiting for real results…'), 'run');\r\n      pollCheckinJob(d.job);\r\n    })\r\n    .catch(function (e) {\r\n      state.busy = false;\r\n      setCheckinStatus('签到启动失败：' + e.message, 'err');\r\n      toast('签到启动失败：' + e.message, true);\r\n    });\r\n}\r\n\r\nfunction pollCheckinJob(job) {\r\n  var tries = 0, emptyPolls = 0;\r\n  function tick() {\r\n    api('/api/auto_status?id=' + encodeURIComponent(job)).then(function (j) {\r\n      if (!j) { state.busy = false; return; }\r\n      if (j.status === 'running') {\r\n        setCheckinStatus('签到执行中… 已完成 ' + (j.results ? j.results.length : 0) + ' 个账号', 'run');\r\n        if (tries++ < 60) setTimeout(tick, 1500);\r\n        else { state.busy = false; setCheckinStatus('签到超时，请查看网页版日志', 'err'); }\r\n        return;\r\n      }\r\n      // done 但 results 尚未写入是引擎侧短暂竞态，独立计数最多再轮询 5 次\r\n      if (j.status === 'done' && (!j.results || !j.results.length) && emptyPolls < 5) {\r\n        emptyPolls++; setTimeout(tick, 1500); return;\r\n      }\r\n      state.busy = false;\r\n      // 引擎只处理读得到明文凭据的账号；再用页内直签补齐其余账号（真正调到官方接口才算成功）\r\n      api('/__wb_inpage_checkin__', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })\r\n        .then(function (ip) { return { job: j, inpage: ip }; })\r\n        .catch(function () { return { job: j, inpage: null }; })\r\n        .then(function (merged) {\r\n          renderCheckinResults(merged.job, merged.inpage);\r\n          connState(true);\r\n          loadData(state.view);\r\n        });\r\n    }).catch(function (e) {\r\n      if (tries++ < 60) setTimeout(tick, 2000);\r\n      else { state.busy = false; setCheckinStatus('轮询失败：' + e.message, 'err'); }\r\n    });\r\n  }\r\n  setTimeout(tick, 1200);\r\n}\r\n\r\nfunction setCheckinStatus(msg, kind) {\r\n  state.checkinResult = { kind: kind || 'run', msg: msg };\r\n  var el = $('#checkinStatus');\r\n  if (!el) return;\r\n  el.style.display = 'block';\r\n  el.className = 'checkin-status ' + (kind || '');\r\n  el.textContent = msg;\r\n}\r\n\r\nfunction checkinResultHtml(j, inpage) {\r\n  var results = (j && j.results) || [];\r\n  var ipRows = (inpage && inpage.results) || [];\r\n  var gained = results.reduce(function (s, r) { return s + (Number(r.credits_gained) || 0); }, 0);\r\n  var issues = results.filter(function (r) { return r.needs_attention; }).length;\r\n  var total = results.length + ipRows.length;\r\n  var okTotal = results.filter(function (r) { return !r.needs_attention; }).length + ipRows.filter(function (r) { return r.ok; }).length;\r\n  var html = '<div class=\"ci-sum\">确认成功 <b>' + okTotal + '</b>/' + total + ' 个账号 · 新领 <b>' + gained + '</b> 分' + (issues ? ' · ' + issues + ' 项需关注' : '') + '</div>';\r\n  html += '<div class=\"ci-list\">';\r\n  results.forEach(function (r) {\r\n    var bad = r.needs_attention || /REJECTED|FAIL|ERROR/i.test(r.result || '');\r\n    html += '<div class=\"ci-row ' + (bad ? 'bad' : 'ok') + '\">' +\r\n      '<span class=\"ci-name\">' + esc(r.account || r.uid_hint || '账号') + '</span>' +\r\n      '<span class=\"ci-res\">' + esc(r.result || '—') + '</span>' +\r\n      '<span class=\"ci-gain\">+' + (Number(r.credits_gained) || 0) + '</span></div>' +\r\n      '<div class=\"ci-report\">' + esc(r.report || '') + '</div>';\r\n  });\r\n  ipRows.forEach(function (r) {\r\n    html += '<div class=\"ci-row ' + (r.ok ? 'ok' : 'bad') + '\">' +\r\n      '<span class=\"ci-name\">' + esc(r.name || r.uid || '账号') + '</span>' +\r\n      '<span class=\"ci-res\">' + esc(r.ok ? (r.claimed ? '签到成功' : '今日已签') : '未成功') + '</span>' +\r\n      '<span class=\"ci-gain\">' + (r.ok ? '+' + (r.credit || 100) : '—') + '</span></div>' +\r\n      '<div class=\"ci-report\">' + esc(r.msg || '') + '</div>';\r\n  });\r\n  return html + '</div>';\r\n}\r\n\r\nfunction statusBoxHtml() {\r\n  var r = state.checkinResult;\r\n  if (!r) return '<div class=\"checkin-status\" id=\"checkinStatus\" style=\"display:none\"></div>';\r\n  if (r.kind === 'run') return '<div class=\"checkin-status run\" id=\"checkinStatus\">' + esc(r.msg || '签到执行中…') + '</div>';\r\n  if (r.kind === 'err') return '<div class=\"checkin-status err\" id=\"checkinStatus\">' + esc(r.msg || '签到失败') + '</div>';\r\n  return '<div class=\"checkin-status done\" id=\"checkinStatus\">' + checkinResultHtml(r.job, r.inpage) + '</div>';\r\n}\r\n\r\n// 拉活跃状态后刷新当前视图（签到中心需要）\r\nfunction refreshActivity() {\r\n  loadActivity(function () {\r\n    if (state.view === 'checkin') render('checkin');\r\n  });\r\n}\r\n\r\nfunction renderCheckinResults(j, inpage) {\r\n  state.checkinResult = { kind: 'done', job: j, inpage: inpage };\r\n  var box = $('#checkinStatus');\r\n  if (box) { box.style.display = 'block'; box.className = 'checkin-status done'; box.innerHTML = checkinResultHtml(j, inpage); }\r\n  var rows = (j && j.results) || [];\r\n  var gained = rows.reduce(function (s, r) { return s + (Number(r.credits_gained) || 0); }, 0);\r\n  var issues = rows.filter(function (r) { return r.needs_attention; });\r\n  var okCount = rows.filter(function (r) { return !r.needs_attention; }).length;\r\n  // 页内直签结果并入统计：只有官方接口真正确认，才算这个账号签到成功\r\n  var ipRows = (inpage && inpage.results) || [];\r\n  var ipOk = ipRows.filter(function (r) { return r.ok; }).length;\r\n  var ipFail = ipRows.filter(function (r) { return !r.ok; });\r\n  var total = rows.length + ipRows.length;\r\n  var done = okCount + ipOk;\r\n  var bad = false, msg;\r\n  if (!total) { msg = t('签到未执行：引擎没有返回任何账号结果', 'Check-in did not run: engine returned no account results'); bad = true; }\r\n  else if (ipFail.length) { msg = t('签到未全部成功：' + done + '/' + total + ' 个账号成功，失败：' + ipFail.map(function (r) { return r.name; }).join('、'), 'Not all succeeded: ' + done + '/' + total + ' (' + ipFail.map(function (r) { return r.name; }).join(', ') + ' failed)'); bad = true; }\r\n  else { msg = t('签到完成：' + done + '/' + total + ' 个账号确认成功', 'Done: ' + done + '/' + total + ' accounts confirmed'); }\r\n  toast(msg, bad);\r\n}\r\n\r\nfunction doRefreshBal() {\r\n  trigger('__wb_balances__');\r\n  toast('正在刷新各账号余额…');\r\n  setTimeout(function () { loadData(state.view); }, 4500);\r\n}\r\n\r\n// 积分明细页刷新：先让引擎实时重查各账号余额，再回填积分数据\r\nfunction doRefreshPoints() {\r\n  trigger('__wb_balances__');\r\n  state._balReqAt = Date.now();\r\n  toast(t('正在拉取各账号实时余额，请稍候…', 'Fetching live balances, please wait…'));\r\n  setTimeout(function () { loadData(state.view); }, 5000);\r\n}\r\n\r\n/* ---------- 启动 ---------- */\r\n// 更新提示：打开更新链接 / 关闭提示\r\nfunction openUpdateUrl() {\r\n  var ui = state.updateInfo;\r\n  if (ui && ui.url) fetch('/__wb_open_update__?url=' + encodeURIComponent(ui.url)).catch(function () {});\r\n}\r\nfunction dismissUpdate() {\r\n  state.updateInfo = null;\r\n  if (state.view === 'overview') render('overview');\r\n}\r\n// 启动闪屏：先只展示加载界面，数据就绪（至少 1.2s）后淡出，工具界面随后出现\r\nfunction wbSplashHide(force) {\r\n  var el = document.getElementById('wbSplash');\r\n  if (!el || el.classList.contains('hide')) return;\r\n  var waited = Date.now() - (state._bootAt || Date.now());\r\n  var fire = function () {\r\n    el.classList.add('hide');\r\n    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 500);\r\n  };\r\n  if (force || waited >= 1200) fire();\r\n  else setTimeout(fire, 1200 - waited);\r\n}\r\nstate._bootAt = Date.now();\r\nsetTimeout(function () { wbSplashHide(true); }, 6000); // 兜底：任何情况下闪屏最多 6s\r\nwindow.render = render;\r\nwindow.state = state;\r\nwindow.loadData = loadData;\r\nwindow.enterLogin = enterLogin;\r\nwindow.switchLoginTab = switchLoginTab;\r\nwindow.currentLoginPartition = currentLoginPartition;\r\nwindow.openUpdateUrl = openUpdateUrl;\r\nwindow.dismissUpdate = dismissUpdate;\r\n$$('.nav-item').forEach(function (n) {\r\n  n.onclick = function () {\r\n    if (n.dataset.view === 'login') enterLogin();\r\n    else { render(n.dataset.view); loadData(n.dataset.view); }\r\n  };\r\n});\r\nrender('overview');\r\nloadData('overview');\r\n// 开屏即拉实时余额：启动时立刻触发引擎实时重查（不等用户点刷新），4.5 秒后回填\r\ntrigger('__wb_balances__');\r\nsetTimeout(function () { if (state.view === 'overview') loadData('overview'); }, 4500);\r\nsetInterval(function () { if (state.view !== 'login') loadData(state.view); }, 60000);\r\n\r\nif (window.wbShell && window.wbShell.onGrabDone) {\r\n  window.wbShell.onGrabDone(function (r) {\r\n    if (!r || !r.ok) { toast('抓取失败：' + ((r && r.msg) || '未找到登录凭据'), true); return; }\r\n    toast('账号已成功写入');\r\n    loadData('overview');\r\n    // 关键：扫码成功后必须重新拉账号列表，否则顶部标签还是旧缓存（看不到新账号）\r\n    var before = (state.loginAccounts || []).map(function (a) { return a.uid; });\r\n    loadLoginAccounts(function () {\r\n      var list = state.loginAccounts || [];\r\n      var added = list.filter(function (a) { return before.indexOf(a.uid) < 0; });\r\n      if (state.view === 'login') {\r\n        if (added.length) {\r\n          var fresh = added[added.length - 1];\r\n          state.loginTab = 'acc:' + fresh.key;   // 自动切到刚扫出来的账号专属浏览器\r\n          render('login');\r\n          toast('已识别新账号：' + (fresh.name || fresh.uid.slice(0, 8)));\r\n          state.avatarSwept = false;   // 新账号没有头像，回到总览页时自动补扫\r\n        }\r\n        // 无新增账号时不重渲染：否则会重新挂载登录视图，造成闪屏。头像/名称变化由 meta-updated 处理。\r\n      }\r\n    }, true);\r\n  });\r\n}\r\n// 头像/昵称自动识别完成：只刷新标签与数据，不重挂载登录视图（避免闪屏）\r\nif (window.wbShell && window.wbShell.onMetaUpdated) {\r\n  window.wbShell.onMetaUpdated(function (r) {\r\n    state.loginAccounts = null;\r\n    loadLoginAccounts(function () {\r\n      if (state.view === 'login') {\r\n        var tabs = document.querySelector('.login-tabs');\r\n        if (tabs) tabs.outerHTML = loginTabsHtml();\r\n      } else {\r\n        loadData(state.view);\r\n      }\r\n    }, true);\r\n  });\r\n}\r\nif (window.wbShell && window.wbShell.onLoginCleared) {\r\n  window.wbShell.onLoginCleared(function (r) {\r\n    if (r && r.ok) {\r\n    toast('已清除，正在重新加载扫码页…');\r\n    if (window.wbShell && window.wbShell.reloadLoginView) setTimeout(function () { window.wbShell.reloadLoginView(); }, 300);\r\n    } else {\r\n      toast('清除失败：' + ((r && r.msg) || '未知错误'), true);\r\n    }\r\n  });\r\n}\r\n\r\n// 关闭确认弹窗（应用内样式，替代系统原生对话框）：点 X 时由壳层调起\r\nwindow.__wbShowClosePrompt = function () {\r\n  if (document.getElementById('wbCloseMask')) return 'shown';\r\n  var mask = document.createElement('div');\r\n  mask.className = 'modal-mask';\r\n  mask.id = 'wbCloseMask';\r\n  mask.innerHTML = '<div class=\"modal-box\"><h3>' + t('关闭工作台', 'Close Workbench') + '</h3>' +\r\n    '<div class=\"sub\">' + t('已开启自动每日签到，选择「后台运行」会最小化到任务栏托盘（屏幕右下角），' +\r\n      '签到与派猫猫旅行照常执行；选择「彻底退出」会关闭引擎并退出应用。', 'Auto check-in keeps running in the tray, or quit completely.') + '</div>' +\r\n    '<label class=\"wb-close-remember\" style=\"display:flex;align-items:center;gap:8px;margin:14px 0 4px;cursor:pointer;user-select:none\">' +\r\n    '<input type=\"checkbox\" id=\"wbCloseRemember\" style=\"width:16px;height:16px;accent-color:var(--accent,#4f8cff)\">' +\r\n    '<span style=\"font-size:13px\">' + t('记住我的选择，下次不再询问', 'Remember my choice') + '</span></label>' +\r\n    '<div class=\"modal-actions\">' +\r\n    '<button class=\"btn btn-ghost btn-sm\" id=\"wbCloseCancel\">' + t('取消', 'Cancel') + '</button>' +\r\n    '<button class=\"btn btn-ghost btn-sm\" id=\"wbCloseQuit\">' + t('彻底退出', 'Quit') + '</button>' +\r\n    '<button class=\"btn btn-primary btn-sm\" id=\"wbCloseTray\">' + t('后台运行', 'To Tray') + '</button>' +\r\n    '</div></div>';\r\n  document.body.appendChild(mask);\r\n  function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }\r\n  function choose(choice) {\r\n    var remember = !!(mask.querySelector('#wbCloseRemember') && mask.querySelector('#wbCloseRemember').checked);\r\n    close();\r\n    fetch('/__wb_close_choice__', {\r\n      method: 'POST', headers: { 'Content-Type': 'application/json' },\r\n      body: JSON.stringify({ choice: choice, remember: remember })\r\n    }).catch(function () {});\r\n    if (remember) toast(choice === 'tray' ? '已记住：以后点 × 直接后台运行' : '已记住：以后点 × 直接退出');\r\n  }\r\n  mask.querySelector('#wbCloseCancel').onclick = close;\r\n  mask.querySelector('#wbCloseTray').onclick = function () { choose('tray'); };\r\n  mask.querySelector('#wbCloseQuit').onclick = function () { choose('quit'); };\r\n  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });\r\n  return 'shown';\r\n};\r\n";

// ---------- 账号元数据：自定义名称 / 头像 ----------
function readJsonBody(req) {
  return new Promise(function (resolve, reject) {
    var body = '';
    req.on('data', function (c) { body += c; if (body.length > 1048576) req.destroy(); });
    req.on('end', function () { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
// 头像/昵称/自定义标记存独立文件：引擎重写 accounts.json 时不会丢弃这些字段
const META_FILE = path.join(ACCOUNTS_DIR, 'account_meta.json');
function readMeta() {
  try { return JSON.parse(fs.readFileSync(META_FILE, 'utf-8')); } catch (_) { return {}; }
}
function writeMeta(meta) {
  const tmp = META_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(meta, null, 2), 'utf-8');
  fs.renameSync(tmp, META_FILE);
}
// ---------- 分区↔uid 映射（独立文件，引擎重写 accounts.json 也不丢） ----------
// 扫码登录跑在随机分区（persist:wb-acc-<随机key>）里，登录态 Cookie 只在这个分区；
// 注册表的 partition_key 字段会被引擎回写覆盖丢失 → 丢了就永远找不到该账号的网页会话，
// 头像/昵称抓取和明细接口全部失效。这里用独立映射文件永久记录 key→uid。
const PARTITION_MAP_FILE = path.join(ACCOUNTS_DIR, 'partition_map.json');
function readPartitionMap() {
  try { return JSON.parse(fs.readFileSync(PARTITION_MAP_FILE, 'utf-8')); } catch (_) { return {}; }
}
function recordPartition(key, uid) {
  if (!key || !uid || key === 'default') return;
  try {
    const m = readPartitionMap();
    // 同 uid 换了新分区 → 清掉旧随机分区，只保留最新（uid 派生 key 除外）
    for (const k of Object.keys(m)) {
      if (m[k] === uid && k !== key && k !== String(uid).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24)) delete m[k];
    }
    if (m[key] === uid) return;
    m[key] = uid;
    const tmp = PARTITION_MAP_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(m, null, 2), 'utf-8');
    fs.renameSync(tmp, PARTITION_MAP_FILE);
    logLine(`partition-map: ${key.slice(0, 16)}… -> uid=${String(uid).slice(0, 8)}`);
  } catch (_) {}
}
// uid → 分区 key：独立映射文件优先（登录时写入、引擎清不丢），注册表 partition_key 兜底，
// 最后退回 uid 派生。注册表的 partition_key 曾被引擎回写清空/污染，不能作为第一优先。
function partitionKeyForUid(uid) {
  const m = readPartitionMap();
  for (const k of Object.keys(m)) { if (m[k] === uid) return k; }
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
    const a = (reg.accounts || []).find((x) => x.uid === uid);
    if (a && a.partition_key && a.partition_key !== 'default') return a.partition_key;
  } catch (_) {}
  return String(uid || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 24);
}
// 头像 URL 有效性：域名根路径（无路径）的 URL 是误抓（如老数据里的 COS 裸域名），不能当头像用
function validAvatarUrl(u) {
  if (!u) return false;
  try { return String(new URL(u).pathname).replace(/\/+$/, '').length > 0; } catch (_) { return false; }
}
// ---------- 分区救援扫描：找回映射丢失的老分区登录态 ----------
// 历史 QR 扫码在随机分区留有登录 Cookie，但映射可能丢失（引擎清注册表 partition_key 的老问题），
// 账号打开时按 uid 派生 key 找不到 Cookie → 被判"未登录"要求重新扫码。
// 启动后扫描 Partitions 目录：有 workbuddy.cn 会话 Cookie 且未绑定的分区，开隐藏页面认领 uid 并写入映射。
let rescueRunning = false;
async function rescuePartitions() {
  if (rescueRunning) return;
  rescueRunning = true;
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
    const knownUids = (reg.accounts || []).map((a) => String(a.uid || '').toLowerCase()).filter(Boolean);
    if (!knownUids.length) return;
    const knownNoDash = knownUids.map((u) => u.replace(/-/g, ''));
    const derivedSet = new Set(knownNoDash.map((u) => u.slice(0, 24)));
    const map = readPartitionMap();
    const userData = app.getPath('userData');
    const partsDir = path.join(userData, 'Partitions');
    let keys = [];
    try { keys = fs.readdirSync(partsDir).filter((d) => /^wb-acc-/.test(d)); } catch (_) { return; }
    logLine(`partition-rescue: 开始扫描 ${keys.length} 个分区`);
    for (const dir of keys) {
      const key = dir.replace(/^wb-acc-/, '');
      if (map[key] || derivedSet.has(key)) continue; // 已绑定 / uid 派生分区本就是兜底，跳过
      let hasSession = false;
      try {
        const ses = session.fromPartition('persist:wb-acc-' + key);
        const cookies = await ses.cookies.get({});
        hasSession = cookies.some((c) => (c.name === 'session' || c.name === 'session_2') && c.value &&
          /(^|\.)workbuddy\.cn$/i.test(c.domain || ''));
      } catch (_) {}
      if (!hasSession) continue;
      logLine(`partition-rescue: ${key.slice(0, 16)}… 有会话 Cookie，开页认领`);
      // 开隐藏页面识别这个分区属于哪个账号：页面内容/localStorage 里找已知 uid
      const w = new BrowserWindow({
        show: false, width: 1000, height: 700,
        webPreferences: { partition: 'persist:wb-acc-' + key, contextIsolation: true, nodeIntegration: false }
      });
      let claimed = '';
      try {
        await w.loadURL(APP_HOME_URL);
        for (let t = 0; t < 3 && !claimed; t++) {
          await new Promise((r) => setTimeout(r, 2500));
          try {
            const raw = await w.webContents.executeJavaScript(`(function(){
              var hay = '';
              try { for (var i = 0; i < localStorage.length; i++) { hay += (localStorage.key(i) + '=' + localStorage.getItem(localStorage.key(i)) + ';'); } } catch (e) {}
              try { hay += document.documentElement.innerHTML.slice(0, 300000); } catch (e2) {}
              hay = String(hay).toLowerCase().replace(/-/g, '');
              var uids = ${JSON.stringify(knownNoDash)};
              for (var j = 0; j < uids.length; j++) { if (uids[j] && hay.indexOf(uids[j]) >= 0) return uids[j]; }
              return '';
            })()`);
            claimed = String(raw || '').toLowerCase();
          } catch (_) {}
        }
      } catch (_) {}
      try { w.destroy(); } catch (_) {}
      if (claimed) {
        const full = knownUids.find((u) => u.replace(/-/g, '') === claimed);
        if (full) {
          recordPartition(key, full);
          logLine(`partition-rescue: ${key.slice(0, 16)}… 认领 uid=${full.slice(0, 8)}`);
        }
      }
    }
  } catch (e) {
    logLine('partition-rescue error: ' + String(e.message || e).slice(0, 100));
  } finally {
    rescueRunning = false;
    logLine('partition-rescue: 扫描结束');
  }
}
// 账号名唯一化：引擎按「账号名」索引账号，名字重复时直接拒绝执行签到
// （引擎返回：账号清单里有重复的账号名「xxx」）→ 三个账号全部签不上。
// 服务端昵称可能天然重复（例如两个账号昵称都叫「，」），这里给重名的加短 uid 后缀。
function ensureUniqueAccountNames() {
  try {
    const regPath = path.join(ACCOUNTS_DIR, 'accounts.json');
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
    const list = reg.accounts || [];
    const seen = new Map();
    let changed = false;
    for (const a of list) {
      const base = String(a.name || '').trim() || ('账号-' + String(a.uid || '').slice(0, 8));
      let name = base;
      if (seen.has(name)) {
        const suffix = String(a.uid || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 4);
        name = base + '·' + suffix;
        let n = 2;
        while (seen.has(name)) { name = base + '·' + suffix + '-' + n; n++; }
      }
      seen.set(name, true);
      if (a.name !== name) {
        logLine(`account-name unique: "${a.name}" -> "${name}"`);
        a.name = name;
        changed = true;
      }
    }
    if (changed) fs.writeFileSync(regPath, JSON.stringify(reg, null, 2), 'utf-8');
    return changed;
  } catch (e) {
    logLine('ensureUniqueAccountNames error: ' + String(e.message || e).slice(0, 80));
    return false;
  }
}
function patchAccountMeta(uid, patch) {
  try {
    // name 是引擎字段，直接写 accounts.json；其余（avatar/nickname/custom_name）写独立 meta 文件
    const regPath = path.join(ACCOUNTS_DIR, 'accounts.json');
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
    const acc = (reg.accounts || []).find(function (a) { return a.uid === uid; });
    if (!acc) return { ok: false, msg: '账号不存在' };
    const meta = readMeta();
    const cur = meta[uid] || {};
    let nameChanged = false;
    Object.keys(patch).forEach(function (k) {
      if (k === 'name') {
        // 写入前保证与其它账号不重名：引擎按账号名索引，重名会直接拒绝执行签到
        const others = (reg.accounts || []).filter((x) => x.uid !== uid).map((x) => String(x.name || ''));
        let nm = String(patch[k] || '').trim();
        if (others.indexOf(nm) >= 0) {
          const suf = String(uid || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 4);
          let cand = nm + '·' + suf; let i = 2;
          while (others.indexOf(cand) >= 0) { cand = nm + '·' + suf + '-' + i; i++; }
          logLine(`account-name unique on write: "${nm}" -> "${cand}"`);
          nm = cand;
        }
        acc.name = nm; nameChanged = true;
      }
      else cur[k] = patch[k];
    });
    if (nameChanged) fs.writeFileSync(regPath, JSON.stringify(reg, null, 2), 'utf-8');
    meta[uid] = cur;
    writeMeta(meta);
    return { ok: true, name: acc.name, avatar: cur.avatar || '' };
  } catch (e) { return { ok: false, msg: String(e.message || e).slice(0, 100) }; }
}
// uid 归一化：完整 uuid / 短 hex 统一取前 8 位 hex，保证 account_stats.json 与引擎账号表能对上
function normUid8(u) {
  let uk = String(u || '').toLowerCase().replace(/…$/, '').trim();
  const m = uk.match(/^([0-9a-f]{8,})/);
  return m ? m[1].slice(0, 8) : uk.slice(0, 8);
}
// 读引擎本地签到历史 account_stats.json，按归一化 uid 建索引（同 uid 多条目取 checked_at 最新）
function buildAsByUid() {
  let asData = {};
  try { asData = JSON.parse(fs.readFileSync(path.join(ENGINE_DATA_DIR, 'account_stats.json'), 'utf-8')); } catch (_) {}
  const asByUid = {};
  Object.keys(asData.accounts || {}).forEach((k) => {
    const v = asData.accounts[k];
    const raw = String(v.uid || '');
    const uid = raw ? normUid8(raw) : (normUid8(k) || '');
    // 只取有签到历史数据的条目（total 非 null），跳过空壳条目（如仅名字无数据的「，」）
    if (uid && v.total != null) {
      // 同 uid 多条目（改名/重复绑定）时取 checked_at 最新的一条
      const cur = asByUid[uid];
      if (!cur || String(v.checked_at || '') > String(cur.checked_at || '')) asByUid[uid] = v;
    }
  });
  return asByUid;
}
// /__wb_stats__ 成功响应缓存：引擎异常时兜底返回，保证签到天数不因一次请求失败清零。
// 内存缓存（5 分钟）+ 磁盘缓存（重启后仍可用）：启动先读磁盘旧缓存垫底，成功响应随时落盘。
let lastGoodStats = null;
function statsCacheFile() { return path.join(APP_DATA || '.', 'stats_cache.json'); }
function saveStatsCache(body) {
  try {
    const tmp = statsCacheFile() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ at: Date.now(), body }), 'utf-8');
    fs.renameSync(tmp, statsCacheFile());
  } catch (_) {}
}
function loadStatsCache() {
  try {
    const j = JSON.parse(fs.readFileSync(statsCacheFile(), 'utf-8'));
    if (j && j.body) lastGoodStats = { at: Number(j.at) || 0, body: j.body };
  } catch (_) {}
}

function accountByPartitionKey(key) {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
    return (reg.accounts || []).find(function (a) {
      const ck = a.partition_key || String(a.uid || a.name).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24);
      return ck === key;
    }) || null;
  } catch (_) { return null; }
}

// 从账号专属浏览器页面识别头像和昵称（抓不到时保持空，界面回退首字母）
const AVATAR_SCRIPT = `(function(uidNorm){
  try {
    var urls = [];
    var nicks = [];       // 高优先级：侧边栏「个人版」锚点前面的用户名
    var hintNicks = [];   // 次优先：class/id 含 nick/userName 的元素文本
    var altNicks = [];    // 最低优先：img alt，极易误抓（Buddy 伙伴名/Logo），仅作兜底
    function abs(u){
      if(!u) return '';
      try { return new URL(u, location.href).href; } catch(e){ return u; }
    }
    function badNick(s){
      return !s || s.length < 2 || s.length > 20 ||
        /logo|图标|加载中|请登录|^登录$|^注册$|workbuddy|工作台|套餐|积分|成长|账单|发票|api|礼品|设置|签到|能量/i.test(s) ||
        /^https?:|^data:/i.test(s);
    }
    // 侧边栏用户区（实测 DOM）：
    //   <div class="user-info__name-section">
    //     <span class="user-info__name">用户名</span>
    //     <span class="user-info__personal-badge">个人版</span>
    //   </div>
    // 用户名就在 .user-info__name 里，原样取回（服务端给什么就是什么，连标点也不过滤）。
    // 找不到该元素时退到「个人版」锚点解析（用户名与「个人版」分属兄弟元素的情况）。
    function deepQueryCls(root, re, depth) {
      if (!root || depth > 8) return null;
      try {
        var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (var i = 0; i < all.length; i++) {
          var el = all[i];
          var cls = (el.className && typeof el.className === 'string') ? el.className : '';
          if (cls && re.test(cls)) return el;
          if (el.shadowRoot) { var r = deepQueryCls(el.shadowRoot, re, depth + 1); if (r) return r; }
        }
      } catch (e) {}
      return null;
    }
    // 侧边栏用户区形如「用户名，个人版」/「用户名 个人版」/「用户名\\n个人版」，
    // 用户名在「个人版」前面——这是次级兜底（Buddy 伙伴名如「暗影喵」绝不能当用户名）
    function pickBeforePersonal(t) {
      t = (t || '').replace(/\\s+/g, ' ').trim();
      if (!t || t.length > 40 || t.indexOf('个人版') < 0) return '';
      var name = t.slice(0, t.indexOf('个人版')).trim();
      name = name.replace(/[，,·|:：\\s\\-—]+$/g, '').trim();
      if (name && name.length <= 20 && !/^个人版/.test(name)) return name;
      return '';
    }
    function fromPersonalTag(root, depth) {
      if (!root || depth > 8) return '';
      try {
        var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (var i = 0; i < all.length && i < 1500; i++) {
          var el = all[i];
          var t = (el.textContent || '').replace(/\\s+/g, ' ').trim();
          // 叶子文本恰好是「个人版」时，用户名可能在相邻兄弟里 → 用父级文本再解析一次
          if (el.children.length === 0 && t === '个人版') {
            var p = pickBeforePersonal(el.parentElement && el.parentElement.textContent);
            if (p) return p;
            var gp = pickBeforePersonal(el.parentElement && el.parentElement.parentElement && el.parentElement.parentElement.textContent);
            if (gp) return gp;
          }
          if (t && t.indexOf('个人版') >= 0 && t.length <= 40) {
            var name = pickBeforePersonal(t);
            if (name) return name;
          }
          if (el.shadowRoot) { var r2 = fromPersonalTag(el.shadowRoot, depth + 1); if (r2) return r2; }
        }
      } catch (e) {}
      return '';
    }
    function collect(root, depth) {
      if (!root || depth > 8) return;
      try {
        var imgs = root.querySelectorAll ? root.querySelectorAll('img') : [];
        for (var i = 0; i < imgs.length; i++) {
          urls.push(abs(imgs[i].currentSrc || imgs[i].src || ''));
          var alt = (imgs[i].getAttribute('alt') || '').trim();
          if (alt && !badNick(alt)) altNicks.push(alt);
        }
      } catch (e) {}
      try {
        var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
        for (var n = 0; n < all.length && n < 1200; n++) {
          var el = all[n];
          try {
            var bg = getComputedStyle(el).backgroundImage || '';
            var m = bg.match(/url\\(["']?([^"')]+)["']?\\)/i);
            if (m) urls.push(abs(m[1]));
          } catch (e2) {}
          var cls = ((el.className && String(el.className)) || '') + ' ' + (el.id || '');
          var t = (el.textContent || '').trim();
          if (t && !badNick(t) && el.children.length === 0 &&
              /nick(n?ame)?|user.?name|user.?nick|account.?name/i.test(cls)) {
            hintNicks.push(t);
          }
          if (el.shadowRoot) collect(el.shadowRoot, depth + 1);
        }
      } catch (e) {}
    }
    // 用户名优先取侧边栏 .user-info__name（官方 DOM 实测），退到「个人版」锚点
    var unameEl = null;
    try { unameEl = document.querySelector('.user-info__name'); } catch (e) {}
    if (!unameEl) unameEl = deepQueryCls(document, /user-info__name/i, 0);
    var uname = '';
    var unameVia = '';
    if (unameEl) {
      var ut = (unameEl.textContent || '').replace(/\\s+/g, ' ').trim();
      if (ut && ut.length <= 20) { uname = ut; unameVia = 'user-info__name'; }
    }
    if (!uname) {
      var ptag = fromPersonalTag(document, 0);
      if (ptag) { uname = ptag; unameVia = 'personal-tag'; }
    }
    var personal = unameVia;
    collect(document, 0);
    var uniq = function(a){ var s={},o=[]; a.forEach(function(x){ if(x&&!s[x]){s[x]=1;o.push(x);} }); return o; };
    urls = uniq(urls);
    var cand = urls.filter(function (s) {
      return s && s.indexOf('data:') !== 0 && s.length < 1200 &&
        (/avatar|headimg|head_img|profile|user.?icon|attachments\\/[0-9a-f-]{20,}/i.test(s));
    });
    var best = '';
    if (uidNorm) {
      for (var k = 0; k < cand.length; k++) {
        if (cand[k].replace(/-/g, '').indexOf(uidNorm) >= 0) { best = cand[k]; break; }
      }
    }
    var nick = uname || uniq(hintNicks)[0] || uniq(altNicks)[0] || '';
    return JSON.stringify({ avatar: best || cand[0] || '', nickname: nick, personal: !!personal, via: unameVia });
  } catch (e) { return JSON.stringify({ avatar: '', nickname: '' }); }
})('__UID__')`;
function grabAccountAvatar(view, partition) {
  const key = partition && partition.replace('persist:wb-acc-', '');
  if (!key || !viewAlive(view)) return;
  // 注册表按分区 key 找；找不到（引擎回写丢 partition_key）→ 独立映射文件兜底
  let cur = accountByPartitionKey(key);
  if (!cur) {
    const mappedUid = readPartitionMap()[key];
    if (mappedUid) {
      try {
        const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
        cur = (reg.accounts || []).find((a) => a.uid === mappedUid) || null;
      } catch (_) {}
    }
  }
  if (!cur) return;
  const code = AVATAR_SCRIPT.replace('__UID__', String(cur.uid || '').replace(/-/g, ''));
  view.webContents.executeJavaScript(code).then(function (raw) {
    let d = {}; try { d = JSON.parse(raw || '{}'); } catch (_) {}
    if (d.avatar && !validAvatarUrl(d.avatar)) d.avatar = '';
    if (!d.avatar && !d.nickname) return;
    // 重新读取最新注册表，避免覆盖用户刚刚自定义的名称
    const acc = accountByPartitionKey(key);
    if (!acc) return;
    const meta = (function () { try { return readMeta()[acc.uid] || {}; } catch (_) { return {}; } })();
    const patch = {};
    if (d.avatar && meta.avatar !== d.avatar) patch.avatar = d.avatar;
    if (d.nickname && d.personal) {
      // 只认「个人版」锚点来源（真实用户名）。alt/类名/客户端解密等兜底来源都可能是
      // Buddy 伙伴名（暗影喵/大圣喵）或乱码（，），一律不写入——宁缺毋滥。
      if (meta.nickname !== d.nickname) patch.nickname = d.nickname;
      if (!acc.custom_name && acc.name !== d.nickname) patch.name = d.nickname;
    }
    if (!Object.keys(patch).length) return;
    const out = patchAccountMeta(acc.uid, patch);
    logLine(`avatar grab: uid=${String(acc.uid).slice(0, 8)} patch=${Object.keys(patch).join(',')} ok=${out.ok}`);
    if (out.ok) notifyShell('meta-updated', { uid: acc.uid });
  }).catch(function () {});
}

const shellServer = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const url = req.url.split('?')[0];
  const method = req.method;
  const t0 = Date.now();
  res.on('finish', () => {
    logLine(`http ${method} ${url.slice(0, 40)} -> ${res.statusCode} (${Date.now() - t0}ms)`);
  });

  // CSP：放行内联与同源脚本（双保险：脚本已外置，此处兜底）
  res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' http://127.0.0.1:* https:; script-src 'self' 'unsafe-inline' https:; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https:; connect-src 'self' http://127.0.0.1:* https:");

  // UI 首页
  if (url === '/' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store, max-age=0' });
    res.end(UI_HTML);
    return;
  }
  // UI 脚本（外部文件，避开 Electron 默认 CSP 对内联脚本的拦截）
  if (url === '/ui.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store, max-age=0' });
    res.end(UI_JS);
    return;
  }
  // 应用图标（「关于」面板展示）
  if (url === '/__wb_app_icon__' && method === 'GET') {
    const candidates = [
      path.join(__dirname, 'build', 'icon.ico'),
      path.join(__dirname, 'build'),
      path.join(path.dirname(app.getPath('exe')), 'build', 'icon.ico')
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          const buf = fs.readFileSync(p);
          res.writeHead(200, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'no-store, max-age=0' });
          res.end(buf);
          return;
        }
      } catch (_) {}
    }
    res.writeHead(404); res.end(); return;
  }
  // 启动闪屏图（白底抠出的主体，透明 PNG）
  if (url === '/__wb_splash__' && method === 'GET') {
    const candidates = [
      path.join(__dirname, 'build', 'splash_cat.png'),
      path.join(path.dirname(app.getPath('exe')), 'build', 'splash_cat.png')
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store, max-age=0' });
          fs.createReadStream(p).pipe(res);
          return;
        }
      } catch (_) {}
    }
    res.writeHead(404); res.end(); return;
  }
  // 反馈面板抖音小图标（裁好的圆形透明底 PNG）
  if (url === '/__wb_douyin_icon__' && method === 'GET') {
    const candidates = [
      path.join(__dirname, 'build', 'douyin.png'),
      path.join(path.dirname(app.getPath('exe')), 'build', 'douyin.png')
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store, max-age=0' });
          fs.createReadStream(p).pipe(res);
          return;
        }
      } catch (_) {}
    }
    res.writeHead(404); res.end(); return;
  }
  // 反馈面板 GitHub 小图标（黑盘白猫圆形 PNG）
  if (url === '/__wb_github_icon__' && method === 'GET') {
    const candidates = [
      path.join(__dirname, 'build', 'github.png'),
      path.join(path.dirname(app.getPath('exe')), 'build', 'github.png')
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store, max-age=0' });
          fs.createReadStream(p).pipe(res);
          return;
        }
      } catch (_) {}
    }
    res.writeHead(404); res.end(); return;
  }
  // GitHub 仓库外链：反馈面板点 GitHub 图标时打开本项目开源仓库
  if (url === '/__wb_open_github__' && method === 'GET') {
    try {
      const { shell } = require('electron');
      shell.openExternal('https://github.com/misstep-1998/workbuddy-multi-account-workbench');
      logLine('github repo opened from feedback panel');
    } catch (e) { logLine('github open failed: ' + String(e).slice(0, 80)); }
    res.writeHead(204); res.end();
    return;
  }
  // 应用 Logo（PSD 抠好的透明底头像，用于反馈页展示）
  if (url === '/__wb_logo__' && method === 'GET') {
    const candidates = [
      path.join(__dirname, 'build', 'splash_cat.png'),
      path.join(path.dirname(app.getPath('exe')), 'build', 'splash_cat.png')
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) {
          res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store, max-age=0' });
          fs.createReadStream(p).pipe(res);
          return;
        }
      } catch (_) {}
    }
    res.writeHead(404); res.end(); return;
  }
  // 问题反馈：POST 提交（本地保存最近 50 条），GET 查列表
  if (url === '/__wb_feedback__') {
    if (method === 'POST') {
      readJsonBody(req).then((b) => {
        const text = String(b.text || b.feedback || '').trim().slice(0, 1000);
        const contact = String(b.contact || '').trim().slice(0, 100);
        if (!text) { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, msg: '反馈内容不能为空' })); return; }
        const fp = path.join(APP_DATA, 'feedback.json');
        let list = [];
        try { list = JSON.parse(fs.readFileSync(fp, 'utf-8')).list || []; } catch (_) {}
        list.push({ at: new Date().toISOString(), text, contact });
        list = list.slice(-50);
        try { fs.writeFileSync(fp, JSON.stringify({ list }, null, 2), 'utf-8'); } catch (_) {}
        logLine('feedback submitted: ' + text.slice(0, 40));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      }).catch(() => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, msg: '提交失败' }));
      });
      return;
    }
    try {
      const fp = path.join(APP_DATA, 'feedback.json');
      const list = JSON.parse(fs.readFileSync(fp, 'utf-8')).list || [];
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ list: list.slice().reverse() }));
    } catch (_) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ list: [] }));
    }
    return;
  }
  // 抖音主页外链：反馈面板点抖音图标时打开用户抖音主页
  if (url === '/__wb_open_douyin__' && method === 'GET') {
    try {
      const { shell } = require('electron');
      shell.openExternal('https://v.douyin.com/24wF0jBdiEw/');
      logLine('douyin profile opened from feedback panel');
    } catch (e) { logLine('douyin open failed: ' + String(e).slice(0, 80)); }
    res.writeHead(204); res.end();
    return;
  }
  // 版本检查：GET 远程版本文件（JSON：{version, url, note}），对比本地 APP_VERSION
  if (url === '/__wb_check_update__' && method === 'GET') {
    (async () => {
      try {
        const remoteUrl = process.env.WB_UPDATE_URL || 'https://raw.githubusercontent.com/misstep-1998/workbuddy-multi-account-workbench/main/version.json';
        const https = require('https');
        const j = await new Promise((resolve, reject) => {
          const r = https.get(remoteUrl, { timeout: 8000 }, (res) => {
            let b = ''; res.on('data', (c) => { b += c; });
            res.on('end', () => { try { resolve(JSON.parse(b)); } catch (_) { resolve(null); } });
          });
          r.on('timeout', () => { try { r.destroy(); } catch (_) {} reject(new Error('timeout')); });
          r.on('error', reject);
        });
        if (!j || !j.version) { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ latest: null })); return; }
        const local = APP_VERSION.replace(/^v/, '');
        const remote = String(j.version).replace(/^v/, '');
        const parts = (v) => v.split('.').map((x) => parseInt(x, 10) || 0);
        const [a, b] = [parts(local), parts(remote)];
        let newer = false;
        for (let i = 0; i < Math.max(a.length, b.length); i++) {
          const av = a[i] || 0, bv = b[i] || 0;
          if (bv > av) { newer = true; break; }
          if (bv < av) break;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ latest: newer ? j : null, local: APP_VERSION, remote: j.version }));
      } catch (_) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ latest: null, error: 'check failed' }));
      }
    })();
    return;
  }
  // 打开更新链接：点"查看更新"时打开远程版本文件里的 url
  if (url.startsWith('/__wb_open_update__') && method === 'GET') {
    try {
      const u = new URL(url, 'http://x'); const target = u.searchParams.get('url') || '';
      if (target) {
        const { shell } = require('electron');
        shell.openExternal(target);
        logLine('update url opened: ' + target.slice(0, 60));
      }
    } catch (e) { logLine('update open failed: ' + String(e).slice(0, 80)); }
    res.writeHead(204); res.end();
    return;
  }
  // 登录页诊断探针（临时）：驱动到扫码登录→新账号标签，回报渲染端测量数据
  if (url === '/__wb_login_probe__' && method === 'GET') {
    try {
      const out = await mainWindow.webContents.executeJavaScript(`(async () => {
        try {
          if (state.view !== 'login') render('login');
          await new Promise(r => setTimeout(r, 1500));
          if (state.loginTab !== 'new') switchLoginTab('new');
          await new Promise(r => setTimeout(r, 4000));
          const box = document.getElementById('loginWvBox');
          const r = box ? box.getBoundingClientRect() : null;
          return JSON.stringify({
            view: state.view, tab: state.loginTab, part: state.loginPartition || '',
            box: r ? { y: Math.round(r.y), h: Math.round(r.height), w: Math.round(r.width) } : null,
            ih: window.innerHeight, sc: (document.getElementById('view') || {}).scrollTop || 0,
            last: (typeof syncLoginViewRect !== 'undefined' && syncLoginViewRect._last) || null,
            hid: (typeof syncLoginViewRect !== 'undefined' && syncLoginViewRect._hid) || 0,
            fnSrc: (typeof syncLoginViewRect !== 'undefined') ? String(syncLoginViewRect).slice(0, 260) : 'UNDEFINED',
            hideLog: window.__wbHideLog || []
          });
        } catch (e) { return JSON.stringify({ err: String(e) }); }
      })()`, true);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(out);
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ err: String(e).slice(0, 200) }));
    }
    return;
  }
  // 自定义账号名称
  if (url === '/api/account/rename' && method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const name = String(b.name || '').trim().slice(0, 24);
      if (!b.uid || !name) throw new Error('缺少 uid 或名称');
      const out = patchAccountMeta(b.uid, { name, custom_name: true });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, msg: String(e.message || e).slice(0, 100) }));
    }
    return;
  }
  // 删除账号：清空凭据文件、浏览器分区数据、注册表条目、meta 记录
  if (url === '/api/account/delete' && method === 'POST') {
    try {
      const b = await readJsonBody(req);
      if (!b.uid) throw new Error('缺少 uid');
      const regPath = path.join(ACCOUNTS_DIR, 'accounts.json');
      const reg = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
      const acc = (reg.accounts || []).find((a) => a.uid === b.uid);
      if (!acc) throw new Error('账号不存在');
      // 1. 删除凭据文件
      if (acc.credential) {
        const credPath = path.join(ACCOUNTS_DIR, acc.credential);
        try { fs.unlinkSync(credPath); } catch (_) {}
      }
      // 2. 清空浏览器分区数据（Cookie/localStorage/缓存）
      const key = acc.partition_key || String(acc.uid || '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 24);
      const partName = 'persist:wb-acc-' + key;
      try {
        const ses = session.fromPartition(partName);
        const cookies = await ses.cookies.get({});
        for (const c of cookies) { try { await ses.cookies.remove(c.domain, c.path, c.name); } catch (_) {} }
      } catch (_) {}
      // 3. 从注册表移除
      reg.accounts = reg.accounts.filter((a) => a.uid !== b.uid);
      const tmp = regPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(reg, null, 2), 'utf-8');
      fs.renameSync(tmp, regPath);
      // 4. 删除 meta 记录
      const meta = readMeta();
      delete meta[b.uid];
      writeMeta(meta);
      logLine(`account deleted: uid=${b.uid.slice(0, 8)} partition=${partName}`);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, name: acc.name }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, msg: String(e.message || e).slice(0, 100) }));
    }
    return;
  }
  // 头像/昵称（由账号专属浏览器自动识别）
  if (url === '/api/account/meta' && method === 'POST') {
    try {
      const b = await readJsonBody(req);
      const patch = {};
      if (b.avatar) patch.avatar = String(b.avatar).slice(0, 800);
      if (b.nickname) patch.nickname = String(b.nickname).slice(0, 30);
      if (!b.uid || !Object.keys(patch).length) throw new Error('缺少 uid 或元数据');
      const out = patchAccountMeta(b.uid, patch);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, msg: String(e.message || e).slice(0, 100) }));
    }
    return;
  }
  // 返回完整账号 uid 列表（供前端为每个账号生成独立隔离的浏览器分区名）
  if (url === '/__wb_accounts_raw__') {
    let list = [];
    try {
      const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
      const meta = readMeta();
      list = (reg.accounts || []).map(function (a) {
        const m = meta[a.uid] || {};
        return { name: a.name, uid: a.uid, avatar: m.avatar || '', nickname: m.nickname || '', custom_name: !!m.custom_name,
          key: partitionKeyForUid(a.uid) };
      });
    } catch (_) {}
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, accounts: list }));
    return;
  }
  // 壳配置：签到模式（manual 手动 / auto 自动+托盘常驻）
  if (url === '/__wb_shell_config__' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, config: readShellCfg() }));
    return;
  }
  if (url === '/__wb_shell_config__' && method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', () => {
      const cfg = readShellCfg();
      try {
        const patch = JSON.parse(body || '{}') || {};
        if (patch.checkinMode === 'manual' || patch.checkinMode === 'auto') cfg.checkinMode = patch.checkinMode;
        if (patch.greetMode === 'manual' || patch.greetMode === 'auto') cfg.greetMode = patch.greetMode;
        if (typeof patch.greetTime === 'string' && /^\d{1,2}:\d{2}$/.test(patch.greetTime)) cfg.greetTime = patch.greetTime;
        if (typeof patch.trayTipShown === 'boolean') cfg.trayTipShown = patch.trayTipShown;
      } catch (_) {}
      writeShellCfg(cfg);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, config: cfg }));
    });
    return;
  }
  // stats 增强：引擎 /api/stats 的 checked 状态可能因账号改名/统计键漂移而丢失（明明已签却显示未签）。
  // 这里结合 /api/accounts 兜底推断：last_run_at 是今天 且 last_result 为 OK/ALREADY → 今日已签
  // （每日签到奖励固定 +100，若今日获得为 0 则补记 100）
  // 同时读 account_stats.json（引擎本地签到历史），按 uid 匹配补全 total/streak/today
  // 韧性三重保障：①引擎挂了→用本地注册表+account_stats.json 兜底构建；②uid 全短格式归一化匹配；
  // ③成功响应缓存 5 分钟，引擎异常时返回缓存，保证"签到天数"永不因一次请求失败而清零
  if (url === '/__wb_stats__' && method === 'GET') {
    (async () => {
      try {
        let s = null;
        try { s = await engineGet('/api/stats'); } catch (_) { s = null; }
        const today = localDateStr();
        const asByUid = buildAsByUid();
        // 账号列表：引擎活着用引擎；引擎失败用本地注册表兜底（签到历史来自 account_stats.json）
        let list = (s && Array.isArray(s.accounts)) ? s.accounts.map((x) => Object.assign({}, x)) : null;
        if (!list || !list.length) {
          try {
            const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
            list = (reg.accounts || []).map((a) => ({
              uid: normUid8(a.uid), name: a.name || '', credential_exists: true,
              last_result: a.last_result || '', expires_at: a.expires_at || '',
              last_run_at: a.last_run_at || '', active: !!a.active, status: a.status || '', report: a.report || ''
            }));
          } catch (_) {}
        }
        try {
          const acc = await engineGet('/api/accounts');
          const byUid = {};
          (acc.accounts || []).forEach((a) => { byUid[normUid8(a.uid)] = a; });
          (list || []).forEach((x) => {
            const a = byUid[normUid8(x.uid)];
            // 优先从 account_stats.json 补全签到历史
            const as = asByUid[normUid8(x.uid)];
            if (as && as.total != null) {
              x.total = as.total;
              x.today = as.today != null ? as.today : (x.today || 0);
              x.streak = as.streak || 0;
              x.checked = true;
              if (as.checked_at && !x.checked_at) x.checked_at = as.checked_at;
              if (as.report) x.report = as.report;
              return;
            }
            if (!a || x.checked) {
              if (x.checked && !x.total && x.today) x.total = x.today;
              return;
            }
            const runDate = String(a.last_run_at || '').slice(0, 10);
            const rres = String(a.last_result || '').toUpperCase();
            if (runDate === today && (rres === 'OK' || rres.indexOf('ALREADY') >= 0)) {
              x.checked = true;
              if (!x.checked_at) x.checked_at = a.last_run_at;
              if (!x.today) x.today = 100;
              if (!x.total) x.total = x.today;
            }
          });
        } catch (_) {
          // 引擎 /api/accounts 也挂了：account_stats.json 的数据依然可用，直接按 uid 回填
          (list || []).forEach((x) => {
            const as = asByUid[normUid8(x.uid)];
            if (as && as.total != null) {
              x.total = as.total;
              x.today = as.today != null ? as.today : 0;
              x.streak = as.streak || 0;
              x.checked = true;
              if (as.checked_at && !x.checked_at) x.checked_at = as.checked_at;
              if (as.report) x.report = as.report;
            }
          });
        }
        const body = Object.assign({}, s || {}, { bound: (list || []).length, accounts: list });
        lastGoodStats = { at: Date.now(), body };
        saveStatsCache(body);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      } catch (e) {
        // 兜底1：内存缓存（5 分钟内有效），避免签到天数因一次请求失败清零
        if (lastGoodStats && Date.now() - lastGoodStats.at < 5 * 60 * 1000) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(lastGoodStats.body));
          return;
        }
        // 兜底2：磁盘缓存（不限时长，超过 5 分钟标记 degraded 提示数据可能偏旧）
        if (lastGoodStats && lastGoodStats.body) {
          const stale = Date.now() - lastGoodStats.at > 5 * 60 * 1000;
          const body = Object.assign({}, lastGoodStats.body, stale ? { degraded: true } : {});
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(body));
          return;
        }
        // 连缓存都没有：直接读本地文件拼最小可用数据
        try {
          const asByUid = buildAsByUid();
          const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
          const list = (reg.accounts || []).map((a) => {
            const as = asByUid[normUid8(a.uid)];
            return {
              uid: normUid8(a.uid), name: a.name || '', credential_exists: true,
              last_result: a.last_result || '', last_run_at: a.last_run_at || '', active: !!a.active,
              status: a.status || '', report: (as && as.report) || '',
              total: (as && as.total) || 0, today: (as && as.today) || 0,
              streak: (as && as.streak) || 0, checked: !!(as && as.total != null),
              checked_at: (as && as.checked_at) || ''
            };
          });
          const body = { bound: list.length, accounts: list, degraded: true };
          lastGoodStats = { at: Date.now(), body };
          saveStatsCache(body);
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(body));
        } catch (e2) {
          res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: String(e.message || e).slice(0, 120) }));
        }
      }
    })();
    return;
  }
  // 官方消耗明细：按账号拉 get-user-request-usage 逐条记录并按日聚合（网页版同款接口）。
  // 明文凭据走 Bearer 直连；加密凭据回退隐藏窗口页内 fetch（网页会话）。今日消耗为官方数据。
  if (url === '/__wb_usage__' && method === 'POST') {
    (async () => {
      try {
        const b = await readJsonBody(req);
        const days = Math.min(30, Math.max(1, parseInt(b.days, 10) || 7));
        const startDate = wbRangeStart(days);
        const endDate = localDateStr();
        let reg = {};
        try { reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8')); } catch (_) {}
        let meta = {};
        try { meta = readMeta(); } catch (_) {}
        const out = [];
        let todaySum = 0;
        for (const a of (reg.accounts || [])) {
          const key = a.partition_key || String(a.uid || a.name).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24);
          const mk = Object.keys(meta).filter((k) => String(k).indexOf(String(a.uid || '')) === 0)[0];
          const mm = mk ? meta[mk] : {};
          const name = (mm.custom_name && mm.name) ? mm.name : (mm.nickname || a.name || '');
          const item = { uid: a.uid, name: a.name, displayName: name, avatar: mm.avatar || '', days: [], records: [], todayCredits: null, error: '' };
          const norm = (rows) => {
            const n = wbNormalizeRecords(rows);
            item.records = n.list.slice(0, 30);
            item.days = n.days;
            item.todayCredits = n.days.find((x) => x.date === endDate) ? n.days.find((x) => x.date === endDate).credits : 0;
          };
          let token = wbCredToken(a.uid);
          if (token) {
            try {
              const { records } = await wbFetchRecords(token, startDate, endDate);
              norm(records);
            } catch (e1) {
              item.error = 'token: ' + String(e1.message || e1).slice(0, 80);
            }
          }
          if (!item.records.length) {
            // 兜底：账号分区网页会话（页内 fetch）。成功则顺手缓存页内 token 供下次直连
            try {
              const res2 = await wbInPageFetch(key, startDate, endDate);
              if (res2.token) wbTokenCache[a.uid] = res2.token;
              const rows = Array.isArray((res2.records || {}).data) ? res2.records.data : [];
              if (rows.length || (res2.records && res2.records.total === 0)) norm(rows);
              else item.error = (item.error ? item.error + ' | ' : '') + '网页会话无数据';
            } catch (e2) {
              item.error = (item.error ? item.error + ' | ' : '') + '网页: ' + String(e2.message || e2).slice(0, 70);
            }
          }
          if (!item.records.length) wbEnsureRelogin(key, name || a.uid.slice(0, 8));
          if (item.todayCredits != null) todaySum += item.todayCredits;
          out.push(item);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, date: endDate, rows: out, totals: { todayCredits: Math.round(todaySum * 100) / 100 } }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 120) }));
      }
    })();
    return;
  }
  // 积分详情：合并识别信息 + 今日消耗快照 + 10 天内临期批次
  if (url === '/__wb_points__' && method === 'GET') {
    (async () => {
      try {
        const b = await engineGet('/api/balances');
        const rows = b.rows || [];
        // 合并本地识别信息（头像/昵称/备注）
        let meta = {};
        try { meta = readMeta(); } catch (_) {}
        const snap = loadPointsSnap();
        const today = localDateStr();
        // 滚动历史基线：每天记录各账号"已用总量"快照；今日基线取上一天最后一次记录的值，
        // 而不是"今天首次查询时的值"。这样当天开应用之前已发生的消耗（如官方客户端/网页端用量）
        // 也能被算进今日消耗；应用常驻托盘时每小时都在记录，精度接近全量。
        // 旧方案（当天首次查询即基线）会把当天早些时候的消耗全部漏掉——这正是用户反馈
        // "今天消耗的积分绝对没有这么少"的根因。
        snap.date = today;
        snap.hist = snap.hist || {};
        snap.hist[today] = snap.hist[today] || {};
        migratePointsBase(snap, today);
        const histDates = Object.keys(snap.hist).filter((d) => d < today).sort();
        const prevDay = histDates.length ? snap.hist[histDates[histDates.length - 1]] : null;
        // 只保留最近 8 天历史，防止文件无限膨胀
        if (histDates.length > 8) histDates.slice(0, histDates.length - 8).forEach((d) => { delete snap.hist[d]; });
        const outRows = [];
        let remainSum = 0, gainedSum = 0, usedSum = 0, todayUsedSum = 0;
        const expiring = [];
        for (const r of rows) {
          const usedTotal = (r.packages || []).reduce((s, p) => s + (p.unit === 'credits' ? (parseFloat(p.used) || 0) : 0), 0);
          // 今日基线：优先上一天最后一次记录；没有历史时退回"今天首次记录"（首日上线，明天起完整）
          let baseUsed;
          if (prevDay && prevDay[r.uid] !== undefined) baseUsed = prevDay[r.uid];
          else if (snap.hist[today][r.uid] !== undefined) baseUsed = snap.hist[today][r.uid];
          else baseUsed = usedTotal;
          const todayUsed = Math.max(0, usedTotal - baseUsed);
          if (snap.hist[today][r.uid] === undefined) snap.hist[today][r.uid] = usedTotal;
          const m = meta[r.uid] || {};
          // uid 可能是截断前缀，按前缀匹配 meta
          const mk = Object.keys(meta).filter((k) => String(k).indexOf(String(r.uid)) === 0)[0];
          const mm = mk ? meta[mk] : m;
          const name = (mm.custom_name && mm.name) ? mm.name : (mm.nickname || r.name || '');
          outRows.push({
            uid: r.uid, name: r.name, displayName: name, avatar: mm.avatar || '',
            plan: r.plan || '', status: r.status || '',
            remain: r.balance || 0, totalGained: r.total || 0, usedTotal: Math.round(usedTotal),
            todayUsed: Math.round(todayUsed * 100) / 100,
            expiringSoon: (r.packages || []).filter((p) => p.code === '__EXPIRY__')
              .flatMap((p) => (p.expiry_items || []).filter((it) => (it.days || 999) <= 10))
              .map((it) => ({ remain: Math.round((it.remain || 0) * 100) / 100, end: String(it.end || '').slice(5, 16), days: it.days }))
              .sort((a, c) => (a.days || 999) - (c.days || 999))
          });
          remainSum += r.balance || 0;
          gainedSum += r.total || 0;
          usedSum += usedTotal;
          todayUsedSum += todayUsed;
        }
        savePointsSnap(snap);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: true, rows: outRows,
          totals: {
            remain: Math.round(remainSum * 100) / 100,
            gained: Math.round(gainedSum),
            used: Math.round(usedSum),
            todayUsed: Math.round(todayUsedSum * 100) / 100
          }
        }));
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 120) }));
      }
    })();
    return;
  }
  // 给指定账号发消息（网页版对话页；不计入成长计划活跃打卡）
  if (url === '/__wb_send_msg__' && method === 'POST') {
    (async () => {
      try {
        let body = {};
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
        } catch (_) {}
        const uid = String(body.uid || '');
        const msg = String(body.message || '').trim();
        const msgs = Array.isArray(body.messages) ? body.messages : null;
        if (!uid) { res.writeHead(400); res.end(JSON.stringify({ ok: false, msg: '缺少 uid' })); return; }
        if (!msg && !msgs) { res.writeHead(400); res.end(JSON.stringify({ ok: false, msg: '消息内容为空' })); return; }
        // 同一账号并发保护：多个任务用同分区开窗口会互相挤到登录页，导致都失败。
        // 已有任务在跑时，后续请求快速返回，不新建窗口。
        if (sendMsgBusy.has(uid)) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, skipped: true, msg: '该账号已有发送任务进行中，本次已跳过' }));
          return;
        }
        sendMsgBusy.add(uid);
        let r;
        try {
          r = await sendMessageToAccount(uid, msgs || msg);
        } finally {
          sendMsgBusy.delete(uid);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(r));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, msg: String(e.message || e).slice(0, 120) }));
      }
    })();
    return;
  }
  // 只读 DOM 探针：查看账号 /app 页面的消息节点结构（调试用）
  if (url === '/__wb_sync_probe__' && method === 'POST') {
    (async () => {
      try {
        let body = {};
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
        } catch (_) {}
        const d = await probeConversationDom(String(body.uid || ''));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(d));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, msg: String(e.message || e).slice(0, 120) }));
      }
    })();
    return;
  }
  // 手动会话同步：源账号当前会话 → 目标账号（等待回复完成）
  if (url === '/__wb_sync_session__' && method === 'POST') {
    (async () => {
      try {
        let body = {};
        try {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          body = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
        } catch (_) {}
        const fromUid = String(body.fromUid || '');
        const toUid = String(body.toUid || '');
        if (!fromUid || !toUid) { res.writeHead(400); res.end(JSON.stringify({ ok: false, msg: '缺少来源或目标账号' })); return; }
        const r = await syncSessionBetweenAccounts(fromUid, toUid);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(r));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, msg: String(e.message || e).slice(0, 120) }));
      }
    })();
    return;
  }
  // 成长计划活跃状态（连续天数 / 今日 heatmap score / 补登卡）
  if (url === '/__wb_activity__' && method === 'GET') {
    (async () => {
      try {
        const rows = await activitySnapshot();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, rows }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 120) }));
      }
    })();
    return;
  }
// 登录态诊断：逐账号查看分区 Cookie、页面最终落地 URL、官方接口返回
  if (url === '/__wb_diag__' && method === 'POST') {
    (async () => {
      const rows = [];
      try {
        let reg = { accounts: [] };
        try { reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8')); } catch (_) {}
        for (const acc of (reg.accounts || [])) {
          const key = partitionKeyForUid(acc.uid);
          const part = 'persist:wb-acc-' + key;
          const row = { uid: acc.uid, name: acc.name, key: key, cookies: [], url: '', api: '', err: '' };
          try {
            const ses = session.fromPartition(part);
            const cs = await ses.cookies.get({});
            row.cookies = cs.filter((c) => /workbuddy\.cn$/i.test(c.domain || ''))
              .map((c) => ({ n: c.name, len: String(c.value || '').length, exp: c.expirationDate || 0 }));
          } catch (e) { row.err += 'cookie-read:' + String(e.message || e).slice(0, 40) + ' '; }
          const win = new BrowserWindow({
            show: false, width: 1000, height: 760,
            webPreferences: { partition: part, contextIsolation: true, nodeIntegration: false }
          });
          try {
            await win.loadURL('https://www.workbuddy.cn/profile/growth-center');
            await new Promise((r) => setTimeout(r, 4500));
            row.url = String(win.webContents.getURL() || '').slice(0, 90);
            const raw = await win.webContents.executeJavaScript(`(async () => {
              try {
                const r = await fetch('https://www.codebuddy.cn/v2/billing/meter/checkin-activity-status', { method:'POST', credentials:'include', headers:{'Content-Type':'application/json'} , body:'{}'});
                const t = await r.text();
                return r.status + ' ' + t.slice(0, 220);
              } catch (e) { return 'ERR ' + String(e).slice(0, 80); }
            })()`, true);
            row.api = String(raw || '').slice(0, 260);
          } catch (e) { row.err += 'page:' + String(e.message || e).slice(0, 40) + ' '; }
          try { win.destroy(); } catch (_) {}
          rows.push(row);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, rows }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 120) }));
      }
    })();
    return;
  }
  // 页内直签（引擎读不到明文凭据时的兜底）：真正调用官方接口完成签到 + 派猫猫
  if (url === '/__wb_inpage_checkin__' && method === 'POST') {
    (async () => {
      try {
        ensureUniqueAccountNames();
        const results = await runInPageCheckinAll();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: results.some((r) => r.ok), results }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(e.message || e).slice(0, 120) }));
      }
    })();
    return;
  }
  // 头像自动补扫：对还没有头像的账号，优先从官方客户端凭据提取，其次加载其登录分区页面抓取
  if (url === '/__wb_avatar_sweep__' && method === 'POST') {
    (async () => {
      const results = [];
      try {
        const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
        const metaAll = readMeta();
        // 只补确实缺信息的账号：头像缺失或无效 / 昵称缺失 / 名称还是占位符（且用户未自定义）
        const targets = (reg.accounts || []).filter((a) => {
          const m = metaAll[a.uid] || {};
          const namePromoted = a.custom_name || !/^(自动识别|扫码登录)/.test(a.name || '');
          // 名称曾由自动识别写入（可能被误抓污染）且用户未自定义 → 允许重扫，用「个人版」锚点纠正
          const nameAuto = !a.custom_name && !!m.nickname && a.name === m.nickname;
          return !m.avatar || !validAvatarUrl(m.avatar) || !m.nickname || !namePromoted || nameAuto;
        });
        // 优先：从官方客户端凭据文件提取头像（明文）；昵称是加密信封，借官方运行时解密
        const clientAv = readClientAvatar();
        const nickMap = Object.keys(nickCache.map || {}).length ? nickCache.map : await decryptClientNicknames();
        for (const acc of targets) {
          let d = {};
          // 方式1：加载登录分区页面抓取（名称与头像的唯一可信来源：侧边栏 .user-info__name）
          // 分区 key 用独立映射文件 / 注册表 partition_key 解析，登录态 Cookie 在该分区里
          const key = partitionKeyForUid(acc.uid);
          const part = 'persist:wb-acc-' + key;
          const w = new BrowserWindow({
            show: false, width: 1100, height: 760,
            webPreferences: { partition: part, contextIsolation: true, nodeIntegration: false }
          });
          try { await w.loadURL(APP_HOME_URL); } catch (_) {}
          for (let t = 0; t < 4; t++) {
            await new Promise((r) => setTimeout(r, 2500));
            try {
              const code = AVATAR_SCRIPT.replace('__UID__', String(acc.uid || '').replace(/-/g, ''));
              d = JSON.parse(await w.webContents.executeJavaScript(code) || '{}');
            } catch (_) { d = {}; }
            if (d.personal || d.avatar) break;
          }
          try { w.destroy(); } catch (_) {}
          // 方式2：官方客户端凭据文件补头像（明文）；其解密昵称是 Buddy 伙伴名污染源，不采用
          if ((!d.avatar || !validAvatarUrl(d.avatar)) && clientAv && clientAv.uid === acc.uid && clientAv.avatar) {
            d.avatar = clientAv.avatar;
            d.source = 'client';
          } else {
            d.source = 'page';
          }
          if (d.avatar || d.nickname) {
            if (d.avatar && !validAvatarUrl(d.avatar)) d.avatar = '';
            const meta0 = readMeta()[acc.uid] || {};
            const patch = {};
            if (d.avatar && validAvatarUrl(d.avatar) && meta0.avatar !== d.avatar) patch.avatar = d.avatar;
            if (d.nickname && d.personal) {
              // 只认侧边栏 .user-info__name（真实用户名）；其他来源（alt/客户端解密）都是 Buddy 名污染源，不写
              if (meta0.nickname !== d.nickname) patch.nickname = d.nickname;
              if (!acc.custom_name && acc.name !== d.nickname) patch.name = d.nickname;
            }
            if (Object.keys(patch).length) {
              const out = patchAccountMeta(acc.uid, patch);
              results.push({ uid: acc.uid, ok: out.ok, avatar: !!patch.avatar, nickname: !!(patch.nickname || patch.name), via: d.via || '', source: d.source || 'page' });
              if (out.ok) notifyShell('meta-updated', { uid: acc.uid });
            } else {
              results.push({ uid: acc.uid, ok: true, skipped: true });
            }
          } else {
            results.push({ uid: acc.uid, ok: false, avatar: false, nickname: false });
          }
        }
      } catch (e) {
        results.push({ error: String(e).slice(0, 100) });
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, results }));
    })();
    return;
  }
  // 头像 DOM 检查探针：检查账号管理页是否渲染了头像图片
  if (url === '/__wb_avatar_probe__' && method === 'GET') {
    mainWindow.webContents.executeJavaScript(`(function(){
      render('accounts');
      return new Promise(function(res){
        setTimeout(function(){
          var imgs = [].map.call(document.querySelectorAll('.avatar-img'), function(e){
            return { src: (e.src||'').slice(0,60), naturalW: e.naturalWidth, complete: e.complete };
          });
          var names = [].map.call(document.querySelectorAll('.acct-name'), function(e){
            return (e.firstChild && e.firstChild.textContent || '').trim();
          });
          res(JSON.stringify({ imgs: imgs, names: names,
            stateAccounts: !!(state.accounts && state.accounts.accounts),
            stateAccountsCount: (state.accounts && state.accounts.accounts || []).length,
            stateLoginAccounts: !!(state.loginAccounts),
            stateLoginCount: (state.loginAccounts || []).length,
            viewHtmlLen: (document.getElementById('view')||{}).innerHTML.length }));
        }, 3000);
      });
    })()`).then(function(s) {
      logLine('avatar-probe: ' + s);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(s);
    }).catch(function(e) {
      logLine('avatar-probe: FAIL ' + String(e).slice(0, 120));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end('{"error":"' + String(e).slice(0, 100) + '"}');
    });
    return;
  }
  // 关闭弹窗选择：后台运行（隐藏到托盘）或彻底退出；remember=true 写入配置，下次不再询问
  if (url === '/__wb_close_choice__' && method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let choice = 'tray', remember = false;
      try {
        const j = JSON.parse(body);
        choice = (j.choice === 'quit') ? 'quit' : 'tray';
        remember = !!j.remember;
      } catch (_) {}
      logLine('close choice: ' + choice + (remember ? ' (remembered)' : ''));
      if (remember) {
        try {
          const cfg = readShellCfg();
          cfg.closeChoice = choice;
          writeShellCfg(cfg);
        } catch (_) {}
      }
      if (choice === 'quit') {
        forceQuit = true;
        app.quit();
      } else {
        try { mainWindow.hide(); } catch (_) {}
      }
      res.writeHead(204); res.end();
    });
    return;
  }
  // 触发类
  if (url === '/__wb_open_login__') { openWebLogin(); res.writeHead(204); res.end(); return; }
  if (url === '/__wb_open_web__') { openWebPanel(); res.writeHead(204); res.end(); return; }
  // 内置每日任务：GET=查状态 POST=立即执行一次
  if (url === '/__wb_dailytask__') {
    if (method === 'POST') {
      runDailyRoutine('manual-trigger').then((st) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(st));
      }).catch((e) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: String(e).slice(0, 120) }));
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ running: dailyTaskRunning, state: readDailyTaskState(), mode: readShellCfg().checkinMode, time: DAILY_TASK_DEFAULT_TIME }));
    return;
  }
  // 每日自动问候：GET=查状态 POST=立即执行一次（只挑今日未打卡账号）
  if (url === '/__wb_greet__') {
    if (method === 'POST') {
      runGreetRoutine('manual-trigger').then((st) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(st));
      }).catch((e) => {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(e).slice(0, 120) }));
      });
      return;
    }
    const cfg = readShellCfg();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ running: greetRunning, state: readGreetState(), mode: cfg.greetMode || 'manual', time: cfg.greetTime || GREET_DEFAULT_TIME }));
    return;
  }
  if (url === '/__wb_checkin__') {
    // 真正的一键签到：调用引擎 /api/auto（逐账号签到 + 成长中心），不是 /api/stats/refresh（仅刷新显示）
    const rc = http.request(`${ENGINE_BASE}/api/auto`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (r) => {
      let body = '';
      r.on('data', (c) => { body += c; });
      r.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(body || '{"ok":false}'); });
    });
    rc.on('error', () => { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end('{"ok":false,"report":"引擎连接失败"}'); });
    rc.end();
    return;
  }
  if (url === '/__wb_balances__') {
    const r2 = http.request(`${ENGINE_BASE}/api/balances/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (r) => {
      r.resume(); res.writeHead(204); res.end();
    });
    r2.on('error', () => { res.writeHead(204); res.end(); });
    r2.end();
    return;
  }
  // API 代理（引擎 → 壳同源，避免跨域）
  if (url.startsWith('/shell-api')) {
    // 用 req.url 保留 query（如 /api/auto_status?id=xxx），不能用已去掉 query 的 url
    const target = ENGINE_BASE + req.url.slice('/shell-api'.length);
    const fwdHeaders = { 'Accept': 'application/json' };
    if (req.headers['content-type']) fwdHeaders['Content-Type'] = req.headers['content-type'];
    const proxy = http.request(target, { method, headers: fwdHeaders }, (r) => {
      res.writeHead(r.statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      r.pipe(res);
    });
    proxy.on('error', () => { res.writeHead(502); res.end('{}'); });
    req.pipe(proxy);
    return;
  }
  res.writeHead(404); res.end();
});

// ---------- 主窗口 ----------
function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1180, height: 780,
    minWidth: 1120, minHeight: 700,
    frame: false, // 去掉系统标题栏，最小化/最大化/关闭放在应用内顶栏
    show: process.env.WB_SHOW_WIN === '1' ? true : !process.argv.includes('--wb-selftest'),
    paintWhenInitiallyHidden: true,
    title: 'WorkBuddy 多账号工作台',
    icon: path.join(BASE_DIR, 'build/icon.ico'),
    webPreferences: { partition: 'persist:main-ui', contextIsolation: true, nodeIntegration: false, webviewTag: true, preload: path.join(__dirname, 'preload.js') }
  });
  mainWindow.loadURL(`http://127.0.0.1:${SHELL_PORT}/`);
  mainWindow.webContents.on('did-finish-load', () => {
    mainWindow.webContents.executeJavaScript(`(function(){
      return JSON.stringify({
        status: (document.getElementById('status')||{}).textContent,
        navCount: document.querySelectorAll('.nav').length,
        viewHtml: (document.getElementById('view')||{}).innerHTML ? document.getElementById('view').innerHTML.length : -1
      });
    })()`).then((s) => {
      logLine(`ui verify: ${s}`);
      return mainWindow.webContents.capturePage();
    }).then((img) => {
      const p = path.join(APP_DATA, 'screenshot.png');
      fs.writeFileSync(p, img.toPNG());
      logLine(`screenshot saved: ${p}`);
    }).catch((e) => {
      logLine(`capture error: ${String(e).slice(0, 120)}`);
    });
  });
  // 自动签到模式：点关闭 = 按记住的选择处理（closeChoice: ask 弹窗 / tray 后台 / quit 退出）；
  // 手动模式：正常关闭退出。
  mainWindow.on('close', (e) => {
    if (forceQuit) return;
    const cfg = readShellCfg();
    if (!isAutoMode(cfg)) return;
    if (cfg.closeChoice === 'tray') { e.preventDefault(); try { mainWindow.hide(); } catch (_) {} return; }
    if (cfg.closeChoice === 'quit') { forceQuit = true; app.quit(); return; }
    e.preventDefault();
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    // 唤起渲染进程内的自定义弹窗（与 UI 同风格，不再用系统原生对话框）
    mainWindow.webContents.executeJavaScript(
      'window.__wbShowClosePrompt ? window.__wbShowClosePrompt() : "no-fn"'
    ).then((r) => {
      if (r === 'no-fn') mainWindow.hide(); // 渲染层尚未就绪时兜底：直接托盘
    }).catch(() => { try { mainWindow.hide(); } catch (_) {} });
    logLine('close intercepted: in-app close prompt shown');
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}

// ---------- 沙箱自测通道（--wb-selftest 时启用；正常双击启动完全不经过这里） ----------
// 无显卡环境也能自动进登录页、抓内嵌浏览器真实渲染截图 + DOM 尺寸，用于验证二维码放大效果。
function runGrabTest(partition) {
  logLine('grabtest: begin partition=' + partition);
  const v = new WebContentsView({ webPreferences: { partition, contextIsolation: true, nodeIntegration: false } });
  mainWindow.contentView.addChildView(v);
  v.setBounds({ x: 0, y: 0, width: 900, height: 600 });
  v.webContents.loadURL('https://www.workbuddy.cn/profile/growth-center');
  setTimeout(() => {
    grabFromContents(v.webContents).then((grab) => {
      if (!grab) { logLine('grabtest: grab FAILED'); app.exit(2); return; }
      try { fs.writeFileSync(path.join(APP_DATA, 'grabtest-dump.json'), JSON.stringify(grab, null, 2), 'utf-8'); } catch (_) {}
      logLine(`grabtest: url=${grab.url.slice(0, 60)} cookies=${grab.cookies.length} lsKeys=${Object.keys(grab.localStorage).length}`);
      // 列出 localStorage 键名与 cookie 名，便于定位凭据存放位置
      logLine('grabtest: lsKeys=' + Object.keys(grab.localStorage).join(',').slice(0, 400));
      logLine('grabtest: cookieNames=' + grab.cookies.map((c) => c.name).join(',').slice(0, 400));
      const toks = findWebTokens(grab.cookies, grab.localStorage);
      const p0 = toks[0] ? toks[0].payload : {};
      logLine(`grabtest: jwt=${toks.length} uid=${p0.uid || p0.userId || p0.user_id || '?'} exp=${p0.exp || '?'}`);
      const ok = writeCredentialBack(grab);
      logLine('grabtest: write-back ok=' + ok);
      try {
        const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
        (reg.accounts || []).forEach((a) => logLine(`grabtest: registry name=${a.name} cred=${(a.credential || '').slice(0, 40)} bound=${a.bound_at}`));
      } catch (e) { logLine('grabtest: registry read err ' + e.message); }
      app.exit(ok ? 0 : 1);
    });
  }, 10000);
}

function runSelfTest() {
  if (!process.argv.includes('--wb-selftest')) return;
  // UI 状态渲染验证：WB_UI_TEST=1 → 加载账号管理页 → 读取状态标签文本 → 确认不再误显示"异常"
  if (process.env.WB_UI_TEST) {
    setTimeout(() => {
      mainWindow.webContents.executeJavaScript(`(function(){
        if (typeof render === 'function') render('accounts');
        return new Promise(function(res){ setTimeout(function(){
          var tags = [].map.call(document.querySelectorAll('.status-tag'), function(e){ return e.textContent.trim(); });
          res(JSON.stringify({ tags: tags, viewLen: (document.getElementById('view')||{}).innerHTML.length,
            renameBtns: document.querySelectorAll('.rename-btn').length,
            cardHasBtn: (typeof accountCard === 'function') && accountCard.toString().indexOf('rename-btn') >= 0 }));
        }, 6000); });
      })()`).then(async (s) => {
        logLine('uitest: ' + s);
        const img = await mainWindow.webContents.capturePage();
        fs.writeFileSync(path.join(APP_DATA, 'uitest-accounts.png'), img.toPNG());
        const j = JSON.parse(s);
        const bad = j.tags.filter((t) => /异常/.test(t));
        logLine('uitest: abnormalTags=' + bad.length);
        // 主题切换验证：分别截图浅色/灰色，最后恢复深色
        for (const t of ['light', 'gray']) {
          await mainWindow.webContents.executeJavaScript(`(function(){ setTheme('${t}'); return document.documentElement.getAttribute('data-theme'); })()`);
          await new Promise((r) => setTimeout(r, 400));
          const bg = await mainWindow.webContents.executeJavaScript(`getComputedStyle(document.querySelector('.acct')).backgroundColor + '|' + getComputedStyle(document.documentElement).getPropertyValue('--panel')`);
          logLine(`uitest theme ${t}: acct=${bg}`);
          const shot = await mainWindow.webContents.capturePage();
          fs.writeFileSync(path.join(APP_DATA, `uitest-${t}.png`), shot.toPNG());
        }
        await mainWindow.webContents.executeJavaScript(`setTheme('dark')`);
        logLine(bad.length === 0 && j.tags.length >= 2 ? 'uitest: PASS 两账号均显示正常' : 'uitest: FAIL 仍有异常标签');
        app.exit(bad.length === 0 && j.tags.length >= 2 ? 0 : 1);
      }).catch((e) => { logLine('uitest: FAIL ' + e.message); app.exit(1); });
    }, 12000);
    return;
  }
  // 头像识别验证：WB_AVATAR_TEST=<partition> → 用真实登录分区加载官方页 → 执行识别脚本 → 输出抓取结果
  if (process.env.WB_AVATAR_TEST) {
    const partition = process.env.WB_AVATAR_TEST;
    const key = partition.replace('persist:wb-acc-', '');
    const acc = accountByPartitionKey(key);
    logLine('avatartest: begin partition=' + partition + ' acc=' + (acc ? acc.uid.slice(0, 8) : 'none'));
    const probe = new BrowserWindow({
      show: false, width: 1100, height: 760,
      webPreferences: { partition, contextIsolation: true, nodeIntegration: false }
    });
    probe.loadURL(APP_HOME_URL);
    let tries = 0;
    const run = setInterval(() => {
      tries++;
      if (!probe.isDestroyed()) {
        const code = AVATAR_SCRIPT.replace('__UID__', String((acc && acc.uid) || '').replace(/-/g, ''));
        probe.webContents.executeJavaScript(code).then((raw) => {
          let d = {}; try { d = JSON.parse(raw || '{}'); } catch (_) {}
          if (d.avatar || d.nickname) {
            clearInterval(run);
            logLine(`avatartest: PASS try=${tries} avatar=${String(d.avatar).slice(0, 90)} nickname=${d.nickname}`);
            if (!probe.isDestroyed()) probe.destroy();
            app.exit(0);
          } else if (tries >= 8) {
            clearInterval(run);
            logLine('avatartest: FAIL 未抓到头像/昵称 try=' + tries);
            if (!probe.isDestroyed()) probe.destroy();
            app.exit(1);
          }
        }).catch(() => {});
      }
    }, 3000);
    return;
  }
  // 会话保持验证：WB_SESSION_TEST=<partition> → 检测持久分区登录态 → 直接加载应用内页 → 确认不出现登录页
  if (process.env.WB_SESSION_TEST) {
    const partition = process.env.WB_SESSION_TEST;
    logLine('sessiontest: begin partition=' + partition);
    isPartitionLoggedIn(partition).then(async (loggedIn) => {
      logLine('sessiontest: loggedIn=' + loggedIn);
      if (!loggedIn) { logLine('sessiontest: FAIL 分区无有效登录态'); app.exit(2); return; }
      const v = new WebContentsView({ webPreferences: { partition, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
      mainWindow.contentView.addChildView(v);
      v.setBounds({ x: 0, y: 0, width: 900, height: 600 });
      v.webContents.loadURL(APP_HOME_URL);
      setTimeout(async () => {
        try {
          const url = v.webContents.getURL();
          const isLogin = /\/login(\/|$|\?)/.test(url);
          const title = v.webContents.getTitle();
          logLine('sessiontest: finalUrl=' + url.slice(0, 130));
          logLine('sessiontest: title=' + String(title).slice(0, 80));
          if (!isLogin && /workbuddy\.cn/.test(url)) { logLine('sessiontest: PASS 已登录态直接打开应用内页，未跳登录页'); app.exit(0); }
          else { logLine('sessiontest: FAIL 仍跳到登录页'); app.exit(1); }
        } catch (e) { logLine('sessiontest: FAIL ' + e.message); app.exit(1); }
      }, 12000);
    }).catch((e) => { logLine('sessiontest: FAIL ' + e.message); app.exit(1); });
    return;
  }
  // state 登录链路验证：WB_STATE_TEST=<partition> → 走生产代码 startStateLogin → 校验注册表与引擎状态
  if (process.env.WB_STATE_TEST) {
    const partition = process.env.WB_STATE_TEST;
    logLine('statetest: begin partition=' + partition);
    const v = new WebContentsView({ webPreferences: { partition, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    mainWindow.contentView.addChildView(v);
    v.setBounds({ x: 0, y: 0, width: 900, height: 600 });
    const regPath = path.join(ACCOUNTS_DIR, 'accounts.json');
    const testStart = new Date().toISOString();
    startStateLogin(v, partition);
    let ticks = 0;
    const timer = setInterval(async () => {
      ticks++;
      if (ticks === 6) {
        try {
          const u = v.webContents.getURL();
          const txt = await v.webContents.executeJavaScript('document.body ? document.body.innerText.slice(0, 200) : "(none)"').catch((e) => 'exec err ' + String(e).slice(0, 60));
          logLine(`statetest: page url=${u.slice(0, 110)}`);
          logLine(`statetest: page text=${String(txt).replace(/\n/g, ' | ').slice(0, 160)}`);
        } catch (_) {}
      }
      try {
        const reg = JSON.parse(fs.readFileSync(regPath, 'utf-8'));
        const fresh = (reg.accounts || []).find((a) => a.bound_at && a.bound_at >= testStart);
        if (fresh) {
          logLine('statetest: 检测到新绑定 ' + fresh.name);
          (reg.accounts || []).forEach((a) => logLine(`statetest: ${a.name} cred=${(a.credential || '').slice(0, 34)} bound=${a.bound_at}`));
          await new Promise((res) => setTimeout(res, 4000));
          try {
            const s = await httpGetJson(`${ENGINE_BASE}/api/stats`);
            const accounts = (s.data && s.data.accounts) || s.accounts || {};
            for (const [k, val] of Object.entries(accounts)) logLine(`statetest: 引擎状态 ${k} -> ${val.status || '?'}`);
          } catch (_) {}
          logLine('statetest: PASS');
          clearInterval(timer);
          app.exit(0);
        } else if (ticks > 60) {
          logLine('statetest: FAIL 120s 内无新凭据绑定');
          clearInterval(timer);
          app.exit(1);
        }
      } catch (_) {}
    }, 2000);
    return;
  }
  // 抓取链路验证：WB_GRAB_PARTITION 指定已有登录态的分区，加载成长中心 → 抓取 → 写回 → 输出证据
  if (process.env.WB_GRAB_PARTITION) { runGrabTest(process.env.WB_GRAB_PARTITION); return; }
  logLine('selftest: begin');
  const shotDir = process.env.WB_SHOT_DIR || APP_DATA;
  let guest = null;
  mainWindow.webContents.executeJavaScript('JSON.stringify({ wbShell: typeof window.wbShell, attach: typeof (window.wbShell||{}).attachLoginView })')
    .then((s) => logLine('selftest bridge check: ' + s))
    .catch((e) => logLine('selftest bridge check err: ' + e.message));
  mainWindow.webContents.executeJavaScript('window.render("login")')
    .then(() => logLine('selftest: switched to login view'))
    .catch((e) => logLine('selftest render err: ' + e.message));
  const t0 = Date.now();
  const timer = setInterval(() => {
    if (guest || Date.now() - t0 > 25000) {
      clearInterval(timer);
      if (!guest) { logLine('selftest: guest not found'); finish(); return; }
      logLine(`selftest: guest found wcId=${guest.id} url=${guest.getURL().slice(0, 80)} zoom=${guest.getZoomFactor()}`);
      setTimeout(measureAndShoot, 8000); // 等官方 SPA 把二维码画出来
      return;
    }
    guest = webContents.getAllWebContents().find((wc) => !wc.isDestroyed() && /workbuddy\.cn/.test(wc.getURL()) && wc !== mainWindow.webContents) || null;
  }, 500);

  function measureAndShoot() {
    guest.executeJavaScript(`(function(){
      function rect(el){ if(!el) return null; var r=el.getBoundingClientRect(); return {w:Math.round(r.width),h:Math.round(r.height),x:Math.round(r.x),y:Math.round(r.y)}; }
      var out = { url: location.href.slice(0,100), vw: innerWidth, vh: innerHeight };
      var els = [];
      var f = document.querySelector('[class*="qrcode"] iframe');
      if (f) out.iframeSrc = (f.src || '').slice(0, 900);
      document.querySelectorAll('[class*="qrcode"], iframe').forEach(function(el){
        var r = rect(el); if (!r || r.w < 8 || r.h < 8) return;
        els.push({ tag: el.tagName, cls: ((el.className && el.className.toString()) || '').slice(0,50), rect: r });
      });
      out.els = els.slice(0, 6);
      return JSON.stringify(out);
    })()`).then((s) => {
      logLine('selftest guest measure: ' + s);
      // 再量微信 qrconnect OOPIF 帧内部的二维码实际渲染尺寸
      let wx = null;
      try {
        wx = webContents.getAllWebContents().find((wc) => !wc.isDestroyed() && /open\.weixin\.qq\.com|qrconnect/.test(wc.getURL())) || null;
      } catch (_) {}
      if (!wx) { logLine('selftest: weixin frame not found'); finish(); return; }
      logLine(`selftest: wx frame wcId=${wx.id} zoom=${wx.getZoomFactor()}`);
      wx.executeJavaScript(`(function(){
        function rect(el){ if(!el) return null; var r=el.getBoundingClientRect(); return {w:Math.round(r.width),h:Math.round(r.height),x:Math.round(r.x),y:Math.round(r.y)}; }
        var out = { vw: innerWidth, vh: innerHeight, els: [] };
        document.querySelectorAll('img, canvas, .qrcode, [class*="qr"]').forEach(function(el){
          var r = rect(el); if (!r || r.w < 8 || r.h < 8) return;
          out.els.push({ tag: el.tagName, cls: ((el.className && el.className.toString()) || '').slice(0,40), rect: r });
        });
        return JSON.stringify(out);
      })()`).then((s2) => { logLine('selftest wx measure: ' + s2); finish(); })
        .catch((e) => { logLine('selftest wx measure err: ' + e.message); finish(); });
    }).catch((e) => { logLine('selftest measure err: ' + e.message); finish(); });
  }

  function finish() {
    setTimeout(() => {
      try { fs.mkdirSync(shotDir, { recursive: true }); } catch (e) {}
      mainWindow.webContents.executeJavaScript(`(function(){
        var box=document.querySelector('#loginWvBox'); var st=document.querySelector('.login-stage');
        function r(el){ if(!el) return null; var b=el.getBoundingClientRect(); return {x:Math.round(b.x),y:Math.round(b.y),w:Math.round(b.width),h:Math.round(b.height)}; }
        return JSON.stringify({ box:r(box), stage:r(st) });
      })()`).then((s) => logLine('selftest shell measure: ' + s)).catch((e) => logLine('selftest shell measure err: ' + e.message));
      const jobs = [mainWindow.webContents.capturePage()];
      if (guest && !guest.isDestroyed()) jobs.push(guest.capturePage()); else jobs.push(Promise.resolve(null));
      Promise.all(jobs).then(([a, b]) => {
        if (a) fs.writeFileSync(path.join(shotDir, 'selftest-shell.png'), a.toPNG());
        if (b) fs.writeFileSync(path.join(shotDir, 'selftest-guest.png'), b.toPNG());
        logLine('selftest: shots saved to ' + shotDir);
        app.exit(0);
      }).catch((e) => { logLine('selftest capture err: ' + e.message); app.exit(1); });
    }, 1500);
  }
}

// 测试实例用独立 userData，避免与正在运行的正式实例触发单例锁
if (process.env.WB_USERDATA) {
  try { app.setPath('userData', process.env.WB_USERDATA); } catch (_) {}
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  // 沙箱自测模式：无显卡环境用软件渲染跑起来（正常双击启动不走这个分支，GPU 照常）
  if (process.env.WB_SOFTGPU === '1') {    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('in-process-gpu');
    app.commandLine.appendSwitch('disable-gpu');
    app.commandLine.appendSwitch('enable-unsafe-swiftshader');
    app.commandLine.appendSwitch('use-angle', 'swiftshader');
    app.commandLine.appendSwitch('disable-gpu-sandbox');
  }
  app.on('second-instance', () => {
    // 双击快捷方式 → 新实例拿不到锁退出，由首实例负责弹窗。
    // 首实例可能处于托盘/无窗状态（mainWindow 已销毁），必须重建窗口，否则用户看到"双击打不开"。
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      } else {
        createMainWindow();
      }
    } catch (_) {
      try { createMainWindow(); } catch (e2) {}
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    // 跨电脑兼容：固定 AppUserModelID，任务栏图标/通知在任何 Windows 上正确归组
    try { app.setAppUserModelId('com.workbuddy.multiaccount'); } catch (_) {}
    // 跨电脑兼容（Electron 社区通用方案）：部分老机器/集显机器 GPU 进程反复崩溃 →
    // 累计 3 次自动降级软件渲染并重启，避免"双击没反应/白屏/闪退"
    let gpuCrashCount = 0;
    app.on('child-process-gone', (_e, details) => {
      if (details && details.type === 'GPU' && details.reason && details.reason !== 'clean-exit') {
        gpuCrashCount++;
        logLine(`gpu process gone (#${gpuCrashCount}): ${details.reason}`);
        if (gpuCrashCount >= 3) {
          try { app.disableHardwareAcceleration(); } catch (_) {}
          logLine('GPU unstable — relaunching with software rendering');
          app.relaunch();
          app.quit();
        }
      }
    });
    APP_DATA = path.join(app.getPath('userData'), 'desktop-app');
    fs.mkdirSync(APP_DATA, { recursive: true });
    fs.mkdirSync(ACCOUNTS_DIR, { recursive: true });
    // 启动即修账号名重名（引擎按名索引，重名直接拒绝执行签到）
    try { ensureUniqueAccountNames(); } catch (_) {}
    // 启动即把官方客户端的加密凭据解密成明文（账号从此无需重扫也能签到）
    setTimeout(() => { ensurePlainCredentials().then((ch) => { if (ch) triggerEngineRefresh('plain-cred'); }).catch(() => {}); }, 8000);
    // 启动即读上次成功的统计数据落盘缓存：引擎没起来时界面也有数据显示（degraded 标记偏旧）
    loadStatsCache();
    // 分区救援：延迟 20 秒后台扫描映射丢失的历史分区（避免抢启动窗口的资源和网络）
    setTimeout(() => { rescuePartitions().catch(() => {}); }, 20000);
    // 启动即应用签到模式：自动模式在托盘建图标（关闭窗口→后台常驻），手动模式不建
    try { applyCheckinMode(readShellCfg()); } catch (_) {}

    shellServer.listen(SHELL_PORT, '127.0.0.1', async () => {
      logLine(`shell server on ${SHELL_PORT}`);
      try {
        await waitForEngine(1500); // 先探测：已有存活引擎（网页版启动过）就复用
        logLine('engine already running, reused');
      } catch (_) {
        // 官方客户端自动升级后（如 5.12.1 -> 5.12.2），写死的 WORKBUDDY_EXE 会指向已不存在的
        // 旧版本目录，导致加密凭据无法解密（引擎报 WORKBUDDY_EXE 不是可用的可执行文件）。
        // 启动引擎前自动探测最新版本，确保 62b 这类加密凭据账号始终可用。
        let runtimeExe = process.env.WORKBUDDY_EXE;
        try {
          const detectIn = (base) => {
            const cands = [];
            for (const d of ['versions', '']) {
              const dir = d ? path.join(base, d) : base;
              if (!fs.existsSync(dir)) continue;
              for (const name of fs.readdirSync(dir)) {
                const exe = path.join(dir, name, 'WorkBuddy-app.exe');
                if (fs.existsSync(exe)) cands.push({ name, exe });
              }
            }
            cands.sort((a, b) => String(b.name).localeCompare(String(a.name), undefined, { numeric: true }));
            return cands[0] && cands[0].exe;
          };
          // 候选安装根：①从旧 WORKBUDDY_EXE 反推（<root>/versions/<ver>/WorkBuddy-app.exe）
          // ②LOCALAPPDATA 默认安装位置。只在原路径失效时探测，避免覆盖用户自定义的有效路径。
          const roots = [];
          if (runtimeExe) {
            const normalized = path.normalize(runtimeExe);
            const vi = normalized.toLowerCase().split(path.sep).indexOf('versions');
            if (vi > 0) roots.push(normalized.split(path.sep).slice(0, vi).join(path.sep) || path.sep);
          }
          roots.push(path.join(process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'), 'Programs', 'WorkBuddy'));
          if (!runtimeExe || !fs.existsSync(runtimeExe)) {
            for (const root of roots) {
              const found = detectIn(root);
              if (found) { runtimeExe = found; break; }
            }
          }
        } catch (_) {}
        if (runtimeExe && fs.existsSync(runtimeExe)) logLine(`runtime exe: ${runtimeExe}`);
        engineProc = spawn(ENGINE_EXE, [], {
          cwd: path.dirname(ENGINE_EXE),
          stdio: ['ignore', 'pipe', 'pipe'],
          env: Object.assign({}, process.env, {
            WORKBUDDY_EXE: runtimeExe,
            WORKBUDDY_ACCOUNTS_DIR: ACCOUNTS_DIR,
            WORKBUDDY_DATA_DIR: ENGINE_DATA_DIR
          })
        });
        engineProc.stdout.on('data', (d) => process.stdout.write('[engine] ' + d));
        engineProc.stderr.on('data', (d) => process.stderr.write('[engine-err] ' + d));
        try {
          await waitForEngine();
          logLine('engine started by shell');
        } catch (e) {
          logLine(`engine failed: ${e.message}`);
        }
      }
      createMainWindow();
      startSelfHealLoop();
      startPointsSnapLoop();
      startDailyTaskLoop();
      startGreetLoop();
      runSelfTest();
      // 启动后 8 秒：对没有明文凭据的账号预启动无窗 state 登录自愈，
      // 让官方消耗明细在用户打开应用后尽快自动恢复，无需任何手动操作
      setTimeout(() => {
        try {
          const reg = JSON.parse(fs.readFileSync(path.join(ACCOUNTS_DIR, 'accounts.json'), 'utf-8'));
          for (const a of (reg.accounts || [])) {
            const key = a.partition_key || String(a.uid || a.name).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24);
            if (!wbCredToken(a.uid)) wbEnsureRelogin(key, (a.name || a.uid).slice(0, 10));
          }
        } catch (_) {}
      }, 8000);
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });
}

app.on('window-all-closed', () => {
  // 自动签到模式下窗口只是隐藏到托盘，不应走到这里；万一走到（如真实关闭）也保持常驻
  if (isAutoMode(readShellCfg()) && tray) return;
  if (engineProc) { try { engineProc.kill(); } catch (_) {} }
  if (process.platform !== 'darwin') app.quit();
});
