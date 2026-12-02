'use strict';
// 把 ui_source.html / ui_source.js 注入 main.js 的 UI_HTML / UI_JS 常量
const fs = require('fs');
const path = require('path');
const dir = __dirname;
let mainSrc = fs.readFileSync(path.join(dir, 'main.js'), 'utf-8');
const html = fs.readFileSync(path.join(dir, 'ui_source.html'), 'utf-8');
const js = fs.readFileSync(path.join(dir, 'ui_source.js'), 'utf-8');

// HTML 作为模板字符串注入，内部不能含反引号 / ${ ；做检查
if (html.includes('`') || html.includes('${')) throw new Error('HTML contains backtick or ${ — cannot inject as template literal');
const jsLiteral = JSON.stringify(js);

const reHtml = /const UI_HTML = `[\s\S]*?`;/;
const reJs = /const UI_JS = "(?:[^"\\]|\\.)*";/;
if (!reHtml.test(mainSrc)) throw new Error('UI_HTML block not found');
if (!reJs.test(mainSrc)) throw new Error('UI_JS block not found');

mainSrc = mainSrc.replace(reHtml, () => 'const UI_HTML = `' + html + '`;');
mainSrc = mainSrc.replace(reJs, () => 'const UI_JS = ' + jsLiteral + ';');
fs.writeFileSync(path.join(dir, 'main.js'), mainSrc, 'utf-8');
console.log('UI injected: HTML ' + html.length + ' chars, JS ' + js.length + ' chars');
