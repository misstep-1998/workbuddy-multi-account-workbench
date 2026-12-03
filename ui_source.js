'use strict';
/* WorkBuddy 多账号工作台 · 桌面版 UI v3 */

var ICONS = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/></svg>',
  qr: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14h1M20 20h1M14 20h3"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>',
  coin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v10M9 10h6M9 14h6"/></svg>',
  fire: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22c4 0 7-2.7 7-6.5 0-3-2-5-3.5-6.5.2 2-1 3-2 3.5C13 9 12 6.5 12 3c0 0-5 4-5 10.5C7 19 9 22 12 22Z"/></svg>',
  users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg>',
  inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5h13l3.5 7v5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5l3.5-7Z"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2 4 6v6c0 5 3.4 8.6 8 10 4.6-1.4 8-5 8-10V6l-8-4Z"/></svg>'
};

var $ = function (s) { return document.querySelector(s); };
var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
var state = { stats: null, accounts: null, balances: null, view: 'overview', busy: false, checkinResult: null,
  loginAccounts: null,   // 完整 uid 的账号列表（来自 /__wb_accounts_raw__）
  loginTab: null,        // 当前登录标签：'acc:<key>' 或 'new'
  newLoginKey: null      // 新账号预先分配的持久分区 key（避免扫码后再换分区丢登录态）
};

// 主题：深色 / 白色 / 灰色，选择保存到本机 localStorage
function setTheme(t) {
  if (['dark', 'light', 'gray'].indexOf(t) < 0) t = 'dark';
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('wb-theme', t); } catch (e) {}
  $$('.theme-switch button').forEach(function (b) {
    b.classList.toggle('on', b.getAttribute('data-theme-name') === t);
  });
}
try { setTheme(localStorage.getItem('wb-theme') || 'dark'); } catch (e) { setTheme('dark'); }

// 应用版本号（与侧边栏 DESKTOP v3.0、package.json 保持一致）
var APP_VERSION = 'v3.0';

// 设置面板：菜单式二级结构——打开只显示选项入口（界面配色 / 语言 / 关于），点进去才显示内容
function openSettings() {
  var mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = '<div class="modal-box set-lg"><h3>' + t('设置', 'Settings') + '</h3>' +
    '<div class="sub">' + t('选择要查看或调整的选项。', 'Choose an option to view or adjust.') + '</div>' +
    '<div class="set-menu" id="setMenu">' +
    '<div class="set-menu-item" onclick="showSetPane(\'theme\')">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><circle cx="9" cy="9" r="1.2" fill="currentColor"/><circle cx="15" cy="9" r="1.2" fill="currentColor"/><circle cx="9" cy="15" r="1.2" fill="currentColor"/><circle cx="15" cy="15" r="1.2" fill="currentColor"/></svg>' +
      '<div><div class="sm-title">' + t('背景颜色 / 界面配色', 'Theme Color') + '</div><div class="sm-sub">' + t('深色、白色、灰色三种界面配色', 'Dark, light or gray theme') + '</div></div><span class="sm-arrow">›</span></div>' +
    '<div class="set-menu-item" onclick="showSetPane(\'lang\')">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.7 3.8 9S14.5 18.4 12 21c-2.5-2.6-3.8-5.7-3.8-9S9.5 5.6 12 3Z"/></svg>' +
      '<div><div class="sm-title">' + t('语言 / Language', 'Language / 语言') + '</div><div class="sm-sub">' + t('切换界面显示语言', 'Switch UI language') + '</div></div><span class="sm-arrow">›</span></div>' +
    '<div class="set-menu-item" onclick="showSetPane(\'about\')">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 8h.01M12 11v5"/></svg>' +
      '<div><div class="sm-title">' + t('关于', 'About') + '</div><div class="sm-sub">' + t('应用图标、版本号与功能说明', 'Icon, version and features') + '</div></div><span class="sm-arrow">›</span></div>' +
    '<div class="set-menu-item" onclick="showSetPane(\'feedback\')">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>' +
      '<div><div class="sm-title">' + t('问题反馈', 'Feedback') + '</div><div class="sm-sub">' + t('遇到问题或有建议？写下来告诉我们', 'Found an issue or suggestion? Tell us') + '</div></div><span class="sm-arrow">›</span></div>' +
    '</div>' +
    '<div id="setPane"></div>' +
    '<div class="modal-actions"><button class="btn btn-primary btn-sm" id="setOk">' + t('完成', 'Done') + '</button></div></div>';
  document.body.appendChild(mask);
  function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }
  mask.querySelector('#setOk').onclick = close;
  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });

  // 二级内容区：显示某个选项的具体内容，带返回按钮
  window.showSetPane = function (kind) {
    var pane = mask.querySelector('#setPane');
    var menu = mask.querySelector('#setMenu');
    if (kind === 'theme') {
      var cur = localStorage.getItem('wb-theme') || 'dark';
      menu.style.display = 'none';
      pane.innerHTML = '<div class="set-row"><div class="set-label">' + t('背景颜色 / 界面配色', 'Theme Color') + '</div>' +
        '<div class="theme-switch">' +
        '<button type="button" data-theme-name="dark" onclick="setTheme(\'dark\')">' + t('深色', 'Dark') + '</button>' +
        '<button type="button" data-theme-name="light" onclick="setTheme(\'light\')">' + t('白色', 'Light') + '</button>' +
        '<button type="button" data-theme-name="gray" onclick="setTheme(\'gray\')">' + t('灰色', 'Gray') + '</button>' +
        '</div></div>' +
        '<div class="modal-actions" style="justify-content:flex-start"><button class="btn btn-ghost btn-sm" onclick="backSetMenu()">' + t('‹ 返回', '‹ Back') + '</button></div>';
      pane.querySelectorAll('.theme-switch button').forEach(function (b) {
        b.classList.toggle('on', b.getAttribute('data-theme-name') === cur);
      });
    } else if (kind === 'lang') {
      var curL = getLang();
      menu.style.display = 'none';
      pane.innerHTML = '<div class="set-row"><div class="set-label">' + t('语言 / Language', 'Language / 语言') + '</div>' +
        '<div class="theme-switch">' +
        '<button type="button" class="' + (curL === 'zh' ? 'on' : '') + '" onclick="setLang(\'zh\')">中文</button>' +
        '<button type="button" class="' + (curL === 'en' ? 'on' : '') + '" onclick="setLang(\'en\')">English</button>' +
        '</div></div>' +
        '<div class="mode-note">' + t('切换后立即生效并记住。部分历史页面文案会在刷新后全部更新。', 'Applies immediately and is remembered. Some pages update fully after refresh.') + '</div>' +
        '<div class="modal-actions" style="justify-content:flex-start"><button class="btn btn-ghost btn-sm" onclick="backSetMenu()">' + t('‹ 返回', '‹ Back') + '</button></div>';
    } else if (kind === 'about') {
      menu.style.display = 'none';
      pane.innerHTML = '<div class="about-head">' +
        '<img src="/__wb_app_icon__" alt="" onerror="this.style.display=\'none\'">' +
        '<div><div class="about-name">' + t('WorkBuddy 多账号工作台', 'WorkBuddy Multi-Account Workbench') + '</div>' +
        '<div class="about-ver">' + t('版本 ', 'Version ') + APP_VERSION + ' · ' + t('便携版', 'Portable') + '</div></div></div>' +
        '<div class="about-feats">' +
        '<b>' + t('多账号管理', 'Multi-account') + '</b>' + t('：扫码登录多个 WorkBuddy 账号，凭据自动抓取入库，支持自定义备注名称。', ': sign in to multiple accounts via QR code with auto credential capture and custom notes.') + '<br>' +
        '<b>' + t('自动识别', 'Auto recognition') + '</b>' + t('：登录后自动识别账号头像与昵称，无需手动填写。', ': avatars and nicknames are recognized automatically.') + '<br>' +
        '<b>' + t('积分明细', 'Points detail') + '</b>' + t('：汇总各账号余额、今日消耗与临期积分提醒。', ': balances, daily usage and expiring-point alerts.') + '<br>' +
        '<b>' + t('数据同源', 'Same data source') + '</b>' + t('：与官方客户端数据互通，本地加密存储，随开随用。', ': interoperates with the official client; data stays on your machine.') +
        '</div>' +
        '<div class="modal-actions" style="justify-content:flex-start"><button class="btn btn-ghost btn-sm" onclick="backSetMenu()">' + t('‹ 返回', '‹ Back') + '</button></div>';
    } else if (kind === 'feedback') {
      menu.style.display = 'none';
      // 反馈页：顶部居中 Logo（透明底头像）+ 一句话 + 底部居中一排圆形小图标（抖音），为后续 GitHub 等图标预留扩展位
      pane.innerHTML = '<div style="display:flex;flex-direction:column;min-height:200px;align-items:center">' +
        '<div style="flex:1"></div>' +
        '<img src="/__wb_logo__" alt="" style="width:72px;height:72px;object-fit:contain;align-self:center;border-radius:50%;filter:drop-shadow(0 4px 10px rgba(0,0,0,.25))">' +
        '<div style="text-align:center;font-size:14px;line-height:1.7;color:var(--text,#e8ecf5);margin-top:16px">' +
          t('此软件完全免费开源，如有问题及时反馈', 'This software is completely free and open source. Please report any issues.') +
        '</div>' +
        '<div id="fbLinks" style="display:flex;justify-content:center;align-items:center;gap:18px;padding:18px 0 6px">' +
          '<img id="fbDouyin" src="/__wb_douyin_icon__" alt="" title="' + t('抖音主页', 'Douyin') + '" ' +
            'style="width:32px;height:32px;cursor:pointer;border-radius:50%;transition:transform .2s">' +
          '<img id="fbGithub" src="/__wb_github_icon__" alt="" title="' + t('开源仓库（GitHub）', 'GitHub repo') + '" ' +
            'style="width:32px;height:32px;cursor:pointer;border-radius:50%;transition:transform .2s">' +
        '</div>' +
        '<div style="flex:1"></div>' +
      '</div>';
      pane.querySelector('#fbDouyin').onclick = function () {
        fetch('/__wb_open_douyin__').catch(function () {});
        toast(t('正在打开抖音主页…', 'Opening Douyin profile…'));
      };
      pane.querySelector('#fbDouyin').addEventListener('mouseenter', function () {
        this.style.transform = 'scale(1.15)';
      });
      pane.querySelector('#fbDouyin').addEventListener('mouseleave', function () {
        this.style.transform = 'scale(1)';
      });
      pane.querySelector('#fbGithub').onclick = function () {
        fetch('/__wb_open_github__').catch(function () {});
        toast(t('正在打开开源仓库…', 'Opening GitHub repo…'));
      };
      pane.querySelector('#fbGithub').addEventListener('mouseenter', function () {
        this.style.transform = 'scale(1.15)';
      });
      pane.querySelector('#fbGithub').addEventListener('mouseleave', function () {
        this.style.transform = 'scale(1)';
      });
    }
  };
  window.backSetMenu = function () {
    mask.querySelector('#setPane').innerHTML = '';
    mask.querySelector('#setMenu').style.display = 'flex';
  };
}

// 切换签到模式：写入壳配置；自动模式会让主进程创建托盘图标（关闭窗口→后台常驻）
function setCheckinMode(mode) {
  fetch('/__wb_shell_config__', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ checkinMode: mode }) })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d || !d.ok) throw new Error('保存失败');
      state.shellCfg = d.config;
      toast(mode === 'auto' ? '已开启自动每日签到（关闭窗口将最小化到托盘后台运行）' : '已切换为手动签到模式');
      // 刷新设置弹窗里的选中态与说明文字
      var sw = document.getElementById('modeSwitch');
      if (sw) {
        sw.querySelectorAll('button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-mode') === mode); });
        var note = document.getElementById('modeNote');
        if (note) note.textContent = mode === 'auto'
          ? '已开启自动签到：关闭窗口时应用会最小化到任务栏托盘（右下角）继续后台运行，每天自动签到照常执行；首次关闭会弹窗提示。'
          : '手动模式（默认）：关闭应用即完全退出，签到由你在签到中心点「立即签到全部」完成。';
      }
      if (state.view === 'checkin') render('checkin');
    })
    .catch(function (e) { toast('签到模式切换失败：' + e.message, true); });
}

function winCtl(action) {
  if (window.wbShell && window.wbShell.winCtl) window.wbShell.winCtl(action);
}

function randomPartitionKey() {
  return (Date.now().toString(36) + Math.random().toString(36).slice(2)).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24);
}

function toast(msg, err) {
  var t = $('#toast');
  t.innerHTML = (err ? ICONS.warn : ICONS.check) + '<span></span>';
  t.querySelector('span').textContent = msg;
  t.classList.toggle('err', !!err);
  t.classList.add('show');
  clearTimeout(t._h);
  t._h = setTimeout(function () { t.classList.remove('show'); }, 2600);
}

