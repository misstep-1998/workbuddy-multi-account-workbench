'use strict';
// 开发验证服务：从 main.js 提取 UI_HTML / UI_JS 原样启动 HTTP 服务（供浏览器实测 UI）
const fs = require('fs');
const http = require('http');
const path = require('path');

const mainSrc = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf-8');
function extract(name, isTemplate) {
  let re;
  if (isTemplate) {
    re = new RegExp('const ' + name + ' = `([\\s\\S]*?)`;');
  } else {
    re = new RegExp('const ' + name + ' = ("(?:[^"\\\\]|\\\\.)*");');
  }
  const m = mainSrc.match(re);
  if (!m) throw new Error(name + ' not found');
  return isTemplate ? m[1] : JSON.parse(m[1]);
}
const UI_HTML = extract('UI_HTML', true);
const UI_JS = extract('UI_JS', false);
const ENGINE_BASE = 'http://127.0.0.1:8765';
const PORT = 8767;

const server = http.createServer((req, res) => {
  const _url0 = req.url.split('?')[0];
  res.on('finish', () => console.log('REQ ' + req.method + ' ' + _url0.slice(0, 40) + ' -> ' + res.statusCode));
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Content-Security-Policy', "default-src 'self' 'unsafe-inline' http://127.0.0.1:*; script-src 'self' 'unsafe-inline'");
  const url = req.url.split('?')[0];
  if (url === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(UI_HTML); return; }
  if (url === '/ui.js') { res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' }); res.end(UI_JS); return; }
  if (url === '/__wb_accounts_raw__') {
    let list = [];
    try {
      const reg = JSON.parse(fs.readFileSync(require('path').join(__dirname, 'dist/win-unpacked/engine/data/accounts/accounts.json'), 'utf-8'));
      list = (reg.accounts || []).map(function (a) {
        return { name: a.name, uid: a.uid, key: String(a.uid || a.name).replace(/[^a-zA-Z0-9]/g, '').slice(0, 24) };
      });
    } catch (_) {}
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, accounts: list }));
    return;
  }
  if (url.startsWith('/shell-api')) {
    const h = { Accept: 'application/json' };
    if (req.headers['content-type']) h['Content-Type'] = req.headers['content-type'];
    const proxy = http.request(ENGINE_BASE + req.url.slice('/shell-api'.length), { method: req.method, headers: h }, (r) => {
      res.writeHead(r.statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
      r.pipe(res);
    });
    proxy.on('error', () => { res.writeHead(502); res.end('{}'); });
    req.pipe(proxy);
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(PORT, '127.0.0.1', () => console.log('dev server on ' + PORT));
