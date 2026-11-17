'use strict';

/**
 * 引擎验证壳（开发用，不打包）：
 * 把 src/main/engine.js 接到一个「已经在调试端口上运行的 Chrome」上跑真实页面，
 * 从而在不需要启动 Electron GUI 的情况下验证引擎行为（选择器、标签、填写）。
 *
 * 用一个最小 webContents 兼容层冒充 Electron 的 WebContentsView。
 *
 * 用法：
 *   node scripts/verify-engine.js --platform bilibili --video <mp4> --title "t" --desc "d" --tags "a,b"
 *   可选：--image <png> 走图文模式、--port 9341、--keep 保留标签页
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const { getPlatform } = require('../src/main/config');
const { runPlatform } = require('../src/main/engine');

/* ------------------------------ 参数 ------------------------------ */

function parseArgs(argv) {
  const out = { platform: 'bilibili', video: '', image: '', title: '验证标题', desc: '验证简介', tags: '', port: 9341, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => {
      i += 1;
      return argv[i];
    };
    if (a === '--platform') out.platform = next();
    else if (a === '--video') out.video = next();
    else if (a === '--image') out.image = next();
    else if (a === '--title') out.title = next();
    else if (a === '--desc') out.desc = next();
    else if (a === '--tags') out.tags = next();
    else if (a === '--port') out.port = Number(next());
    else if (a === '--keep') out.keep = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error('[verify]', ...a);

/* ------------------------------ CDP ------------------------------ */

function getJson(url, timeoutMs = 2000) {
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
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 0;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('ws connect timeout')), 15000);
      this.ws.addEventListener('open', () => {
        clearTimeout(t);
        resolve();
      });
      this.ws.addEventListener('error', () => {
        clearTimeout(t);
        reject(new Error('ws error'));
      });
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
        return;
      }
      // 把 CDP 事件转发给监听者（应用的文件选择框拦截依赖这个）
      if (m.method && this.listeners) {
        for (const cb of this.listeners) {
          try {
            cb(null, m.method, m.params || {});
          } catch (e) {
            /* ignore */
          }
        }
      }
    });
  }

  /** 注册 CDP 事件监听，签名对齐 Electron 的 debugger.on(event, cb) */
  onMessage(cb) {
    if (!this.listeners) this.listeners = [];
    this.listeners.push(cb);
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const t = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`CDP 超时：${method}`));
        }
      }, 90000);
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
    } catch (e) {
      /* ignore */
    }
  }
}

/** 冒充 Electron 的 WebContentsView */
class FakeView {
  constructor(cdp, url) {
    this.cdp = cdp;
    this.url = url || '';
    this.destroyed = false;
    const self = this;
    this.webContents = {
      async executeJavaScript(script) {
        const res = await cdp.send('Runtime.evaluate', {
          expression: script,
          returnByValue: true,
          awaitPromise: true,
          userGesture: true,
        });
        if (res && res.exceptionDetails) {
          const d = res.exceptionDetails;
          throw new Error((d.exception && d.exception.description) || d.text || '页面脚本执行失败');
        }
        return res && res.result ? res.result.value : undefined;
      },
      isDestroyed: () => self.destroyed,
      async loadURL(url) {
        self.url = url;
        await cdp.send('Page.navigate', { url });
      },
      getURL: () => self.url,
      getTitle: () => '',
      on: () => {},
      setWindowOpenHandler: () => {},
      debugger: {
        isAttached: () => true,
        attach: () => {},
        detach: () => {},
        on: (event, cb) => cdp.onMessage(cb),
        sendCommand: (method, params) => cdp.send(method, params || {}),
      },
    };
  }
}