function api(path, options) {
  var ctl = new AbortController();
  var timer = setTimeout(function () { ctl.abort(); }, 12000);
  var opt = Object.assign({ signal: ctl.signal }, options || {});
  return fetch('/shell-api' + path, opt).then(function (r) {
    clearTimeout(timer);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).catch(function (e) { clearTimeout(timer); throw e; });
}

function trigger(path) {
  var i = new Image();
  i.src = '/' + path + '?t=' + Date.now();
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

/* ---------- 多语言（中文 / English） ---------- */
function getLang() { try { return localStorage.getItem('wb-lang') || 'zh'; } catch (e) { return 'zh'; } }
// t('中文', 'English')：按当前语言返回对应文案
function t(zh, en) { return (getLang() === 'en' && en != null) ? en : zh; }
function setLang(l) {
  try { localStorage.setItem('wb-lang', l); } catch (e) {}
  applyLangChrome();
  render(state.view);
  toast(l === 'en' ? 'Switched to English' : '已切换为中文');
}
// 静态外壳（侧边栏/侧底栏）的文字随语言切换
function applyLangChrome() {
  var en = getLang() === 'en';
  var map = { overview: t('总览', 'Overview'), accounts: t('账号管理', 'Accounts'), credits: t('积分明细', 'Points Detail'), checkin: t('签到中心', 'Check-in'), login: t('扫码登录', 'QR Login') };
  document.querySelectorAll('.nav-item').forEach(function (n) {
    var v = n.getAttribute('data-view');
    var txt = map[v];
    if (!txt) return;
    // 只替换文本节点（保留 svg 图标与徽标）
    var nodes = Array.prototype.filter.call(n.childNodes, function (x) { return x.nodeType === 3 && x.textContent.trim(); });
    if (nodes.length) nodes[0].textContent = txt;
    else n.appendChild(document.createTextNode(txt));
  });
  var labels = document.querySelectorAll('.nav-label');
  if (labels[0]) labels[0].textContent = t('工作区', 'Workspace');
  if (labels[1]) labels[1].textContent = t('账户', 'Account');
  var ver = document.querySelector('.side-foot .version');
  if (ver) ver.textContent = en ? 'DESKTOP v3.0 · Same data source' : 'DESKTOP v3.0 · 数据同源';
}

function avatarClass(name) {
  var n = String(name || '');
  if (/ddec/i.test(n)) return 'v2';
  if (/62b0/i.test(n)) return '';
  return 'v3';
}

function initials(name) {
  var n = String(name || '?');
  var m = n.match(/([0-9a-fA-F]{4,})/);
  if (m) return m[1].slice(0, 4).toUpperCase();
  return n.slice(0, 2).toUpperCase();
}

function fmtClock(ts) {
  if (!ts) return '—';
  var d = new Date(ts);
  return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
}

function greet() {
  var h = new Date().getHours();
  if (h < 6) return '夜深了';
  if (h < 11) return '早上好';
  if (h < 14) return '中午好';
  if (h < 18) return '下午好';
  return '晚上好';
}

function setClock() {
  var d = new Date();
  var t = $('#clockTime'), dt = $('#clockDate');
  if (t) t.textContent = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
  if (dt) dt.textContent = d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2) + ' · ' + ['周日','周一','周二','周三','周四','周五','周六'][d.getDay()];
}

/* ---------- 页面渲染 ---------- */
var meta = {
  overview: [t('总览', 'Overview'), t('工作台首页', 'Dashboard home')],
  accounts: [t('账号管理', 'Accounts'), t('绑定账号与凭据状态', 'Bound accounts & credentials')],
  credits: [t('积分明细', 'Points Detail'), t('余额·消耗·临期明细', 'Balance · Usage · Expiring')],
  checkin: [t('签到中心', 'Check-in'), t('签到状态与自动计划', 'Status & auto plan')],
  login: [t('扫码登录', 'QR Login'), t('在应用内完成账号登录', 'Sign in inside the app')]
};

function render(view) {
  if (!meta[view]) view = 'overview';
  state.view = view;
  applyLangChrome();
  // 离开扫码登录页时卸载内嵌浏览器视图（WebContentsView 是覆盖层，需手动摘除）
  if (view !== 'login' && window.wbShell && window.wbShell.detachLoginView) window.wbShell.detachLoginView();
  $$('.nav-item').forEach(function (n) { n.classList.toggle('active', n.dataset.view === view); });
  $('#crumbTitle').textContent = meta[view][0];
  $('#crumbSub').textContent = meta[view][1];
  var box = $('#view');
  var htmlOut = '';
  try {
    if (view === 'overview') htmlOut = viewOverview();
    else if (view === 'accounts') htmlOut = viewAccounts();
    else if (view === 'credits') htmlOut = viewCredits();
    else if (view === 'checkin') htmlOut = viewCheckin();
    else if (view === 'login') htmlOut = viewLogin();
    window.__lastRender = { view: view, htmlLen: htmlOut.length, metaKeys: Object.keys(meta) };
    box.innerHTML = htmlOut;
  } catch (e) {
    box.innerHTML = '<div class="card"><div class="h2">渲染出错</div><pre style="color:var(--red);font-size:12px;margin-top:8px;white-space:pre-wrap">' + String(e && e.stack || e) + '</pre></div>';
    window.__renderError = String(e && e.stack || e);
  }
  box.scrollTop = 0;
  if (view === 'login') setupLoginView();
  return htmlOut;
}

// 今日消耗：官方明细优先（/__wb_usage__），取不到的账号回退本地基线估算
function todayUsedMerged() {
  var off = {};
  ((state.usage && state.usage.rows) || []).forEach(function (r) { off[r.uid] = r; });
  var rows = (state.points && state.points.rows) || [];
  var sum = 0, officialN = 0;
  rows.forEach(function (r) {
    var o = off[r.uid];
    if (o && o.todayCredits != null && !o.error) { sum += o.todayCredits; officialN++; }
    else sum += r.todayUsed || 0;
  });
  return { v: Math.round(sum * 100) / 100, officialN: officialN, total: rows.length };
}

// Apple Watch 活动环风格仪表盘：每个账号一条独立彩色光弧（同心多环），
// 用量多的弧长、用量少的弧短。rings: [{frac: 0~1, color}]
var GAUGE_PALETTE = ['#fbbf24', '#22d3ee', '#34d399', '#a78bfa', '#fb7185', '#60a5fa',
                     '#f472b6', '#4ade80', '#38bdf8', '#c084fc', '#fb923c', '#2dd4bf'];
function gaugeRings(valStr, label, legendHtml, rings, glowColor) {
  var R0 = 52, STEP = 7.5;
  var arcs = '';
  rings.slice(0, 8).forEach(function (rg, idx) {
    var r = R0 - idx * STEP;
    if (r < 6) return;
    var C = 2 * Math.PI * r;
    var f = Math.max(0.015, Math.min(1, rg.frac || 0));
    arcs += '<circle class="g-track" cx="60" cy="60" r="' + r.toFixed(1) + '"/>' +
      '<circle class="g-arc" cx="60" cy="60" r="' + r.toFixed(1) + '" stroke="' + rg.color + '" stroke-dasharray="' + C.toFixed(1) + '" stroke-dashoffset="' + (C * (1 - f)).toFixed(1) + '"/>';
  });
  return '<div class="gauge">' +
    '<svg viewBox="0 0 120 120">' + arcs + '</svg>' +
    '<div class="g-mid"><div class="g-val" style="color:' + glowColor + '">' + valStr + '</div><div class="g-label">' + esc(label) + '</div></div>' +
    (legendHtml ? '<div class="g-legend">' + legendHtml + '</div>' : '') +
    '</div>';
}
function gaugeLegend(items) {
  // items: [{name}] → 彩点图例（最多 8 个，多余的折叠为"等 N 个"）
  var shown = items.slice(0, 8);
  var extra = items.length - shown.length;
  var html = shown.map(function (p, i) {
    return '<span class="lg-item"><i style="background:' + GAUGE_PALETTE[i % GAUGE_PALETTE.length] + '"></i>' + esc(p.name || ('账号' + (i + 1))) + '</span>';
  }).join('');
  if (extra > 0) html += '<span class="lg-item lg-more">等 ' + extra + ' 个</span>';
  return html;
}

function viewOverview() {
  var s = state.stats || {}, a = state.accounts || {}, b = state.balances || {};
  var accts = acctList();
  var checked = accts.filter(function (x) { return x.checked; }).length;
  var rate = accts.length ? Math.round(checked / accts.length * 100) : 0;
  var circ = 2 * Math.PI * 46;
  var offset = circ * (1 - rate / 100);
  var total = s.total || 0, today = s.today || 0;
  var bestStreak = accts.reduce(function (m, x) { return Math.max(m, x.streak || 0); }, 0);
  var html = '';

  // 版本更新提示：有新版时在顶部显示提示条
  if (state.updateInfo) {
    var ui = state.updateInfo;
    html += '<div style="display:flex;align-items:center;gap:10px;padding:10px 16px;margin-bottom:12px;' +
      'border-radius:10px;background:linear-gradient(120deg,#1e3a5f,#2d5a8f);border:1px solid rgba(91,140,255,.3)">' +
      '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#7db4ff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>' +
      '<div style="flex:1;font-size:13px;color:#eaf1ff">' +
        t('发现新版本 ', 'New version available: ') + '<b>' + esc(ui.version || '') + '</b>' +
        (ui.note ? ' · ' + esc(ui.note) : '') +
      '</div>' +
      '<button class="btn btn-primary btn-sm" onclick="openUpdateUrl()">' + t('查看更新', 'View Update') + '</button>' +
      '<button class="btn btn-ghost btn-sm" onclick="dismissUpdate()" style="color:#aab8d8">✕</button>' +
    '</div>';
  }

  // 开屏刷新中：数据还没拉回来时显示"正在同步数据"进度条
  if (state.refreshing) {
    html += '<div class="refresh-bar"><div class="rb-track"><div class="rb-fill"></div></div>' +
      '<span class="rb-txt">' + ICONS.refresh + ' ' + t('正在同步数据…', 'Syncing data…') + '</span></div>';
  }

  // 积分大仪表盘：Apple Watch 风格双仪表——可用积分 / 今日消耗，每账号一条彩色光弧
  var t3 = (state.points && state.points.totals) || {};
  var remainV = Math.round(t3.remain || 0);
  var tu = todayUsedMerged();
  var todayUsedV = tu.v;
  // 按账号拆环：官方明细优先，取不到的账号用本地基线估算
  var offMap = {};
  ((state.usage && state.usage.rows) || []).forEach(function (r) { offMap[r.uid] = r; });
  var per = ((state.points && state.points.rows) || []).map(function (r, i) {
    var o = offMap[r.uid];
    var tdy = (o && o.todayCredits != null && !o.error) ? o.todayCredits : (r.todayUsed || 0);
    return { name: r.displayName || r.name || ('账号' + (i + 1)), remain: r.remain || 0, today: tdy };
  });
  if (!per.length && remainV) per = [{ name: '积分', remain: remainV, today: todayUsedV }];
  var maxRemain = Math.max.apply(null, per.map(function (p) { return p.remain; }).concat([1]));
  var maxToday = Math.max.apply(null, per.map(function (p) { return p.today; }).concat([50]));
  var remainRings = per.map(function (p, i) { return { frac: p.remain / maxRemain, color: GAUGE_PALETTE[i % GAUGE_PALETTE.length] }; });
  var todayRings = per.map(function (p, i) { return { frac: p.today / maxToday, color: GAUGE_PALETTE[i % GAUGE_PALETTE.length] }; });
  var lg = gaugeLegend(per);
  html += '<div class="dash"><div class="dash-grid gauge2">' +
    gaugeRings(remainV.toLocaleString() + '<small>' + t('分', 'pts') + '</small>', t('可用积分', 'Available Points'), lg, remainRings, '#fcd34d') +
    gaugeRings((Math.round(todayUsedV * 100) / 100).toLocaleString() + '<small>' + t('分', 'pts') + '</small>', t('今日消耗', 'Used Today'), lg, todayRings, '#5eead4') +
    '</div>' +
    '<div class="dash-foot"><span>' + t('环上每条光弧代表一个账号：用量多弧长、用量少弧短', 'Each arc is one account: longer arc = more points') + '</span>' +
    '<button class="btn btn-ghost btn-sm" onclick="doRefreshPoints()">' + ICONS.refresh + ' ' + t('刷新积分', 'Refresh') + '</button></div></div>';

  html += '<div class="hero"><div class="hero-in"><div class="hero-txt">' +
    '<div class="hero-badge">' + ICONS.shield + ' 本地运行 · 数据不出机</div>' +
    '<h1>' + greet() + '，<span>工作台已就绪</span></h1>' +
    '<p>当前绑定 <b>' + (s.bound || a.count || 0) + '</b> 个账号，今日已获得 <b>' + today + '</b> 积分。' +
    '一键签到会在后台静默执行，无需打开任何网页。</p>' +
    '<div class="hero-actions">' +
      '<button class="btn btn-primary" onclick="doCheckin()">' + ICONS.check + ' 一键签到全部账号</button>' +
      '<button class="btn btn-ghost" onclick="render(\'login\')">' + ICONS.qr + ' 扫码登录</button>' +
      '<button class="btn btn-ghost" onclick="doRefresh()">' + ICONS.refresh + ' 刷新数据</button>' +
    '</div></div>' +
    '<div class="hero-ring"><svg viewBox="0 0 112 112">' +
      '<defs><linearGradient id="ringGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#5b8cff"/><stop offset="100%" stop-color="#9b6bff"/></linearGradient></defs>' +
      '<circle class="ring-bg" cx="56" cy="56" r="46"/>' +
      '<circle class="ring-fg" cx="56" cy="56" r="46" stroke-dasharray="' + circ.toFixed(1) + '" stroke-dashoffset="' + offset.toFixed(1) + '"/>' +
      '</svg><div class="ring-txt"><b>' + rate + '%</b><span>今日签到</span></div></div>' +
    '</div></div>';
  html += statusBoxHtml();

  html += '<div class="section"><div class="grid g4">' +
    statCard(t('总消耗量', 'Total Used'), Math.round(t3.used || 0).toLocaleString(), t('分', 'pts'), 'coin gold', t('各账号历史消耗合计', 'All-time usage')) +
    statCard(t('今日获得', 'Earned Today'), today.toLocaleString(), t('分', 'pts'), 'check green', t('今日已签到 ' + checked + '/' + accts.length + ' 个', 'Checked in ' + checked + '/' + accts.length)) +
    statCard(t('累计签到', 'Total Check-in'), (s.total || 0).toLocaleString(), t('分', 'pts'), 'users blue', t('各账号累计签到积分', 'All accounts total')) +
    statCard(t('最长连续', 'Best Streak'), bestStreak, t('天', 'd'), 'fire purple', t('坚持签到中', 'Keep it up')) +
  '</div></div>';

  html += '<div class="section"><div class="section-head"><div class="h2"><span class="bar"></span>账号概览</div>' +
    '<span class="more" onclick="render(\'accounts\')">查看全部 ' + ICONS.arrow + '</span></div>';
  html += accts.length ? '<div class="acct-grid">' + accts.map(accountCard).join('') + '</div>' : emptyBox('暂无绑定账号，点击上方「扫码登录」添加');
  html += '</div>';

  html += '<div class="section"><div class="grid g2">' +
    '<div class="card"><div class="section-head" style="margin-bottom:8px"><div class="h2"><span class="bar"></span>' + t('运行计划', 'Run Plan') + '</div></div>' +
      '<div class="list-row"><span class="lbl">' + t('下次自动签到', 'Next auto check-in') + '</span><span class="val">' + esc((s.next_auto || {}).text || '—') + '</span></div>' +
      '<div class="list-row"><span class="lbl">' + t('数据更新时间', 'Data updated at') + '</span><span class="val">' + esc((s.updated_at || '').slice(11, 16) || '—') + '</span></div>' +
      '<div class="list-row"><span class="lbl">' + t('引擎状态', 'Engine') + '</span><span class="val" style="color:var(--green)">' + t('运行中', 'Running') + '</span></div>' +
      '<div class="list-row"><span class="lbl">' + t('数据目录', 'Data directory') + '</span><span class="val" style="font-size:10.5px;color:var(--muted)">' + esc(a.directory || '—') + '</span></div>' +
    '</div></div></div>';
  return html;
}

function statCard(label, val, unit, icon, foot) {
  var color = icon.split(' ')[1] || 'blue';
  return '<div class="stat"><div class="stat-top"><span class="stat-label">' + esc(label) + '</span>' +
    '<span class="stat-icon ' + color + '">' + ICONS[color === 'gold' ? 'coin' : color === 'green' ? 'check' : color === 'purple' ? 'fire' : 'users'] + '</span></div>' +
    '<div class="stat-val">' + esc(val) + '<small>' + esc(unit) + '</small></div>' +
    '<div class="stat-foot">' + esc(foot) + '</div></div>';
}

// 按 uid 前缀合并本地 meta（头像/昵称/备注）：签到中心、积分钱包、账号管理统一用它，
// 保证识别到的头像和名称在各页面都正常显示
function acctMeta(x) {
  var meta = (state.loginAccounts || []).filter(function (a) {
    return String(a.uid || '').indexOf(String(x.uid || '').replace(/…$/, '')) === 0;
  })[0] || {};
  var name = meta.custom_name && meta.name ? meta.name : (meta.nickname || x.name || '');
  return { meta: meta, avatar: meta.avatar || '', name: name };
}

function accountCard(x) {
  // 用它判断会导致其它正常账号被误标"已停用"。健康只看签到状态/凭据错误码。
  var bad = /AUTH_REJECTED|AUTH_ERROR|INVALID|EXPIRED|NO_CRED|MISSING/i.test(x.status || '') ||
            /AUTH_REJECTED|AUTH_ERROR/i.test(x.report || '');
  var ok = !bad;
  var status = ok ? '正常' : (/AUTH_REJECTED/i.test(x.status || '') ? '凭据失效' : '异常');
  var cls = ok ? 'ok' : 'bad';
  var m = acctMeta(x);
  var av = m.avatar;
  var avHtml = av ? '<img class="avatar-img" src="' + esc(av) + '" alt="">' : esc(initials(m.name));
  var note = m.meta.custom_name && m.meta.name && m.meta.name !== x.name ? ' <span class="acct-note">备注：' + esc(m.meta.name) + '</span>' : '';
  var bal = (state.balances && state.balances.rows || []).filter(function (r) {
    return String(r.uid || '').indexOf(String(x.uid || '').replace(/…$/, '')) === 0;
  })[0] || {};
  var pr = pointRow(x);
  return '<div class="acct ' + (ok ? '' : 'inactive') + '">' +
    '<div class="acct-head"><div class="avatar ' + avatarClass(x.name) + '">' + avHtml + '</div>' +
      '<div><div class="acct-name">' + esc(m.name) + note +
        '<button class="rename-btn" onclick="renameAccount(\'' + esc(x.uid) + '\')" title="自定义名称">改名</button>' +
        '<button class="del-btn" onclick="deleteAccount(\'' + esc(x.uid) + '\')" title="删除账号">删除</button></div>' +
        '<div class="acct-uid">UID ' + esc(x.uid) + '</div></div>' +
      '<span class="status-tag ' + cls + '"><span class="dot ' + (ok ? 'ok' : 'bad') + '"></span>' + status + '</span></div>' +
    '<div class="acct-metrics">' +
      '<div><div class="metric-label">累计积分</div><div class="metric-val gold">' + (x.total || 0).toLocaleString() + '</div></div>' +
      '<div><div class="metric-label">今日积分</div><div class="metric-val green">+' + (x.today || 0) + '</div></div>' +
      '<div><div class="metric-label">现有积分</div><div class="metric-val gold">' + (bal.balance != null ? Math.round(bal.balance).toLocaleString() : '—') + '</div></div>' +
      '<div><div class="metric-label">今日消耗</div><div class="metric-val" style="color:var(--red)">' + (pr ? pr.todayUsed : 0) + '</div></div>' +
      '<div><div class="metric-label">连续签到</div><div class="metric-val blue">' + (x.streak || 0) + ' 天</div></div>' +
    '</div>' +
    (x.report ? '<div class="acct-report">' + esc(x.report) + '</div>' : '') +
  '</div>';
}

// 积分详情行：按 uid 前缀双向匹配（引擎侧与本地侧都可能是完整或截断 uid）
function pointRow(x) {
  return ((state.points && state.points.rows) || []).filter(function (r) {
    var a = String(r.uid || ''), b = String(x.uid || '').replace(/…$/, '');
    if (!a || !b) return false;
    return a.indexOf(b) === 0 || b.indexOf(a) === 0;
  })[0] || null;
}

function expiryBlock(rows) {
  if (!rows || !rows.length) return emptyBox('暂无积分数据');
  var out = '';
  rows.forEach(function (r) {
    var ex = (r.packages || []).filter(function (p) { return p.code === '__EXPIRY__'; })[0];
    if (!ex || !ex.expiry_items || !ex.expiry_items.length) return;
    var items = ex.expiry_items.slice().sort(function (a, b) { return (a.days || 999) - (b.days || 999); }).slice(0, 5);
    out += '<div style="font-size:11.5px;color:var(--muted);margin:4px 0 3px"><b style="color:var(--text)">' + esc(r.name) + '</b> · 共 ' + ex.expiry_items.length + ' 批待到期</div>';
    items.forEach(function (it) {
      var soon = (it.days || 99) <= 7;
      out += '<div class="expiry-item"><span class="amt">' + Math.round(it.remain || 0) + ' 分</span>' +
        '<span class="when">' + esc(String(it.end || '').slice(5, 16)) + '</span>' +
        '<span class="days" style="' + (soon ? 'color:var(--red)' : '') + '">' + (it.days || '—') + ' 天后</span></div>';
    });
  });
  return out || '<div class="alert info">' + ICONS.shield + '<span>当前没有即将到期的积分批次。</span></div>';
}

function emptyBox(msg) {
  return '<div class="empty">' + ICONS.inbox + '<div>' + esc(msg) + '</div></div>';
}

// 账号列表：优先引擎数据；引擎接口失败/为空（如某个坏账号导致整体报错）时，
// 用本地注册表 /__wb_accounts_raw__ 数据兜底渲染，保证单个坏账号不再拖垮整个界面
function acctList() {
  var eng = (state.accounts && state.accounts.accounts) || [];
  // uid 归一化（完整 uuid / 短 hex 统一取前 8 位）：保证引擎列表与签到数据稳定匹配，
  // 不会因任一侧 uid 格式差异导致签到天数显示为 0
  function uid8(u) {
    var s = String(u || '').toLowerCase().replace(/…$/, '');
    var m = s.match(/^([0-9a-f]{8,})/);
    return m ? m[1].slice(0, 8) : s.slice(0, 8);
  }
  // 合并签到数据（state.stats.accounts 有 checked/streak/total/today）
  var statMap = {};
  ((state.stats && state.stats.accounts) || []).forEach(function (x) {
    statMap[uid8(x.uid)] = x;
  });
  if (eng.length) {
    return eng.map(function (a) {
      var s = statMap[uid8(a.uid)] || {};
      return {
        name: a.name, uid: a.uid,
        credential_exists: a.credential_exists,
        last_result: a.last_result, expires_at: a.expires_at,
        last_run_at: a.last_run_at, active: a.active, status: a.status, report: a.report,
        total: s.total || 0, today: s.today || 0, streak: s.streak || 0,
        checked: s.checked || false, checked_at: s.checked_at || ''
      };
    });
  }
  // 引擎列表为空/失败：用签到数据本身渲染（保底展示签到天数，不因引擎抖动清零）
  var statList = ((state.stats && state.stats.accounts) || []);
  if (statList.length) {
    return statList.map(function (x) {
      return {
        name: x.name || ('账号 ' + uid8(x.uid)), uid: x.uid, credential_exists: true,
        last_result: x.last_result || '', expires_at: '', last_run_at: x.checked_at || '',
        active: false, status: x.status || '', report: x.report || '',
        total: x.total || 0, today: x.today || 0, streak: x.streak || 0,
        checked: !!x.checked, checked_at: x.checked_at || ''
      };
    });
  }
  return (state.loginAccounts || []).map(function (m) {
    return { name: m.name || m.nickname || '账号', uid: m.uid, credential_exists: true,
      last_result: '', expires_at: '', last_run_at: '', active: false, status: '', report: '',
      total: 0, today: 0, streak: 0, checked: false };
  });
}

function viewAccounts() {
  var a = state.accounts || {}, s = state.stats || {};
  var list = acctList();
  var html = '';
  html += '<div class="section"><div class="section-head"><div class="h2"><span class="bar"></span>已绑定账号 <span style="color:var(--muted);font-weight:400;font-size:12px">(' + list.length + ')</span></div>' +
    '<span class="more" onclick="loadData(\'accounts\')">' + ICONS.refresh + ' 刷新</span></div>';
  html += list.length ? '<div class="acct-grid">' + list.map(function (r, i) {
    // active 表示"引擎当前正在使用的账号"，不是健康状态；健康只看凭据存在与最近结果
    var badResult = /AUTH_REJECTED|AUTH_ERROR|INVALID|EXPIRED|NO_CRED|MISSING/i.test(r.last_result || '');
    var ok = r.credential_exists !== false && !badResult;
    var meta = (state.loginAccounts || []).filter(function (a) { return String(a.uid || '').indexOf(String(r.uid || '').replace(/…$/, '')) === 0; })[0] || {};
    var av = meta.avatar || '';
    var avHtml = av ? '<img class="avatar-img" src="' + esc(av) + '" alt="">' : esc(initials(r.name));
    var note = meta.custom_name && meta.name && meta.name !== r.name ? ' <span class="acct-note">备注：' + esc(meta.name) + '</span>' : '';
    return '<div class="acct ' + (ok ? '' : 'inactive') + '">' +
      '<div class="acct-head"><div class="avatar ' + (i % 2 ? 'v2' : '') + '">' + avHtml + '</div>' +
        '<div><div class="acct-name">' + esc(r.name) + note +
          '<button class="rename-btn" onclick="renameAccount(\'' + esc(r.uid) + '\')" title="自定义名称">改名</button>' +
          '<button class="del-btn" onclick="deleteAccount(\'' + esc(r.uid) + '\')" title="删除账号">删除</button></div>' +
          '<div class="acct-uid">UID ' + esc(r.uid) + '</div></div>' +
        '<span class="status-tag ' + (ok ? 'ok' : 'bad') + '"><span class="dot ' + (ok ? 'ok' : 'bad') + '"></span>' + (ok ? '正常' : '异常') + '</span></div>' +
      '<div class="acct-metrics">' +
        '<div><div class="metric-label">凭据</div><div class="metric-val" style="font-size:12px">' + (r.credential_exists === false ? '缺失' : '有效') + '</div></div>' +
        '<div><div class="metric-label">最近签到</div><div class="metric-val" style="font-size:12px">' + esc(r.last_result || '—') + '</div></div>' +
      '</div>' +
      '<div class="acct-report">最近运行：' + esc(String(r.last_run_at || '—').slice(0, 16).replace('T', ' ')) + '</div>' +
    '</div>';
  }).join('') : emptyBox('暂无绑定账号');
  html += '<div class="add-acct-box" onclick="render(\'login\')" title="前往扫码登录">' +
    '<div class="add-plus">+</div>' +
    '<div><div class="add-text">添加账号</div><div class="add-sub">点击前往扫码登录，扫码后自动入库</div></div>' +
    '</div>';
  html += '</div>';
  return html;
}

function viewCredits() {
  var p = state.points || {};
  var rows = (p.rows && p.rows.length ? p.rows : (state.balances && state.balances.rows || []).map(function (r) {
    var used = (r.total || 0) - (r.balance || 0);
    return { uid: r.uid, name: r.name, displayName: acctMeta(r).name, avatar: acctMeta(r).avatar,
      plan: r.plan, status: r.status, remain: r.balance, totalGained: r.total, usedTotal: Math.round(used), todayUsed: 0, expiringSoon: [] };
  }));
  var tot = p.totals || {};
  var tu = todayUsedMerged();
  var usageRows = {};
  ((state.usage && state.usage.rows) || []).forEach(function (r) { usageRows[r.uid] = r; });
  // 引擎余额原始数据（提取过期信息）
  var balRows = (state.balances && state.balances.rows) || [];
  var html = '';
  html += '<div class="section"><div class="grid g4">' +
    statCard(t('剩余积分', 'Remaining'), Math.round(tot.remain || 0).toLocaleString(), t('分', 'pts'), 'coin gold', t('汇总 ' + rows.length + ' 个账号实时余额', 'Live balance of ' + rows.length + ' accounts')) +
    statCard(t('积分总额', 'Total Earned'), Math.round(tot.gained || 0).toLocaleString(), t('分', 'pts'), 'check green', t('各账号累计获得积分', 'Points earned by all accounts')) +
    statCard(t('今日消耗', 'Used Today'), tu.v.toLocaleString(), t('分', 'pts'), 'fire purple', tu.officialN === tu.total && tu.total > 0 ? t('官方消耗明细 · 精确', 'Official records · exact') : t('官方明细部分可用，含本地估算', 'Official partial, local estimate')) +
    statCard(t('总共消耗', 'Total Used'), Math.round(tot.used || 0).toLocaleString(), t('分', 'pts'), 'users blue', t('各账号历史消耗合计', 'All-time usage')) +
  '</div></div>';
  html += '<div class="section"><div class="section-head"><div class="h2"><span class="bar"></span>' + t('各账号余额与消耗', 'Per-account balance & usage') + '</div>' +
    '<span class="more" onclick="doRefreshPoints()">' + ICONS.refresh + ' ' + t('刷新实时余额', 'Refresh') + '</span></div>';
  html += rows.length ? '<div class="grid g2">' + rows.map(function (r) {
    var pct = r.totalGained ? Math.max(0, Math.min(100, Math.round((r.remain || 0) / r.totalGained * 100))) : 0;
    var u = usageRows[r.uid] || {};
    var hasOfficial = u.records && u.records.length > 0;
    // 近 7 天每日消耗（官方明细优先，无官方时用本地 todayUsed 显示一条）
    var last7 = (u.days || []).slice(-7);
    var max7 = Math.max.apply(null, [1].concat(last7.map(function (x) { return x.credits; })));
    var bars = last7.map(function (x) {
      var h = Math.max(3, Math.round(x.credits / max7 * 42));
      return '<div class="d7-col"><div class="d7-bar" style="height:' + h + 'px"></div><div class="d7-lbl">' + esc(x.date.slice(5)) + '</div></div>';
    }).join('');
    // 过期信息（从引擎余额 packages __EXPIRY__ 提取 ≤10 天）
    var balRow = balRows.filter(function (b) { return String(b.uid || '') === String(r.uid || ''); })[0] || {};
    var exPkg = (balRow.packages || []).filter(function (p) { return p.code === '__EXPIRY__'; })[0];
    var exItems = (exPkg && exPkg.expiry_items || []).filter(function (it) { return (it.days || 999) <= 10; })
      .sort(function (a, b) { return (a.days || 999) - (b.days || 999); });
    var expHtml = exItems.length ? '<div class="expiry-block"><div class="exp-title">' + t('10 天内过期', 'Expiring ≤10d') + '（' + exItems.length + ' 批）</div>' +
      exItems.map(function (it) {
        var soon = (it.days || 99) <= 3;
        return '<div class="expiry-item"><span class="amt">' + Math.round(it.remain || 0) + ' 分</span>' +
          '<span class="when">' + esc(String(it.end || '').slice(5, 16)) + '</span>' +
          '<span class="days" style="' + (soon ? 'color:var(--red);font-weight:700' : '') + '">' + (it.days || '—') + ' 天后</span></div>';
      }).join('') + '</div>' : '';
    // 最近消耗明细（官方数据；无官方时显示本地今日消耗摘要）
    var recHtml = '';
    if (hasOfficial) {
      recHtml = '<div class="rec-block"><div class="rec-title">' + t('最近消耗明细', 'Recent records') + '</div>' +
        u.records.slice(0, 6).map(function (rec) {
          return '<div class="usage-item inline"><span class="u-time">' + esc(rec.time) + '</span>' +
            '<span class="u-model">' + esc(rec.model || rec.client || '—') + '</span>' +
            '<span class="u-input">' + esc((rec.input || '').slice(0, 40)) + '</span>' +
            '<span class="u-credit" style="' + (rec.credits > 0 ? 'color:var(--red);font-weight:700' : 'color:var(--dim)') + '">' + rec.credits + '</span></div>';
        }).join('') + '</div>';
    } else if (r.todayUsed > 0) {
      recHtml = '<div class="rec-block"><div class="rec-title">' + t('今日消耗（本地统计）', 'Today usage (local)') + '</div>' +
        '<div class="usage-item"><span class="u-time">' + t('今日', 'Today') + '</span>' +
        '<span class="u-model">' + t('桌面版引擎', 'Desktop engine') + '</span>' +
        '<span class="u-credit" style="color:var(--red);font-weight:700">' + r.todayUsed + ' 分</span></div></div>';
    }
    return '<div class="card card-hover"><div class="acct-head"><div class="avatar ' + avatarClass(r.name) + '">' +
      (r.avatar ? '<img class="avatar-img" src="' + esc(r.avatar) + '" alt="">' : esc(initials(r.displayName || r.name))) + '</div>' +
      '<div><div class="acct-name">' + esc(r.displayName || r.name) + '</div><div class="acct-uid">' + esc(r.plan || '默认套餐') + ' · ' + esc(r.status || '') + '</div></div>' +
      '<div style="margin-left:auto;text-align:right"><div style="font-size:20px;font-weight:750;color:var(--gold)">' + Math.round(r.remain || 0).toLocaleString() + '</div>' +
      '<div style="font-size:10px;color:var(--dim)">' + t('剩余积分', 'Remaining') + '</div></div></div>' +
      '<div class="acct-metrics">' +
        '<div><div class="metric-label">' + t('积分总额', 'Total Earned') + '</div><div class="metric-val gold">' + (r.totalGained || 0).toLocaleString() + '</div></div>' +
        '<div><div class="metric-label">' + t('今日消耗', 'Used Today') + '</div><div class="metric-val" style="color:var(--red)">' + ((u.todayCredits != null && !u.error) ? u.todayCredits : (r.todayUsed || 0)) + '</div></div>' +
        '<div><div class="metric-label">' + t('总共消耗', 'Total Used') + '</div><div class="metric-val blue">' + (r.usedTotal || 0).toLocaleString() + '</div></div>' +
        '<div><div class="metric-label">' + t('剩余比例', 'Remaining') + '</div><div class="metric-val green">' + pct + '%</div></div>' +
      '</div>' +
      '<div class="bar-track" style="margin-top:10px"><div class="bar-fill gold" style="width:' + pct + '%"></div></div>' +
      (last7.length ? '<div class="d7-wrap"><div class="d7-title">' + t('近 7 天每日消耗', 'Daily usage, last 7 days') + (hasOfficial ? '' : '（本地）') + '</div><div class="d7-row">' + bars + '</div>' +
        (hasOfficial ? '<div style="font-size:10px;color:var(--dim);margin-top:4px">' + t('近 7 天合计 ', 'Last 7 days total ') + '<b style="color:var(--red)">' + last7.reduce(function (s, x) { return s + x.credits; }, 0).toLocaleString() + '</b>' + t(' 分（官方明细）', ' pts (official)') + '</div>'
        : '<div style="font-size:10px;color:var(--dim);margin-top:4px">' + t('官方明细不可用，显示本地统计', 'Official records unavailable, showing local estimate') + '</div>') + '</div>' : '') +
      expHtml + recHtml +
      '</div>';
  }).join('') : emptyBox('暂无积分数据');
  html += '</div></div>';
  return html;
}


// ---------- 成长计划活跃状态（与积分签到是两套机制） ----------
// 取某账号的活跃状态：{ok:是否查到, active:今天是否打卡, cards:补登卡张数}
function actInfo(uid) {
  var rows = state.activity || [];
  var key = String(uid || '').slice(0, 8);   // 统计里是 8 位短前缀，活跃数据是完整 uuid
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].uid || '').slice(0, 8) === key) {
      return { ok: !!rows[i].ok, active: (rows[i].todayScore || 0) > 0, cards: rows[i].cards || 0 };
    }
  }
  return { ok: false, active: false, cards: 0 };
}
function loadActivity(cb) {
  // 注意：shell 自有接口不能用 api()（它会加 /shell-api 前缀转发给引擎 → 404）
  fetch('/__wb_activity__').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); }).then(function (d) {
    state.activity = (d && d.rows) || [];
    if (cb) cb(state.activity);
  }).catch(function () { state.activity = []; if (cb) cb([]); });
}
// 日常问候语库（每次随机挑一句，只发一条）——自然日常闲聊，参考常见问候语整理
var DAILY_CHAT_TOPICS = [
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
// 给指定账号随机发一句日常问候：全程后台隐藏窗口操作，不切换视图、不跳转网页对话框。
// 后端在该账号自己的持久分区里完成 首页 →「在线使用 WorkBuddy」→ 对话页发消息，等回复结束再关窗。
function sendDailyChat(uid) {
  // 防抖：同一账号正在发送时忽略重复点击，避免多窗口互相挤掉会话
  if (!window.__greetBusy) window.__greetBusy = {};
  if (window.__greetBusy[uid]) { toast(t('该账号正在发送中，请稍候', 'Already sending to this account'), true); return; }
  window.__greetBusy[uid] = true;
  var msg = DAILY_CHAT_TOPICS[Math.floor(Math.random() * DAILY_CHAT_TOPICS.length)];
  toast(t('正在该账号的独立浏览器里发送：', 'Sending in this account\'s own browser: ') + msg);
  // 后端最多等约 5 分钟（可见窗口要真实加载页面），这里留 340 秒兜底
  var ctl = new AbortController();
  var timer = setTimeout(function () { ctl.abort(); }, 340000);
  fetch('/__wb_send_msg__', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: uid, message: msg }), signal: ctl.signal })
    .then(function (r) { clearTimeout(timer); return r.json(); })
    .then(function (d) {
      if (d && d.ok) { toast(d.msg || t('已发送', 'Sent')); loadActivity(function () { if (state.view === 'checkin') render('checkin'); }); }
      else if (d && d.needScan) toast((d && d.msg) || t('该账号需要在它的独立浏览器窗口里扫码', 'This account needs a QR scan in its own browser window'), true);
      else toast((d && d.msg) || t('发送失败', 'Send failed'), true);
    })
    .catch(function (e) { toast(t('发送失败：', 'Send failed: ') + e.message, true); })
    .finally(function () { window.__greetBusy[uid] = false; });
}

