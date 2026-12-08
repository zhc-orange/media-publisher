'use strict';
/** 通过 CDP WebSocket 在 Chrome 页面里执行 JS */
const http = require('http');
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
  const targetUrl = process.argv[2] || '';
  // 表达式来源：第三个参数，或 --file <路径>（避免命令行引号被 shell 吞掉）
  let expr = '';
  const fileIdx = process.argv.indexOf('--file');
  if (fileIdx > 0 && process.argv[fileIdx + 1]) {
    expr = require('node:fs').readFileSync(process.argv[fileIdx + 1], 'utf8').trim();
  } else {
    expr = (process.argv[3] || 'document.title').trim();
  }

  const list = JSON.parse(await httpGet('http://127.0.0.1:9222/json/list'));
  const page = targetUrl
    ? list.find((t) => t.type === 'page' && t.url.includes(targetUrl))
    : list.find((t) => t.type === 'page');

  if (!page) {
    console.log(JSON.stringify({ error: 'no matching page', pages: list.filter((t) => t.type === 'page').map((t) => t.url) }));
    return;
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
    await send('Runtime.enable');
    const r = await send('Runtime.evaluate', {
      expression: expr,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    const val = r.result && r.result.value;
    console.log(JSON.stringify({ url: page.url, value: val === undefined ? null : val, description: r.result && r.result.description }, null, 1));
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