async function openPage(port, url) {
  const target = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: `/json/new?${encodeURIComponent(url)}`, method: 'PUT' },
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
  await cdp.send('Page.enable').catch(() => {});
  await cdp.send('DOM.enable').catch(() => {});
  await cdp.send('Runtime.enable').catch(() => {});
  return { cdp, targetId: target.id, view: new FakeView(cdp, url) };
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  const platform = getPlatform(args.platform);
  const url = args.image && platform.image ? platform.image.entry || platform.entry : platform.entry;
  log(`平台 ${platform.name} · 入口 ${url}`);

  let v;
  try {
    await getJson(`http://127.0.0.1:${args.port}/json/version`);
  } catch (e) {
    throw new Error(`没有在 ${args.port} 上找到 Chrome，请先启动带调试端口的 Chrome（用独立 profile）`);
  }

  const opened = await openPage(args.port, url);
  v = opened;
  await sleep(6000);

  const task = {
    videoPath: args.video,
    coverPath: '',
    title: args.title,
    description: args.desc,
    tags: args.tags ? args.tags.split(/[,，、\s]+/).filter(Boolean) : [],
    images: args.image ? [args.image] : [],
  };

  const startedAt = Date.now();
  try {
    const res = await runPlatform({
      view: v.view,
      platform,
      task,
      mode: args.image ? 'image' : 'video',
      onLog: (pid, message) => log(`  ${message}`),
      onStatus: (pid, status, message) => log(`  [${status}] ${message}`),
      isCancelled: () => false,
    });
    const out = { ok: true, platform: platform.id, status: res.status, tags: res.tags, warnings: res.warnings, elapsedSec: Math.round((Date.now() - startedAt) / 1000) };
    console.log(JSON.stringify(out, null, 2));
    // 标签没写全时，把标签行 HTML 打出来，方便校准选择器
    if (res.tags && res.tags.ok === false) {
      try {
        const html = await v.view.webContents.executeJavaScript(
          `(function(){
            var input = document.querySelector('input[placeholder*="创建标签"]');
            if (!input) return 'NO_TAG_INPUT';
            var box = input.parentElement && input.parentElement.parentElement;
            return (box ? box.outerHTML : '').slice(0, 1500);
          })()`
        );
        console.log(`TAG_ROW_HTML=${String(html).replace(/\s+/g, ' ').slice(0, 1500)}`);
      } catch (e) {
        /* ignore */
      }
    }
    const shot = await v.cdp.send('Page.captureScreenshot', { format: 'png' }).catch(() => null);
    if (shot) {
      const dir = path.join(process.env.TEMP || '.', 'media-publisher-verify');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${platform.id}-${Date.now()}.png`);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      console.log(`SCREENSHOT=${file}`);
    }
  } catch (err) {
    console.log(JSON.stringify({ ok: false, platform: platform.id, error: err.message }, null, 2));
    try {
      const diag = await v.view.webContents.executeJavaScript(
        `(function(){
          var files = [];
          document.querySelectorAll('input[type=file]').forEach(function(el){
            var r = el.getBoundingClientRect();
            files.push({ accept: (el.getAttribute('accept')||'').slice(0,60), multiple: !!el.multiple, w: Math.round(r.width), h: Math.round(r.height) });
          });
          var body = document.body ? document.body.innerText : '';
          return { url: location.href, fileInputs: files, head: body.replace(/\\s+/g,' ').slice(0, 200) };
        })()`
      );
      console.log(`DIAG=${JSON.stringify(diag, null, 2)}`);
    } catch (e) {
      /* ignore */
    }
    // 失败时把标签行的 HTML 打出来，便于校准
    try {
      const html = await v.view.webContents.executeJavaScript(
        `(function(){
          var input = document.querySelector('input[placeholder*="创建标签"]');
          if (!input) return 'NO_TAG_INPUT';
          var box = input.parentElement && input.parentElement.parentElement;
          return (box ? box.outerHTML : '').slice(0, 1500);
        })()`
      );
      console.log(`TAG_ROW_HTML=${String(html).replace(/\s+/g, ' ').slice(0, 1500)}`);
    } catch (e) {
      /* ignore */
    }
    const shot = await v.cdp.send('Page.captureScreenshot', { format: 'png' }).catch(() => null);
    if (shot) {
      const dir = path.join(process.env.TEMP || '.', 'media-publisher-verify');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${platform.id}-error-${Date.now()}.png`);
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      console.log(`SCREENSHOT=${file}`);
    }
    process.exitCode = 1;
  } finally {
    if (!args.keep) {
      await getJson(`http://127.0.0.1:${args.port}/json/close/${opened.targetId}`).catch(() => {});
      v.cdp.close();
    }
  }
}

main().catch((e) => {
  console.error('VERIFY_FAILED:', e.message);
  process.exit(1);
});