// 切换问候模式：manual 手动点「打个招呼」；auto 每天定时、只给今日活跃未打卡的账号发
function setGreetMode(mode) {
  fetch('/__wb_shell_config__', { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ greetMode: mode }) })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d || !d.ok) throw new Error('保存失败');
      state.shellCfg = d.config;
      toast(mode === 'auto'
        ? t('已开启自动问候：每天定时只给未打卡账号发一句，后台静默执行', 'Auto greeting on: daily, one message to accounts not yet checked in')
        : t('已切换为手动问候模式', 'Switched to manual greeting'));
      if (state.view === 'checkin') render('checkin');
    })
    .catch(function (e) { toast(t('问候模式切换失败：', 'Failed to switch greeting mode: ') + e.message, true); });
}

// 立即执行一次自动问候（只挑今日未打卡账号），用于手动验证
function runGreetNow() {
  toast(t('正在后台检查活跃状态并问候未打卡账号…', 'Checking activity and greeting unchecked accounts in background…'));
  fetch('/__wb_greet__', { method: 'POST' })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d || d.ok === false) throw new Error((d && (d.msg || d.error)) || '执行失败');
      var ok = (d.results || []).filter(function (x) { return x.ok; }).length;
      toast(t('自动问候完成：', 'Auto greeting done: ') + ok + ' / ' + (d.results || []).length + t(' 个账号已发送', ' accounts sent'));
      loadActivity(function () { if (state.view === 'checkin') render('checkin'); });
    })
    .catch(function (e) { toast(t('自动问候失败：', 'Auto greeting failed: ') + e.message, true); });
}

