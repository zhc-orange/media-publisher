'use strict';

/**
 * 页面探测（开发用，Node 版）：开一个标签页 → 可选点击某个按钮 → 导出页面结构。
 * 用真实 Chrome（--remote-debugging-port）+ 已登录的独立 profile，用于图文模式的平台校准。
 *
 * 用法：
 *   node scripts/probe-web.js --url <url> [--click "上传图文"] [--wait 6000] [--port 9341] [--keep]
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

function parseArgs(argv) {
  const out = { url: '', click: '', upload: '', wait: 6000, port: 9341, keep: false, js: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      i += 1;
      return argv[i];
    };
    if (a === '--url') out.url = next();
    else if (a === '--click') out.click = next();
    else if (a === '--upload') out.upload = next();
    else if (a === '--wait') out.wait = Number(next());
    else if (a === '--port') out.port = Number(next());
    else if (a === '--keep') out.keep = true;
    else if (a === '--js') out.js = next();
    else if (a === '--jsfile') out.js = require('node:fs').readFileSync(next(), 'utf8');
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(d));
        } catch (e) {
          reject(new Error('bad json'));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => {
      req.destroy();
      reject(new Error('timeout'));
    });
  });
}

class Cdp {
  constructor(ws) {
    this.wsUrl = ws;
    this.seq = 0;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl, { maxPayload: 64 * 1024 * 1024 });
    await new Promise((res, rej) => {
      this.ws.addEventListener('open', () => res());
      this.ws.addEventListener('error', () => rej(new Error('ws error')));
    });
    this.ws.addEventListener('message', (ev) => {
      let m;
      try {
        m = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch (e) {
        return;
      }
      if (m.id && this.pending.has(m.id)) {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message));
        else p.resolve(m.result);
      }
    });
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const t = setTimeout(() => reject(new Error('timeout ' + method)), 60000);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() {
    try {
      this.ws.close();
    } catch (e) {}
  }
}

const DUMP = `(function(){
  var norm = function(s){ return String(s==null?'':s).replace(/\\s+/g,' ').trim(); };
  var vis = function(el){
    if(!el||!el.isConnected) return false;
    var r=el.getBoundingClientRect();
    if(r.width<2||r.height<2) return false;
    var cs=getComputedStyle(el);
    return cs.visibility!=='hidden'&&cs.display!=='none';
  };
  var files=[];
  document.querySelectorAll('input[type=file]').forEach(function(el){
    var r=el.getBoundingClientRect();
    files.push({accept:(el.getAttribute('accept')||'').slice(0,60), multiple:!!el.multiple, visible:(r.width>2&&r.height>2)});
  });
  var fields=[];
  document.querySelectorAll('input,textarea,[contenteditable=true]').forEach(function(el){
    if(fields.length>=15||!vis(el)) return;
    fields.push({tag:el.tagName.toLowerCase(),type:el.getAttribute('type')||'',
      ph:(el.getAttribute('placeholder')||'').slice(0,30),
      cls:String(el.className||'').slice(0,40),
      editable:!!(el.isContentEditable||el.getAttribute('contenteditable')==='true')});
  });
  var btns=[];
  document.querySelectorAll('button,[role=button],div[class*=btn],span[class*=btn]').forEach(function(el){
    if(!vis(el)||btns.length>=25) return;
    var t=norm(el.innerText||el.textContent);
    if(!t||t.length>16) return;
    if(btns.indexOf(t)<0) btns.push(t);
  });
  var body=document.body?document.body.innerText:'';
  return { url: location.href, bodyHead: norm(body).slice(0,300), files: files, fields: fields, buttons: btns };
})()`;

async function main() {
  if (!args.url) throw new Error('缺少 --url');
  await getJson(`http://127.0.0.1:${args.port}/json/version`);

  const target = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: args.port, path: `/json/new?${encodeURIComponent(args.url)}`, method: 'PUT' },
      (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(d));
          } catch (e) {
            reject(new Error('bad json'));
          }
        });
      }
    );
    req.on('error', reject);
    req.end();
  });

  const cdp = new Cdp(target.webSocketDebuggerUrl);
  await cdp.connect();
  await sleep(args.wait);

  if (args.click) {
    const res = await cdp.send('Runtime.evaluate', {
      expression: `(function(){
        var norm = function(s){ return String(s==null?'':s).replace(/\\s+/g,' ').trim(); };
        var vis = function(el){
          var r=el.getBoundingClientRect();
          var cs=getComputedStyle(el);
          return r.width>2&&r.height>2&&cs.visibility!=='hidden'&&cs.display!=='none';
        };
        var scope = Array.prototype.slice.call(document.querySelectorAll('button,a,[role=button],div,span,li,p'));
        var best=null;
        for (var i=0;i<scope.length;i++){
          var el=scope[i];
          if(!vis(el)) continue;
          var t=norm(el.innerText||el.textContent);
          if(t!==${JSON.stringify(args.click)}) continue;
          try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch(e){}
          var r=el.getBoundingClientRect();
          var cx=r.left+r.width/2, cy=r.top+r.height/2;
          // 必须在视口内，否则点击会打到屏幕外
          if (cx < 1 || cy < 1 || cx > window.innerWidth - 1 || cy > window.innerHeight - 1) continue;
          if(!best||r.width*r.height<best.w*best.h) best={el:el,w:r.width,h:r.height,x:cx,y:cy};
        }
        if(!best) return {ok:false};
        return {ok:true,x:Math.round(best.x),y:Math.round(best.y)};
      })()`,
      returnByValue: true,
    });
    const hit = res && res.result ? res.result.value : null;
    if (hit && hit.ok) {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hit.x, y: hit.y, button: 'none' });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: hit.x, y: hit.y, button: 'left', buttons: 1, clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hit.x, y: hit.y, button: 'left', buttons: 0, clickCount: 1 });
      console.log(`CLICKED=${args.click} at ${hit.x},${hit.y}`);
      await sleep(3000);
    } else {
      console.log(`CLICK_MISS=${args.click}`);
    }
  }

  // 可选：把一张图片注入页面里的图片 input，然后看后续表单结构
  if (args.upload) {
    await cdp.send('DOM.enable').catch(() => {});
    const picked = await cdp.send('Runtime.evaluate', {
      expression: `(function(){
        var inputs = Array.prototype.slice.call(document.querySelectorAll('input[type=file]'));
        for (var i=0;i<inputs.length;i++){
          var acc = String(inputs[i].getAttribute('accept')||'').toLowerCase();
          if (acc.indexOf('image') >= 0 || acc.indexOf('.png') >= 0 || acc.indexOf('.jpg') >= 0) return inputs[i];
        }
        return inputs[0] || null;
      })()`,
      returnByValue: false,
    });
    const objectId = picked && picked.result && picked.result.objectId;
    if (!objectId) {
      console.log('UPLOAD_NO_INPUT');
    } else {
      await cdp.send('DOM.setFileInputFiles', { objectId, files: [path.resolve(args.upload)] });
      await cdp.send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function(){
          this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
          this.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
          return this.files ? this.files.length : 0;
        }`,
        returnByValue: true,
      });
      console.log(`UPLOADED=${path.basename(args.upload)}`);
      await sleep(8000);
    }
  }

  const dump = await cdp.send('Runtime.evaluate', { expression: DUMP, returnByValue: true });
  const out = dump && dump.result ? dump.result.value : null;

  // 可选：执行任意表达式，结果并入输出（用于查 DOM 结构）
  if (args.js && out) {
    const extra = await cdp.send('Runtime.evaluate', {
      expression: `(async function(){ ${args.js} })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    out.js = extra && extra.result ? extra.result.value : null;
  }
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }).catch(() => null);
  if (shot) {
    const dir = path.join(process.env.TEMP || '.', 'media-publisher-probe');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `probe-${Date.now()}.png`);
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    if (out) out.screenshot = file;
  }
  console.log(JSON.stringify(out, null, 2));

  if (!args.keep) {
    await getJson(`http://127.0.0.1:${args.port}/json/close/${target.id}`).catch(() => {});
  }
  cdp.close();
}

main().catch((e) => {
  console.error('PROBE_FAILED:', e.message);
  process.exit(1);
});
