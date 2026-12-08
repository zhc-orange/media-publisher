'use strict';
/**
 * 通过 CDP 给页面中的 input[type=file] 设置本地文件。
 * 用法：node scripts/cdp-upload.js <页面URL片段> <file input的选择器或序号> <文件路径>
 * 例：  node scripts/cdp-upload.js releases/new "input[type=file]" "C:\path\to\setup.exe"
 */
const http = require('http');
const fs = require('node:fs');
const WebSocket = require('ws');

function httpGet(url) {
  return new Promise((res, rej) => {
    http.get(url, (r) => {
      let d = '';
      r.setEncoding('utf8');
      r.on('data', (c) => (d += c));
      r.on('end', () => res(d));
    }).on('error', rej);
  });
}

async function main() {
  const [, , urlPart, selector, filePath] = process.argv;
  if (!filePath || !fs.existsSync(filePath)) {
    console.log(JSON.stringify({ error: 'file not found', filePath }));
    process.exit(1);
  }

  const list = JSON.parse(await httpGet('http://127.0.0.1:9222/json/list'));
  const page = list.find((t) => t.type === 'page' && t.url.includes(urlPart || ''));
  if (!page) {
    console.log(JSON.stringify({ error: 'no matching page' }));
    process.exit(1);
  }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.on('open', res);
    ws.on('error', rej);
  });

  let id = 0;
  const pending = new Map();
  ws.on('message', (raw) => {
    const msg = JSON.parse(raw);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });

  function send(method, params) {
    return new Promise((resolve, reject) => {
      const myId = ++id;
      pending.set(myId, (msg) => {
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      });
      ws.send(JSON.stringify({ id: myId, method, params: params || {} }));
    });
  }

  try {
    await send('DOM.enable');
    const { root } = await send('DOM.getDocument', { depth: 0, pierce: true });
    const found = await send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: selector || 'input[type=file]',
    });
    if (!found || !found.nodeId) {
      console.log(JSON.stringify({ error: 'file input not found', selector }));
      return;
    }
    await send('DOM.setFileInputFiles', { nodeId: found.nodeId, files: [filePath] });

    // 回读确认
    const check = await send('Runtime.evaluate', {
      expression:
        '(function(){var i=document.querySelector(' +
        JSON.stringify(selector || 'input[type=file]') +
        ');return i&&i.files?i.files.length:-1;})()',
      returnByValue: true,
    });
    console.log(
      JSON.stringify({
        ok: true,
        nodeId: found.nodeId,
        files: check.result && check.result.value,
        sizeMB: Math.round((fs.statSync(filePath).size / 1048576) * 100) / 100,
      })
    );
  } catch (e) {
    console.log(JSON.stringify({ error: e.message }));
  } finally {
    ws.close();
  }
}

main().catch((e) => {
  console.log(JSON.stringify({ fatal: e.message }));
  process.exit(1);
});