// 给指定账号发一条消息（网页版对话页）
function sendMsgTo(uid) {
  var msg = window.prompt(t('给该账号发送一条消息（发送后会等对方回复生成完再关闭）', 'Send a message (waits until the reply finishes)'), '今天天气怎么样？');
  if (!msg) return;
  toast(t('发送中…', 'Sending…'));
  fetch('/__wb_send_msg__', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ uid: uid, message: msg }) })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && d.ok) toast(d.msg || t('已发送', 'Sent'));
      else toast((d && d.msg) || t('发送失败', 'Send failed'), true);
    })
    .catch(function (e) { toast(t('发送失败：', 'Send failed: ') + e.message, true); });
}

function acctDisplayName(uid) {
  var all = [];
  if (state.loginAccounts && state.loginAccounts.length) all = all.concat(state.loginAccounts);
  if (state.stats && state.stats.accounts) all = all.concat(state.stats.accounts);
  var hit = all.filter(function (a) {
    return String(a.uid || '').slice(0, 8) === String(uid || '').slice(0, 8);
  })[0];
  if (!hit) return String(uid || '').slice(0, 8);
  return hit.name || (hit.meta && hit.meta.name) || String(uid || '').slice(0, 8);
}

// 手动会话同步：选目标账号 → 后端读取源账号当前会话 → 发到目标账号并等待回复
function openSessionSync(fromUid) {
  var fromName = acctDisplayName(fromUid);
  var targets = (state.loginAccounts || []).filter(function (a) {
    return a.uid && String(a.uid).slice(0, 8) !== String(fromUid || '').slice(0, 8);
  });
  if (!targets.length) { toast(t('至少需要一个其他账号才能同步', 'Need another account to sync'), true); return; }
  if (document.getElementById('wbSyncMask')) return;
  var mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.id = 'wbSyncMask';
  var opts = targets.map(function (a) {
    return '<option value="' + esc(a.uid || '') + '">' + esc(a.name || acctDisplayName(a.uid)) + '</option>';
  }).join('');
  mask.innerHTML = '<div class="modal-box"><h3>' + t('同步会话', 'Sync session') + '</h3>' +
    '<div class="sub">' + t('来源账号：', 'From: ') + esc(fromName) + '。将读取该账号当前会话的最近 12 条对话，整理后发到目标账号。' + '</div>' +
    '<div style="font-size:12px;margin-bottom:6px">' + t('目标账号', 'To account') + '</div>' +
    '<select id="wbSyncTarget" style="width:100%;height:38px;border-radius:9px;border:1px solid var(--line2);background:var(--bg);color:var(--text);padding:0 10px;font-size:13px;outline:none">' + opts + '</select>' +
    '<div class="sub" id="wbSyncHint" style="margin-top:10px;margin-bottom:0">' + t('目标账号会消耗积分；源账号不变。', 'Target account will use credits. Source account unchanged.') + '</div>' +
    '<div class="modal-actions">' +
    '<button class="btn btn-ghost btn-sm" id="wbSyncCancel">' + t('取消', 'Cancel') + '</button>' +
    '<button class="btn btn-primary btn-sm" id="wbSyncGo">' + t('开始同步', 'Start sync') + '</button>' +
    '</div></div>';
  document.body.appendChild(mask);
  function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }
  mask.querySelector('#wbSyncCancel').onclick = close;
  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
  mask.querySelector('#wbSyncGo').onclick = function () {
    var toUid = mask.querySelector('#wbSyncTarget').value;
    if (!toUid) { toast(t('请选择目标账号', 'Choose a target account'), true); return; }
    var btn = this;
    var hint = mask.querySelector('#wbSyncHint');
    btn.disabled = true;
    btn.textContent = t('正在提取…', 'Extracting…');
    hint.textContent = t('正在读取源账号当前会话，请勿关闭窗口…', 'Reading source session, please keep the window open…');
    var ctl = new AbortController();
    var timer = setTimeout(function () { ctl.abort(); }, 240000);
    fetch('/__wb_sync_session__', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fromUid: fromUid, toUid: toUid }), signal: ctl.signal
    }).then(function (r) { clearTimeout(timer); return r.json(); }).then(function (d) {
      if (d && d.ok) { close(); toast(d.msg || t('同步完成', 'Synced')); }
      else { hint.textContent = (d && d.msg) || t('同步失败', 'Sync failed'); btn.disabled = false; btn.textContent = t('重试', 'Retry'); }
    }).catch(function (e) {
      clearTimeout(timer);
      hint.textContent = t('同步失败：', 'Sync failed: ') + e.message;
      btn.disabled = false;
      btn.textContent = t('重试', 'Retry');
    });
  };
}

function viewCheckin() {
  if (!state.activity) loadActivity(function () { if (state.view === 'checkin') render('checkin'); });
  var s = state.stats || {};
  var accts = acctList();
  var checked = accts.filter(function (x) { return x.checked; }).length;
  var mode = (state.shellCfg && state.shellCfg.checkinMode) || 'manual';
  var greetMode = (state.shellCfg && state.shellCfg.greetMode) || 'manual';
  var html = '';
  html += '<div class="hero"><div class="hero-in"><div class="hero-txt">' +
    (mode === 'auto'
      ? '<div class="hero-badge">' + ICONS.clock + ' ' + t('自动每日签到 · 后台静默运行', 'Auto daily check-in · runs silently') + '</div>' +
        '<h1>' + t('今日签到', "Today's Check-in") + ' <span>' + checked + ' / ' + accts.length + '</span></h1>' +
        '<p>' + t('已开启自动签到：每天 ', 'Auto check-in enabled: runs daily at ') + '<b>' + esc((s.next_auto || {}).text || '—') + '</b>' + t(' 自动执行，失败任务按 10 分钟 / 40 分钟两轮自动重试。关闭窗口时应用最小化到任务栏托盘，保持后台运行不中断。', '; failed jobs retry after 10 / 40 minutes. Closing the window keeps the app running in the tray.') + '</p>'
      : '<div class="hero-badge">' + ICONS.check + ' ' + t('手动签到模式 · 点击立即签到', 'Manual mode · click to check in') + '</div>' +
        '<h1>' + t('今日签到', "Today's Check-in") + ' <span>' + checked + ' / ' + accts.length + '</span></h1>' +
        '<p>' + t('「立即签到全部」就是手动签到：点一下即可完成所有账号的今日签到。想每天自动签，切换为「自动每日签到」（需保持应用在托盘后台运行）。', '"Check in all" is the manual action: one click signs in every account. Switch to auto mode for daily automatic check-in (app stays in tray).') + '</p>') +
    '<div class="hero-actions">' +
      '<button class="btn btn-primary" onclick="doCheckin()">' + ICONS.check + ' ' + t('立即签到全部', 'Check In All Now') + '</button>' +
      (mode === 'auto'
        ? '<button class="btn btn-ghost" onclick="setCheckinMode(\'manual\')">' + t('切换为手动签到', 'Switch to Manual') + '</button>'
        : '<button class="btn btn-ghost" onclick="setCheckinMode(\'auto\')">' + t('自动每日签到', 'Auto Daily Check-in') + '</button>') +
      '<button class="btn btn-ghost" onclick="loadData(\'checkin\')">' + ICONS.refresh + ' ' + t('刷新状态', 'Refresh') + '</button></div></div></div></div>';
  // 自动问候（活跃打卡）模式：自动=每天定时只给未打卡账号发；手动=点账号卡「打个招呼」
  html += '<div class="section"><div class="note-box">' +
    '<div class="note-title">' + t('自动问候（活跃打卡）', 'Auto greeting (activity)') + ' · ' +
      (greetMode === 'auto' ? t('自动模式', 'Auto') : t('手动模式', 'Manual')) + '</div>' +
    '<div class="note-line">' +
      (greetMode === 'auto'
        ? t('已开启：每天 ', 'Enabled: daily at ') + '<b>' + esc((state.shellCfg && state.shellCfg.greetTime) || '08:20') + '</b>' +
          t(' 自动检查各账号活跃状态，只给今日未打卡的账号随机发一句日常问候，全程后台静默、不跳转页面，等回复生成完再结束。', ' — checks activity and sends one random greeting only to accounts not yet checked in today; runs silently in the background and waits for the full reply.')
        : t('手动模式：点下方每个账号的「打个招呼」，会在该账号自己的独立浏览器窗口里发一句；想每天自动补活跃，切换为自动问候（需保持应用在托盘后台运行）。', 'Manual mode: click "Say hi" on an account card to send one message inside that account\'s own browser window; switch to auto for daily activity check-in (app stays in tray).')) +
    '</div></div><div class="hero-actions" style="margin-top:10px">' +
      (greetMode === 'auto'
        ? '<button class="btn btn-ghost" onclick="setGreetMode(\'manual\')">' + t('切换为手动问候', 'Switch to Manual') + '</button>'
        : '<button class="btn btn-ghost" onclick="setGreetMode(\'auto\')">' + t('自动每日问候', 'Auto Daily Greeting') + '</button>') +
      '<button class="btn btn-ghost" onclick="runGreetNow()">' + t('立即问候未打卡账号', 'Greet Unchecked Now') + '</button>' +
    '</div></div>';
  html += statusBoxHtml();
  // 两种机制说明：积分签到（自动）+ 活跃打卡（需官方客户端）
  html += '<div class="section"><div class="note-box">' +
    '<div class="note-title">' + t('两种打卡，别搞混', 'Two different check-ins') + '</div>' +
    '<div class="note-line"><b>' + t('① 加油站积分签到', 'Fuel check-in') + '</b>：' +
      t('点「立即签到全部」即真正调用官方接口领取，每天 +100 积分、可累计连签。', 'Click "Check In All Now" to actually call the official API: +100 pts/day with streak.') + '</div>' +
    '<div class="note-line"><b>' + t('② 成长计划活跃签到', 'Growth activity') + '</b>：' +
      t('官方规则是「完成一次对话才能被记录」——在账号自己的浏览器窗口里完成一次完整对话（等对方回复完）才算当天打卡，对应右侧账号的「活跃签到」栏。', 'Official rule: a completed conversation counts as that day\'s activity — send a message in the account\'s own browser and wait for the full reply (see the "Activity" column).') + '</div>' +
    (state.activity && state.activity.length ? '<div class="note-line" style="opacity:.75">' +
      t('活跃数据来自官方 growth/heatmap 与 growth/streak 接口，实时查询。', 'Activity data comes from the official growth/heatmap and growth/streak APIs, queried live.') + '</div>' : '') +
  '</div></div>';
  // 签到汇总卡
  var totalPts = accts.reduce(function (s, x) { return s + (x.today || 0); }, 0);
  var totalAll = accts.reduce(function (s, x) { return s + (x.total || 0); }, 0);
  var maxStreak = accts.reduce(function (m, x) { return Math.max(m, x.streak || 0); }, 0);
  var totalCheckedDays = accts.reduce(function (s, x) { return s + (x.streak || 0); }, 0);
  // 分类一：领取积分的天数（加油站签到）
  html += '<div class="section"><div class="section-head"><div class="h2"><span class="bar"></span>' +
    t('领取积分的天数', 'Days earning points') + '</div></div><div class="grid g4">' +
    statCard(t('今日已签', 'Checked Today'), checked + ' / ' + accts.length, t('个', 'accts'), 'check green', t('今日已领取积分', 'Points claimed today')) +
    statCard(t('今日获得', 'Earned Today'), totalPts.toLocaleString(), t('分', 'pts'), 'coin gold', t('今日签到积分', 'Today check-in points')) +
    statCard(t('累计签到', 'Total Check-in'), totalAll.toLocaleString(), t('分', 'pts'), 'users blue', t('各账号累计签到积分', 'All accounts total')) +
    statCard(t('最长连签', 'Best Streak'), maxStreak, t('天', 'days'), 'fire purple', t('连续领取积分天数', 'Consecutive claim days')) +
  '</div></div>';
  // 分类二：活跃天数（成长计划活跃打卡）——只统计"今日是否真的打卡"，不做跨账号累加
  var act = state.activity || [];
  var actOk = act.filter(function (a) { return a.ok && (a.todayScore || 0) > 0; }).length;
  html += '<div class="section"><div class="section-head"><div class="h2"><span class="bar"></span>' +
    t('活跃天数', 'Activity days') + '</div></div><div class="grid g1">' +
    statCard(t('今日已打卡', 'Checked Today'), actOk + ' / ' + (act.length || accts.length), t('个', 'accts'), 'check green', t('今天真正打了卡的账号数', 'Accounts active today')) +
  '</div></div>';
  html += '<div class="section"><div class="section-head"><div class="h2"><span class="bar"></span>账号签到状态</div></div>';
  html += accts.length ? '<div class="acct-grid">' + accts.map(function (x) {
    // 与账号管理页一致：不用 active（引擎当前账号）判断健康，只看签到状态
    var ok = x.status !== 'AUTH_REJECTED' && x.status !== 'AUTH_ERROR' && !/AUTH_REJECTED|AUTH_ERROR/i.test(x.report || '');
    var m = acctMeta(x);
    var avHtml = m.avatar ? '<img class="avatar-img" src="' + esc(m.avatar) + '" alt="">' : esc(initials(m.name));
    var act = actInfo(x.uid);
    var actOk = act.ok && act.active;
    var actCards = act.cards || 0;
    return '<div class="acct ' + (ok ? '' : 'inactive') + '">' +
      '<div class="acct-head"><div class="avatar ' + avatarClass(x.name) + '">' + avHtml + '</div>' +
        '<div><div class="acct-name">' + esc(m.name) + '</div><div class="acct-uid">' + esc(x.status || '') + '</div></div>' +
        '<span class="status-tag ' + (x.checked ? 'ok' : 'warn') + '">' + (x.checked ? '今日已签' : '待签到') + '</span></div>' +
      '<div class="acct-metrics">' +
        '<div><div class="metric-label">今日积分</div><div class="metric-val green">+' + (x.today || 0) + '</div></div>' +
        '<div><div class="metric-label">累计</div><div class="metric-val gold">' + (x.total || 0).toLocaleString() + '</div></div>' +
        '<div><div class="metric-label">' + t('积分签到', 'Points days') + '</div><div class="metric-val blue">' + (x.streak || 0) + ' ' + t('天', 'days') + '</div></div>' +
        '<div><div class="metric-label">' + t('活跃签到', 'Activity') + '</div><div class="metric-val ' + (actOk ? 'green' : 'warn') + '">' + (actOk ? t('已打卡', 'Done') : t('未打卡', 'No')) + '</div></div>' +
        '<div><div class="metric-label">' + t('补登卡', 'Make-up') + '</div><div class="metric-val gold">' + (actCards || 0) + ' ' + t('张', '') + '</div></div>' +
      '</div>' +
      '<div class="acct-report">' + esc(x.report || '') + '</div>' +
      '<div style="margin-top:8px;display:flex;gap:8px;flex-wrap:wrap">' +
        '<button class="btn btn-ghost btn-sm" title="' + t('在该账号自己的独立浏览器窗口里完成一次对话（首次可能需要扫码一次）', 'Runs inside that account\'s own browser window (may need a one-time QR scan)') + '" onclick="sendDailyChat(\'' + esc(x.uid || '') + '\')">' + t('打个招呼', 'Say hi') + '</button>' +
        '<button class="btn btn-ghost btn-sm" onclick="openSessionSync(\'' + esc(x.uid || '') + '\')">' + t('同步会话', 'Sync session') + '</button>' +
      '</div></div>';
  }).join('') : emptyBox('暂无账号');
  html += '</div></div>';
  return html;
}

// 参考 Electron persist partition 多账号隔离方案：
// 新账号在扫码【之前】就分配一个持久分区，扫码成功后该分区直接归此账号所有。
// 登录态（Cookie / localStorage）从登录那一刻起就一直留在同一分区，切换标签不会丢。
function freshLoginPartition() {
  state.newLoginKey = randomPartitionKey();
  try { localStorage.setItem('wb.newLoginKey', state.newLoginKey); } catch (e) {}
  return 'persist:wb-acc-' + state.newLoginKey;
}
// 「新账号」分区是否已被某个已登录账号占用（占用后必须换新，否则会覆盖旧账号会话）
function newPartitionOccupied() {
  var acts = state.loginAccounts || [];
  for (var i = 0; i < acts.length; i++) { if (acts[i].key === state.newLoginKey) return true; }
  return false;
}
function currentLoginPartition() {
  if (state.loginTab && state.loginTab.indexOf('acc:') === 0) {
    var key = state.loginTab.slice(4);
    return 'persist:wb-acc-' + key;   // 每个账号独立持久分区 = 手机多开式隔离
  }
  if (!state.newLoginKey) {
    // 复用上次「新账号」的分区：反复点「+」不再新建一堆没用的分区目录
    var saved = '';
    try { saved = localStorage.getItem('wb.newLoginKey') || ''; } catch (e) {}
    state.newLoginKey = saved || freshLoginPartition();
  }
  // 已被某个账号占用 → 另起一个干净分区（只换一次，之后稳定）
  if (newPartitionOccupied()) freshLoginPartition();
  return 'persist:wb-acc-' + state.newLoginKey;
}

function loginTabsHtml() {
  var acts = state.loginAccounts || [];
  var h = '<div class="login-tabs">';
  acts.forEach(function (a) {
    var tab = 'acc:' + a.key;
    var on = state.loginTab === tab;
    var raw = a.name || '';
    var short = a.custom_name ? raw : (raw.replace(/^(自动识别|扫码登录)[-－]?/, '') || a.nickname || a.uid.slice(0, 8));
    var av = a.avatar ? '<img class="lt-avatar" src="' + esc(a.avatar) + '" alt="">' : '<span class="lt-dot"></span>';
    h += '<button class="login-tab' + (on ? ' active' : '') + '" onclick="switchLoginTab(\'' + tab + '\')" title="' + esc(a.uid) + '">' +
      av + esc(short) + '</button>';
  });
  var newOn = !state.loginTab || state.loginTab === 'new';
  h += '<button class="login-tab new' + (newOn ? ' active' : '') + '" onclick="switchLoginTab(\'new\')">+</button>';
  h += '</div>';
  return h;
}

function viewLogin() {
  var isExisting = state.loginTab && state.loginTab.indexOf('acc:') === 0;
  var part = currentLoginPartition();
  state.loginPartition = part; // 供 setupLoginView 创建 webview 时使用，保证同一次渲染分区一致
  var tip = isExisting
    ? '当前是该账号的<b>专属独立浏览器</b>，登录态长期保留，与其他账号完全隔离、可同时在线。页面按官方原样显示。'
    : '这是<b>全新独立会话</b>，官方登录页原样显示——扫码、手机号等登录方式都能用。登录态长期保留，下次切换无需重扫。';
  return '<div class="login-wrap">' + loginTabsHtml() +
    '<div class="login-stage full">' +
      '<div class="login-stage-bar">' +
        '<span class="dots"><i style="background:#fb7185"></i><i style="background:#fbbf24"></i><i style="background:#34d399"></i></span>' +
        '<span class="url">' + (isExisting ? '独立会话 · ' + esc(state.loginTab.slice(4)) : '新会话 · 独立会话') + ' · 内嵌安全登录</span>' +
        '<button class="btn btn-ghost btn-sm" onclick="reloadLogin()">' + ICONS.refresh + ' 重载</button>' +
        '<button class="btn btn-ghost btn-sm" onclick="render(\'overview\')">关闭</button>' +
      '</div>' +
      '<div id="loginWvBox"></div>' +
    '</div>' +
    '<div class="login-side">' +
      '<div class="step-card"><h3>' + ICONS.qr + ' 扫码登录步骤</h3>' +
        '<div class="step"><div class="step-n">1</div><div class="step-b"><b>选账号 / 新会话</b>上方标签切换：老账号用专属浏览器保持在线，新会话点「+」扫码。</div></div>' +
        '<div class="step"><div class="step-n">2</div><div class="step-b"><b>在官方页登录</b>按 WorkBuddy 官方页面原样操作：扫码、手机号等登录方式均可，不做任何改造。</div></div>' +
        '<div class="step"><div class="step-n">3</div><div class="step-b"><b>自动抓取入库</b>登录跳转后凭据立即写入账号库，签到任务自动覆盖。</div></div>' +
        '<div class="login-tip">' + tip + '</div>' +
        '<button class="btn btn-ghost btn-sm" style="margin-top:12px;width:100%" onclick="resetLoginTab()">' + ICONS.refresh + ' 重置当前会话</button>' +
      '</div>' +
      '<div class="step-card"><h3>' + ICONS.shield + ' 多开隔离说明</h3>' +
        '<div class="sub" style="font-size:11.5px;line-height:1.7">每个账号拥有<b>独立的浏览器数据分区</b>（Cookie / 登录态各自保存），就像手机应用双开：账号间互不冲突、可同时在线。数据仅存本机，不上传不中转。</div>' +
        '<button class="btn btn-ghost btn-sm" style="margin-top:13px;width:100%" onclick="grabLogin()">' + ICONS.check + ' 手动抓取当前登录态</button>' +
      '</div>' +
      '<div class="alert info" style="margin:0">' + ICONS.warn + '<span>凭据失效的账号（如显示 AUTH_REJECTED），切到它的标签重新扫码即可恢复。</span></div>' +
    '</div></div>';
}

// 内嵌登录浏览器：WebContentsView 方案（主进程管理，setBounds 完全可控）。
// <webview> 标签在 Electron 33 打包应用存在 guest 视口高度同步 bug（宽度跟随、高度永远卡在默认 150px），
// 表现为官方页内容缩成一小条、下方大片空白，已弃用。
// 渲染侧只负责：量出容器在窗口内容区的位置 → 发给主进程挂载视图；窗口缩放时同步新位置。
// 二维码放大 CSS 与缩放在主进程 attach 时注入（LOGIN_QR_CSS_MAIN）。
var LOGIN_URL = 'https://www.workbuddy.cn/login/?platform=usercenter&state=0&redirect_uri=https%3A%2F%2Fwww.workbuddy.cn%2Fprofile%2Fgrowth-center';

function loginStageSize() {
  var box = $('#loginWvBox');
  if (!box) return null;
  var r = box.getBoundingClientRect();
  if (r.width < 60 || r.height < 60) return null;
  return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
}

// 顶层同步函数：把 #loginWvBox 的当前视口位置同步给主进程的内嵌浏览器视图。
// 滚出视口 → 1x1 隐藏；回到视口 → 恢复完整矩形。定期调用保证最终一致，
// 修复"恢复消息落在标签切换销毁/创建间隙被丢弃 → 视图永久卡 1x1 白屏"的问题。
function syncLoginViewRect() {
  if (state.view !== 'login') return;
  var cur = loginStageSize();
  if (!cur || !window.wbShell || !window.wbShell.resizeLoginView) return;
  var hidden = cur.h < 40 || cur.y + cur.h < 0 || cur.y > window.innerHeight;
  if (hidden) {
    // 记录诊断数据（探针可读），并要求连续 2 次判定隐藏才真正缩小：
    // 单次瞬时测量（滚动惯性/布局中态）不应造成永久 1x1 白屏
    (window.__wbHideLog = window.__wbHideLog || []).push({
      y: cur.y, h: cur.h, ih: window.innerHeight,
      sc: (document.getElementById('view') || {}).scrollTop || 0,
      t: new Date().toTimeString().slice(0, 8)
    });
    if (window.__wbHideLog.length > 8) window.__wbHideLog.shift();
    if (++syncLoginViewRect._hid < 2) return;
  } else {
    syncLoginViewRect._hid = 0;
  }
  // 关键修复：统一键名！loginStageSize 返回短键 {x,y,w,h}，而主进程 resize-login-view
  // 读长键 rect.width/height。此前可见分支直接发 cur，主进程拿到 width=undefined 被钳成 1x1，
  // 且去重比较把 w/width 混用导致后续恢复消息永远被误判"相同"不发——这正是
  // "进登录页 2 秒后白屏、切到别的标签再切回来才恢复"的根因。
  var target = hidden
    ? { x: 0, y: 0, width: 1, height: 1 }
    : { x: cur.x, y: cur.y, width: cur.w, height: cur.h };
  // 与上次相同就不再发：400ms 定时器下避免无效 IPC 轰炸
  var last = syncLoginViewRect._last;
  if (last && last.x === target.x && last.y === target.y && last.w === target.width && last.h === target.height) return;
  syncLoginViewRect._last = { x: target.x, y: target.y, w: target.width, h: target.height };
  window.wbShell.resizeLoginView(target);
}

function setupLoginView() {
  var box = $('#loginWvBox');
  if (!box) return;
  var rect = loginStageSize();
  if (!rect) {
    if (!setupLoginView._tries) setupLoginView._tries = 0;
    if (setupLoginView._tries++ < 20) requestAnimationFrame(setupLoginView);
    return;
  }
  setupLoginView._tries = 0;
  // 官方登录页原样显示：1:1 缩放，不放大二维码，保证手机号等多种登录方式都能看到、点到。
  var zoom = 1;
  state.loginZoom = zoom;
  if (window.wbShell && window.wbShell.attachLoginView) {
    window.wbShell.attachLoginView({
      x: rect.x, y: rect.y, width: rect.w, height: rect.h,
      partition: state.loginPartition || 'persist:wb-acc-default',
      zoom: zoom,
      qrZoom: 1
    });
  }
  // 窗口缩放 + 页面滚动时同步位置（全局只挂一次）
  if (!window.__wbLoginResizeHook) {
    window.__wbLoginResizeHook = true;
    window.addEventListener('resize', syncLoginViewRect);
    var viewEl = document.getElementById('view');
    if (viewEl) viewEl.addEventListener('scroll', syncLoginViewRect, { passive: true });
    window.addEventListener('scroll', syncLoginViewRect, true); // 捕获阶段兜底
    // 保底定时器：任何时机丢失的同步（如恢复消息落在挂载间隙被丢弃）都会在 400ms 内自动补上
    setInterval(syncLoginViewRect, 400);
  }
  syncLoginViewRect();
}

function reloadLogin() {
  if (window.wbShell && window.wbShell.reloadLoginView) {
    window.wbShell.reloadLoginView();
    // 重载后立即恢复视图矩形：重载前视图可能已卡在 1x1（白屏），只 loadURL 不恢复尺寸=继续白屏
    syncLoginViewRect();
    setTimeout(syncLoginViewRect, 800);
    toast('正在重载登录页');
  }
  else toast('当前环境不支持内嵌浏览器，请使用桌面版', true);
}

function grabLogin() {
  if (window.wbShell && window.wbShell.grabLoginView) {
    window.wbShell.grabLoginView();
    toast('正在抓取登录凭据…');
  } else if (window.wbShell && window.wbShell.grabWebView && state.loginWcId) {
    window.wbShell.grabWebView(state.loginWcId);
    toast('正在抓取登录凭据…');
  } else {
    toast('登录浏览器未就绪，请重新进入扫码登录页', true);
  }
}

// 主进程返回挂载结果：记录 webContents id 备用
if (window.wbShell && window.wbShell.onAttachDone) {
  window.wbShell.onAttachDone(function (d) {
    if (d && d.wcId) state.loginWcId = d.wcId;
  });
}

// 加载完整 uid 账号列表，用于生成每个账号的隔离分区标签
function loadLoginAccounts(cb, force) {
  if (!force && state.loginAccounts) { if (cb) cb(); return; }
  var ctl = new AbortController();
  var timer = setTimeout(function () { ctl.abort(); }, 8000);
  fetch('/__wb_accounts_raw__', { signal: ctl.signal }).then(function (r) { return r.json(); })
    .then(function (d) {
      clearTimeout(timer);
      state.loginAccounts = (d && d.accounts) || [];
      if (cb) cb();
    }).catch(function () { clearTimeout(timer); state.loginAccounts = state.loginAccounts || []; if (cb) cb(); });
}

// 进入登录页：先确保有账号列表，再渲染（避免标签栏为空）
function enterLogin() {
  state.view = 'login';
  function done() {
    if (!state.loginTab) {
      // 默认先展示已有账号的「专属独立浏览器」，而不是一个空白的待扫码分区。
      // 以前默认就是 'new' → 一进来就是一片空白 + 扫码二维码，
      // 看着像「又要重新扫码」，其实那些账号早已登录、就在各自的独立浏览器里。
      var acts = state.loginAccounts || [];
      state.loginTab = acts.length ? ('acc:' + acts[0].key) : 'new';
      if (state.loginTab === 'new' && !state.newLoginKey) freshLoginPartition();
    }
    render('login');
  }
  if (state.loginAccounts) done();
  else loadLoginAccounts(done);
}

function switchLoginTab(tab) {
  var wasNew = !state.loginTab || state.loginTab === 'new';
  state.loginTab = tab;
  if (tab === 'new' && !wasNew) {
    // 不再无条件新建分区：反复点「+」不该留下一堆无用分区目录。
    // 只有该分区已被别的账号占用时，currentLoginPartition() 才会另起一个干净的。
    if (!state.newLoginKey) freshLoginPartition();
  }
  render('login');   // 用对应分区重建 webview → 切换账号浏览器
}

function resetLoginTab() {
  if (state.loginTab && state.loginTab.indexOf('acc:') === 0) {
    // 账号浏览器：直接重载其持久分区页面（保留登录态）
    reloadLogin();
    toast('已重新加载该账号的独立浏览器');
  } else {
    state.loginTab = 'new';
    freshLoginPartition();
    render('login');   // 新账号：换一个全新的持久分区
    toast('已重置为全新登录会话');
  }
}

function clearLoginCache() { resetLoginTab(); }

// 自定义账号名称：界面内弹窗输入（不用 window.prompt，Electron 会拦截），直连本地接口保存
// 引擎 /api/accounts 返回的 uid 是截断的（"62b0662c…"），改名前必须解析回完整 uid
async function renameAccount(uid) {
  var fullUid = uid;
  try {
    var list = await (await fetch('/__wb_accounts_raw__')).json();
    var base = String(uid || '').replace(/…$/, '');
    var hit = (list.accounts || []).filter(function (a) { return String(a.uid || '').indexOf(base) === 0; })[0];
    if (hit) fullUid = hit.uid;
  } catch (_) {}
  var cur = ((state.accounts && state.accounts.accounts) || []).filter(function (a) { return a.uid === fullUid || String(a.uid).replace(/…$/, '') === String(fullUid).replace(/…$/, ''); })[0]
    || ((state.loginAccounts || []).filter(function (a) { return a.uid === fullUid; })[0]);
  var initial = (cur && cur.name) || '';
  if (/^(自动识别|扫码登录)/.test(initial)) initial = '';
  var mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = '<div class="modal-box"><h3>自定义账号名称</h3>' +
    '<div class="sub">起个好记的名字，方便区分多个账号。最多 24 字，留空则取消。</div>' +
    '<input id="renameInput" maxlength="24" placeholder="例如：工作号 / 小号 / 积分号" value="' + esc(initial) + '">' +
    '<div class="modal-actions"><button class="btn btn-ghost btn-sm" id="renameCancel">取消</button>' +
    '<button class="btn btn-primary btn-sm" id="renameOk">保存</button></div></div>';
  document.body.appendChild(mask);
  var input = mask.querySelector('#renameInput');
  function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }
  mask.querySelector('#renameCancel').onclick = close;
  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
  input.focus(); input.select();
  function submit() {
    var name = String(input.value || '').trim().slice(0, 24);
    if (!name) { close(); return; }
    close();
    // 直连壳本地路由 /api/account/rename，不经过 /shell-api 引擎代理（引擎无此路由）
    fetch('/api/account/rename', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: fullUid, name: name })
    }).then(function (r) { return r.json(); }).then(function (r) {
      if (!r || !r.ok) throw new Error((r && r.msg) || '保存失败');
      toast('名称已保存：' + name);
      state.loginAccounts = null;
      loadLoginAccounts(function () {
        loadData(state.view);
        if (state.view === 'login') render('login');
      }, true);
    }).catch(function (e) { toast('改名失败：' + e.message, true); });
  }
  mask.querySelector('#renameOk').onclick = submit;
  input.onkeydown = function (e) {
    if (e.key === 'Enter') { e.preventDefault(); submit(); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  };
}

// 删除账号：确认后清空该账号的凭据文件、浏览器分区数据、注册表条目
async function deleteAccount(uid) {
  var fullUid = uid;
  try {
    var list = await (await fetch('/__wb_accounts_raw__')).json();
    var base = String(uid || '').replace(/…$/, '');
    var hit = (list.accounts || []).filter(function (a) { return String(a.uid || '').indexOf(base) === 0; })[0];
    if (hit) fullUid = hit.uid;
  } catch (_) {}
  var cur = ((state.accounts && state.accounts.accounts) || []).filter(function (a) { return a.uid === fullUid || String(a.uid).replace(/…$/, '') === String(fullUid).replace(/…$/, ''); })[0]
    || ((state.loginAccounts || []).filter(function (a) { return a.uid === fullUid; })[0]);
  var label = (cur && cur.name) || fullUid.slice(0, 8);
  var mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.innerHTML = '<div class="modal-box"><h3>删除账号</h3>' +
    '<div class="sub">将清空「' + esc(label) + '」的凭据、浏览器登录数据和本地记录，此操作不可恢复。确认删除？</div>' +
    '<div class="modal-actions"><button class="btn btn-ghost btn-sm" id="delCancel">取消</button>' +
    '<button class="btn btn-primary btn-sm" id="delOk" style="background:linear-gradient(135deg,#ef4444,#dc2626)">删除</button></div></div>';
  document.body.appendChild(mask);
  function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }
  mask.querySelector('#delCancel').onclick = close;
  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
  mask.querySelector('#delOk').onclick = function () {
    close();
    fetch('/api/account/delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: fullUid })
    }).then(function (r) { return r.json(); }).then(function (r) {
      if (!r || !r.ok) throw new Error((r && r.msg) || '删除失败');
      toast('账号已删除：' + label);
      state.loginAccounts = null;
      state.avatarSwept = false;
      loadLoginAccounts(function () {
        loadData(state.view);
        if (state.view === 'login') render('login');
      }, true);
    }).catch(function (e) { toast('删除失败：' + e.message, true); });
  };
}

/* ---------- 数据加载 ---------- */
function connState(ok) {
  var pill = document.getElementById('connPill');
  var dot = document.getElementById('sideDot');
  var sd = document.getElementById('sideStatus');
  var ct = document.getElementById('connText');
  if (pill && pill.classList) pill.classList.toggle('off', !ok);
  if (dot) dot.className = 'dot ' + (ok ? 'ok' : 'bad');
  if (sd) sd.textContent = ok ? '引擎已连接' : '引擎未连接';
  if (ct) ct.textContent = ok ? '已连接' : '未连接';
}

function loadData(view) {
  state.refreshing = true;
  // 进入积分明细页时自动向引擎发起一次实时余额刷新（20 秒节流防轰炸），4.5 秒后回填
  if (view === 'credits' && Date.now() - (state._balReqAt || 0) > 20000) {
    state._balReqAt = Date.now();
    trigger('__wb_balances__');
    setTimeout(function () { if (state.view === 'credits') loadData('credits'); }, 4500);
  }
  var jobs = [];
  // stats 走壳增强接口：修正引擎侧因账号改名/统计键漂移导致的"已签却显示未签"
  // 失败自动重试 2 次（间隔 1.5s）：任何一次网络/引擎抖动都不该让签到天数清零
  (function fetchStats(retries) {
    fetch('/__wb_stats__').then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (d) { state.stats = d; })
      .catch(function () {
        if (retries > 0) setTimeout(function () { fetchStats(retries - 1); }, 1500);
      });
  })(2);
  jobs.push(api('/api/accounts').then(function (d) { state.accounts = d; }).catch(function () {}));
  jobs.push(api('/api/balances').then(function (d) { state.balances = d; }).catch(function () {}));
  // 加载完整账号列表（含头像/昵称/meta），供 accountCard 查找头像
  jobs.push(fetch('/__wb_accounts_raw__').then(function (r) { return r.json(); }).then(function (d) {
    state.loginAccounts = (d && d.accounts) || [];
  }).catch(function () {}));
  // 积分详情（余额/消耗/临期）与壳配置（签到模式）
  jobs.push(fetch('/__wb_points__').then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.ok) state.points = d;
  }).catch(function () {}));
  // 官方消耗明细（30 天逐条，按账号聚合；60 秒节流）：overview/credits 都拉
  if ((view === 'overview' || view === 'credits') && Date.now() - (state._usageAt || 0) > 60000) {
    state._usageAt = Date.now();
    (function (vw) {
      fetch('/__wb_usage__', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ days: 30 }) })
        .then(function (r) { return r.json(); })
        .then(function (d) { if (d && d.ok) { state.usage = d; if (state.view === vw) render(vw); } })
        .catch(function () {});
    })(view);
  }
  jobs.push(fetch('/__wb_shell_config__').then(function (r) { return r.json(); }).then(function (d) {
    if (d && d.ok) state.shellCfg = d.config;
  }).catch(function () {}));
  // 版本检查：启动/每 30 分钟查一次，有新版存 state.updateInfo
  if (view === 'overview' && Date.now() - (state._updateAt || 0) > 1800000) {
    state._updateAt = Date.now();
    fetch('/__wb_check_update__').then(function (r) { return r.json(); }).then(function (d) {
      if (d && d.latest) { state.updateInfo = d.latest; if (state.view === 'overview') render('overview'); }
    }).catch(function () {});
  }
  Promise.all(jobs).then(function () {
    state.refreshing = false;
    wbSplashHide(); // 数据就绪：闪屏淡出（保证至少展示 1.8s 动画）
    var ok = !!(state.stats && state.stats.bound !== undefined);
    connState(ok);
    var sa = $('#sideAccounts');
    if (sa) sa.textContent = '账号 ' + (state.stats ? state.stats.bound : (state.accounts ? state.accounts.count : 0)) + ' 个';
    // 回填时始终渲染当前视图，避免旧的异步请求把用户已切换的页面覆盖回去
    // login 视图含 webview，重渲染会导致登录页重载，跳过
    if (state.view !== 'login') render(state.view);
    // 头像自动补扫：进入总览/账号管理页时，对还没有头像的账号后台抓取一次（每会话一次）
    if ((state.view === 'overview' || state.view === 'accounts') && !state.avatarSwept) {
      state.avatarSwept = true;
      if (window.fetch) {
        fetch('/__wb_avatar_sweep__', { method: 'POST' }).catch(function () {});
      }
    }
  });
}

function doCheckin() {
  if (state.busy) { toast('签到任务正在执行中，请稍候'); return; }
  state.busy = true;
  setCheckinStatus('正在启动真实签到任务…', 'run');
  api('/api/auto', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
    .then(function (d) {
      if (!d || !d.ok) throw new Error((d && d.report) || '启动失败');
      setCheckinStatus(t('签到任务已启动，正在等待真实结果…', 'Check-in started, waiting for real results…'), 'run');
      pollCheckinJob(d.job);
    })
    .catch(function (e) {
      state.busy = false;
      setCheckinStatus('签到启动失败：' + e.message, 'err');
      toast('签到启动失败：' + e.message, true);
    });
}

function pollCheckinJob(job) {
  var tries = 0, emptyPolls = 0;
  function tick() {
    api('/api/auto_status?id=' + encodeURIComponent(job)).then(function (j) {
      if (!j) { state.busy = false; return; }
      if (j.status === 'running') {
        setCheckinStatus('签到执行中… 已完成 ' + (j.results ? j.results.length : 0) + ' 个账号', 'run');
        if (tries++ < 60) setTimeout(tick, 1500);
        else { state.busy = false; setCheckinStatus('签到超时，请查看网页版日志', 'err'); }
        return;
      }
      // done 但 results 尚未写入是引擎侧短暂竞态，独立计数最多再轮询 5 次
      if (j.status === 'done' && (!j.results || !j.results.length) && emptyPolls < 5) {
        emptyPolls++; setTimeout(tick, 1500); return;
      }
      state.busy = false;
      // 引擎只处理读得到明文凭据的账号；再用页内直签补齐其余账号（真正调到官方接口才算成功）
      api('/__wb_inpage_checkin__', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        .then(function (ip) { return { job: j, inpage: ip }; })
        .catch(function () { return { job: j, inpage: null }; })
        .then(function (merged) {
          renderCheckinResults(merged.job, merged.inpage);
          connState(true);
          loadData(state.view);
        });
    }).catch(function (e) {
      if (tries++ < 60) setTimeout(tick, 2000);
      else { state.busy = false; setCheckinStatus('轮询失败：' + e.message, 'err'); }
    });
  }
  setTimeout(tick, 1200);
}

function setCheckinStatus(msg, kind) {
  state.checkinResult = { kind: kind || 'run', msg: msg };
  var el = $('#checkinStatus');
  if (!el) return;
  el.style.display = 'block';
  el.className = 'checkin-status ' + (kind || '');
  el.textContent = msg;
}

function checkinResultHtml(j, inpage) {
  var results = (j && j.results) || [];
  var ipRows = (inpage && inpage.results) || [];
  var gained = results.reduce(function (s, r) { return s + (Number(r.credits_gained) || 0); }, 0);
  var issues = results.filter(function (r) { return r.needs_attention; }).length;
  var total = results.length + ipRows.length;
  var okTotal = results.filter(function (r) { return !r.needs_attention; }).length + ipRows.filter(function (r) { return r.ok; }).length;
  var html = '<div class="ci-sum">确认成功 <b>' + okTotal + '</b>/' + total + ' 个账号 · 新领 <b>' + gained + '</b> 分' + (issues ? ' · ' + issues + ' 项需关注' : '') + '</div>';
  html += '<div class="ci-list">';
  results.forEach(function (r) {
    var bad = r.needs_attention || /REJECTED|FAIL|ERROR/i.test(r.result || '');
    html += '<div class="ci-row ' + (bad ? 'bad' : 'ok') + '">' +
      '<span class="ci-name">' + esc(r.account || r.uid_hint || '账号') + '</span>' +
      '<span class="ci-res">' + esc(r.result || '—') + '</span>' +
      '<span class="ci-gain">+' + (Number(r.credits_gained) || 0) + '</span></div>' +
      '<div class="ci-report">' + esc(r.report || '') + '</div>';
  });
  ipRows.forEach(function (r) {
    html += '<div class="ci-row ' + (r.ok ? 'ok' : 'bad') + '">' +
      '<span class="ci-name">' + esc(r.name || r.uid || '账号') + '</span>' +
      '<span class="ci-res">' + esc(r.ok ? (r.claimed ? '签到成功' : '今日已签') : '未成功') + '</span>' +
      '<span class="ci-gain">' + (r.ok ? '+' + (r.credit || 100) : '—') + '</span></div>' +
      '<div class="ci-report">' + esc(r.msg || '') + '</div>';
  });
  return html + '</div>';
}

function statusBoxHtml() {
  var r = state.checkinResult;
  if (!r) return '<div class="checkin-status" id="checkinStatus" style="display:none"></div>';
  if (r.kind === 'run') return '<div class="checkin-status run" id="checkinStatus">' + esc(r.msg || '签到执行中…') + '</div>';
  if (r.kind === 'err') return '<div class="checkin-status err" id="checkinStatus">' + esc(r.msg || '签到失败') + '</div>';
  return '<div class="checkin-status done" id="checkinStatus">' + checkinResultHtml(r.job, r.inpage) + '</div>';
}

// 拉活跃状态后刷新当前视图（签到中心需要）
function refreshActivity() {
  loadActivity(function () {
    if (state.view === 'checkin') render('checkin');
  });
}

function renderCheckinResults(j, inpage) {
  state.checkinResult = { kind: 'done', job: j, inpage: inpage };
  var box = $('#checkinStatus');
  if (box) { box.style.display = 'block'; box.className = 'checkin-status done'; box.innerHTML = checkinResultHtml(j, inpage); }
  var rows = (j && j.results) || [];
  var gained = rows.reduce(function (s, r) { return s + (Number(r.credits_gained) || 0); }, 0);
  var issues = rows.filter(function (r) { return r.needs_attention; });
  var okCount = rows.filter(function (r) { return !r.needs_attention; }).length;
  // 页内直签结果并入统计：只有官方接口真正确认，才算这个账号签到成功
  var ipRows = (inpage && inpage.results) || [];
  var ipOk = ipRows.filter(function (r) { return r.ok; }).length;
  var ipFail = ipRows.filter(function (r) { return !r.ok; });
  var total = rows.length + ipRows.length;
  var done = okCount + ipOk;
  var bad = false, msg;
  if (!total) { msg = t('签到未执行：引擎没有返回任何账号结果', 'Check-in did not run: engine returned no account results'); bad = true; }
  else if (ipFail.length) { msg = t('签到未全部成功：' + done + '/' + total + ' 个账号成功，失败：' + ipFail.map(function (r) { return r.name; }).join('、'), 'Not all succeeded: ' + done + '/' + total + ' (' + ipFail.map(function (r) { return r.name; }).join(', ') + ' failed)'); bad = true; }
  else { msg = t('签到完成：' + done + '/' + total + ' 个账号确认成功', 'Done: ' + done + '/' + total + ' accounts confirmed'); }
  toast(msg, bad);
}

function doRefreshBal() {
  trigger('__wb_balances__');
  toast('正在刷新各账号余额…');
  setTimeout(function () { loadData(state.view); }, 4500);
}

// 积分明细页刷新：先让引擎实时重查各账号余额，再回填积分数据
function doRefreshPoints() {
  trigger('__wb_balances__');
  state._balReqAt = Date.now();
  toast(t('正在拉取各账号实时余额，请稍候…', 'Fetching live balances, please wait…'));
  setTimeout(function () { loadData(state.view); }, 5000);
}

/* ---------- 启动 ---------- */
// 更新提示：打开更新链接 / 关闭提示
function openUpdateUrl() {
  var ui = state.updateInfo;
  if (ui && ui.url) fetch('/__wb_open_update__?url=' + encodeURIComponent(ui.url)).catch(function () {});
}
function dismissUpdate() {
  state.updateInfo = null;
  if (state.view === 'overview') render('overview');
}
// 启动闪屏：先只展示加载界面，数据就绪（至少 1.2s）后淡出，工具界面随后出现
function wbSplashHide(force) {
  var el = document.getElementById('wbSplash');
  if (!el || el.classList.contains('hide')) return;
  var waited = Date.now() - (state._bootAt || Date.now());
  var fire = function () {
    el.classList.add('hide');
    setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 500);
  };
  if (force || waited >= 1200) fire();
  else setTimeout(fire, 1200 - waited);
}
state._bootAt = Date.now();
setTimeout(function () { wbSplashHide(true); }, 6000); // 兜底：任何情况下闪屏最多 6s
window.render = render;
window.state = state;
window.loadData = loadData;
window.enterLogin = enterLogin;
window.switchLoginTab = switchLoginTab;
window.currentLoginPartition = currentLoginPartition;
window.openUpdateUrl = openUpdateUrl;
window.dismissUpdate = dismissUpdate;
$$('.nav-item').forEach(function (n) {
  n.onclick = function () {
    if (n.dataset.view === 'login') enterLogin();
    else { render(n.dataset.view); loadData(n.dataset.view); }
  };
});
render('overview');
loadData('overview');
// 开屏即拉实时余额：启动时立刻触发引擎实时重查（不等用户点刷新），4.5 秒后回填
trigger('__wb_balances__');
setTimeout(function () { if (state.view === 'overview') loadData('overview'); }, 4500);
setInterval(function () { if (state.view !== 'login') loadData(state.view); }, 60000);

if (window.wbShell && window.wbShell.onGrabDone) {
  window.wbShell.onGrabDone(function (r) {
    if (!r || !r.ok) { toast('抓取失败：' + ((r && r.msg) || '未找到登录凭据'), true); return; }
    toast('账号已成功写入');
    loadData('overview');
    // 关键：扫码成功后必须重新拉账号列表，否则顶部标签还是旧缓存（看不到新账号）
    var before = (state.loginAccounts || []).map(function (a) { return a.uid; });
    loadLoginAccounts(function () {
      var list = state.loginAccounts || [];
      var added = list.filter(function (a) { return before.indexOf(a.uid) < 0; });
      if (state.view === 'login') {
        if (added.length) {
          var fresh = added[added.length - 1];
          state.loginTab = 'acc:' + fresh.key;   // 自动切到刚扫出来的账号专属浏览器
          // 该「新账号」分区已被刚扫出的账号占用，下次点「+」应当是全新的干净分区
          try { localStorage.removeItem('wb.newLoginKey'); } catch (e) {}
          state.newLoginKey = null;
          render('login');
          toast('已识别新账号：' + (fresh.name || fresh.uid.slice(0, 8)));
          state.avatarSwept = false;   // 新账号没有头像，回到总览页时自动补扫
        }
        // 无新增账号时不重渲染：否则会重新挂载登录视图，造成闪屏。头像/名称变化由 meta-updated 处理。
      }
    }, true);
  });
}
// 头像/昵称自动识别完成：只刷新标签与数据，不重挂载登录视图（避免闪屏）
if (window.wbShell && window.wbShell.onMetaUpdated) {
  window.wbShell.onMetaUpdated(function (r) {
    state.loginAccounts = null;
    loadLoginAccounts(function () {
      if (state.view === 'login') {
        var tabs = document.querySelector('.login-tabs');
        if (tabs) tabs.outerHTML = loginTabsHtml();
      } else {
        loadData(state.view);
      }
    }, true);
  });
}
if (window.wbShell && window.wbShell.onLoginCleared) {
  window.wbShell.onLoginCleared(function (r) {
    if (r && r.ok) {
    toast('已清除，正在重新加载扫码页…');
    if (window.wbShell && window.wbShell.reloadLoginView) setTimeout(function () { window.wbShell.reloadLoginView(); }, 300);
    } else {
      toast('清除失败：' + ((r && r.msg) || '未知错误'), true);
    }
  });
}

// 关闭确认弹窗（应用内样式，替代系统原生对话框）：点 X 时由壳层调起
window.__wbShowClosePrompt = function () {
  if (document.getElementById('wbCloseMask')) return 'shown';
  var mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.id = 'wbCloseMask';
  mask.innerHTML = '<div class="modal-box"><h3>' + t('关闭工作台', 'Close Workbench') + '</h3>' +
    '<div class="sub">' + t('已开启自动每日签到，选择「后台运行」会最小化到任务栏托盘（屏幕右下角），' +
      '签到与派猫猫旅行照常执行；选择「彻底退出」会关闭引擎并退出应用。', 'Auto check-in keeps running in the tray, or quit completely.') + '</div>' +
    '<label class="wb-close-remember" style="display:flex;align-items:center;gap:8px;margin:14px 0 4px;cursor:pointer;user-select:none">' +
    '<input type="checkbox" id="wbCloseRemember" style="width:16px;height:16px;accent-color:var(--accent,#4f8cff)">' +
    '<span style="font-size:13px">' + t('记住我的选择，下次不再询问', 'Remember my choice') + '</span></label>' +
    '<div class="modal-actions">' +
    '<button class="btn btn-ghost btn-sm" id="wbCloseCancel">' + t('取消', 'Cancel') + '</button>' +
    '<button class="btn btn-ghost btn-sm" id="wbCloseQuit">' + t('彻底退出', 'Quit') + '</button>' +
    '<button class="btn btn-primary btn-sm" id="wbCloseTray">' + t('后台运行', 'To Tray') + '</button>' +
    '</div></div>';
  document.body.appendChild(mask);
  function close() { if (mask.parentNode) mask.parentNode.removeChild(mask); }
  function choose(choice) {
    var remember = !!(mask.querySelector('#wbCloseRemember') && mask.querySelector('#wbCloseRemember').checked);
    close();
    fetch('/__wb_close_choice__', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ choice: choice, remember: remember })
    }).catch(function () {});
    if (remember) toast(choice === 'tray' ? '已记住：以后点 × 直接后台运行' : '已记住：以后点 × 直接退出');
  }
  mask.querySelector('#wbCloseCancel').onclick = close;
  mask.querySelector('#wbCloseTray').onclick = function () { choose('tray'); };
  mask.querySelector('#wbCloseQuit').onclick = function () { choose('quit'); };
  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
  return 'shown';
};
