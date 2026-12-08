'use strict';

/**
 * 主进程入口：窗口、标签页、任务执行器、IPC。
 */

const { app, BrowserWindow, Menu, dialog, protocol } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

// 数据目录：必须用纯 ASCII 路径。
// 历史坑：早期用「%APPDATA%\自媒体发布助手」，Chromium 的网络沙箱在非 ASCII 路径上
// 授予访问权会失败（network_sandbox.cc 报 0x5 拒绝访问），表现为窗口闪退。
// 可用 MP_DATA_DIR 环境变量覆盖（便于便携使用/排查）。
app.setName('媒体发布助手');
try {
  const custom = process.env.MP_DATA_DIR && String(process.env.MP_DATA_DIR).trim();
  const base = process.env.LOCALAPPDATA || app.getPath('appData');
  app.setPath('userData', custom || path.join(base, 'MediaPublisher'));
} catch (err) {
  /* 极端情况下保留默认目录 */
}

app.commandLine.appendSwitch('lang', 'zh-CN');
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');

// 兼容模式：部分 Windows 环境下 Chromium 无法给网络/GPU 子进程授权缓存目录
// （日志表现为 network_sandbox.cc ... Failed to grant sandbox access ... 0x5），
// 结果就是进程启动后立刻退出。用 MP_NO_SANDBOX=1 或 --mp-no-sandbox 启动可绕过。
const compatMode =
  process.env.MP_NO_SANDBOX === '1' || process.argv.includes('--mp-no-sandbox');
if (compatMode) {
  app.commandLine.appendSwitch('no-sandbox');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('disable-features', 'NetworkServiceSandbox');
  console.warn('[startup] 兼容模式：已关闭 Chromium 沙箱与网络服务沙箱');
}

// 网络模式必须在 app ready 之前决定：direct = 忽略系统代理（代理软件异常时用）
function readEarlySettings() {
  try {
    const file = path.join(app.getPath('userData'), 'settings.json');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return {};
  }
}
try {
  const early = readEarlySettings();
  if (early.networkMode === 'direct') app.commandLine.appendSwitch('no-proxy-server');
} catch (err) {
  /* ignore */
}

const { getDirs } = require('./paths');
const { loadSettings } = require('./settings');
const TabManager = require('./tab-manager');
const Runner = require('./runner');
const registerIpc = require('./ipc');
const { TAB_BAR_HEIGHT } = require('./constants');
const { registerMediaProtocol, PRIVILEGES } = require('./media-protocol');
const ChromeChannel = require('./chrome-channel');

// 本地媒体预览协议：只读取 media-store 里登记过的视频/封面
protocol.registerSchemesAsPrivileged(PRIVILEGES);

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let mainWindow = null;
let tabs = null;
let runner = null;
let chrome = null;
let dirs = null;
let settings = null;

function isCaptureUi() {
  // 仅限开发期 UI 自检使用；打包后的程序不具备任何截图能力
  return !app.isPackaged && process.argv.includes('--capture-ui');
}

async function captureUiAndQuit() {
  try {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const viewArg = process.argv.find((arg) => arg.startsWith('--capture-view='));
    const view = viewArg ? viewArg.slice('--capture-view='.length) : '';
    let uiChecks = null;
    if (process.argv.includes('--ui-check')) {
      uiChecks = await mainWindow.webContents.executeJavaScript(
        `(async function () {
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          const q = (s) => document.querySelector(s);
          const checked = () => document.querySelectorAll('.platform-check:checked').length;
          const out = {};
          out.initial = checked();
          q('#btn-select-none').click(); await sleep(150);
          out.afterNone = checked();
          out.emptyText = (q('#progress-list').textContent || '').trim();
          q('#btn-select-all').click(); await sleep(150);
          out.afterAll = checked();
          q('#theme-seg .seg[data-theme-value="light"]').click(); await sleep(350);
          out.lightTheme = document.documentElement.dataset.theme;
          q('#theme-seg .seg[data-theme-value="dark"]').click(); await sleep(350);
          out.darkTheme = document.documentElement.dataset.theme;
          q('#btn-history').click(); await sleep(500);
          out.historyOpen = !!q('#history-dialog[open]');
          const closeBtn = q('#history-dialog .dialog-close');
          if (closeBtn) closeBtn.click();
          await sleep(150);
          out.historyClosed = !q('#history-dialog[open]');

          // 英文文案区已下线：确保页面上不再出现该区域
          out.enSectionRemoved = !q('#field-en') &&
            !['#input-title-en', '#input-desc-en', '#input-tags-en'].some((s) => !!q(s));

          // 平台卡片只保留「打开 / 重试 / 退出」；扫描挪到设置页
          const actionLabels = Array.prototype.slice
            .call(document.querySelectorAll('.platform-card .row-actions .link-btn'))
            .map((el) => (el.textContent || '').trim());
          out.platformActions = Array.from(new Set(actionLabels));
          out.noCheckButton = actionLabels.indexOf('检测') < 0 && actionLabels.indexOf('Check') < 0;
          out.noScanButton = actionLabels.indexOf('扫描') < 0 && actionLabels.indexOf('Scan') < 0;
          out.noRefreshButton = actionLabels.indexOf('刷新') < 0 && actionLabels.indexOf('Reload') < 0;
          out.settingsScanAllExists = !!q('#btn-scan-all');

          // 视频 / 图文 模式切换
          const imgSeg = q('#mode-seg .seg[data-mode="image"]');
          if (imgSeg) {
            imgSeg.click();
            await sleep(200);
            out.modeImageActive = q('#mode-seg .seg[data-mode="image"]').dataset.active === 'true';
            out.imageFieldVisible = !q('#image-field').classList.contains('hidden');
            out.videoFieldHidden = q('#video-field').classList.contains('hidden');
            out.imagePickBtn = !!q('#btn-pick-images');
            q('#mode-seg .seg[data-mode="video"]').click();
            await sleep(150);
            out.modeBackToVideo = q('#video-field').classList.contains('hidden') === false;
            // 最后停在图文模式，便于截图核对新版头部
            imgSeg.click();
            await sleep(200);
            out.unsupportedCards = document.querySelectorAll('.platform-card.mode-unsupported').length;
            out.unsupportedDisabled = Array.prototype.slice
              .call(document.querySelectorAll('.platform-card.mode-unsupported .platform-check'))
              .every((el) => el.disabled === true);
            out.imageHintShown = !!document.querySelector('.platform-card.mode-unsupported .platform-note[data-orig]');
            // 图文模式：不支持图文的平台必须排在列表末尾
            out.imageOrderIds = Array.prototype.slice
              .call(document.querySelectorAll('.platform-card'))
              .map((el) => el.dataset.id);
            out.imageUnsupportedAtEnd = (function (ids) {
              const support = {};
              Array.prototype.slice.call(document.querySelectorAll('.platform-card')).forEach(function (el) {
                support[el.dataset.id] = !el.classList.contains('mode-unsupported');
              });
              var seenUnsupported = false;
              for (var i = 0; i < ids.length; i += 1) {
                if (!support[ids[i]]) seenUnsupported = true;
                else if (seenUnsupported) return false;
              }
              return true;
            })(out.imageOrderIds);
          }
          // 图片拖拽：拖入高亮 + 拖拽排序
          const dz = q('#image-drop');
          if (dz) {
            dz.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true }));
            await sleep(100);
            out.imageDropzoneActive = dz.classList.contains('dragover');
            dz.dispatchEvent(new DragEvent('dragleave', { bubbles: true }));
            await sleep(80);
            out.imageDropzoneReset = !dz.classList.contains('dragover');
          }
          if (window.__mpDebug) {
            const testImage = ${JSON.stringify(process.env.MP_TEST_IMAGE || '')};
            // 用 4 张唯一路径的假图，验证「1 拖到 4 后面」必须得到 2,3,4,1
            window.__mpDebug.setImages(['C:/tmp/1.png', 'C:/tmp/2.png', 'C:/tmp/3.png', 'C:/tmp/4.png']);
            await sleep(700);
            const tiles = Array.prototype.slice.call(document.querySelectorAll('.image-tile:not(.image-add)'));
            out.imageItemCount = tiles.length;
            out.imageItemsDraggable = tiles.every((el) => el.draggable === true);
            out.imageThumbLoaded = !!testImage && tiles.length > 0 && tiles.every((el) => {
              const img = el.querySelector('img');
              return !!img && img.complete && img.naturalWidth > 0;
            });

            const names = () => window.__mpDebug.getImages().map((p) => p.split('/').pop());
            // 拖拽过程中 state 还没回写，真实顺序要看 DOM
            const domNames = () => Array.prototype.slice
              .call(document.querySelectorAll('#image-list .image-tile:not(.image-add)'))
              .map((el) => (el.dataset.path || '').split('/').pop());
            out.imageOrderInitial = names();

            // 现在的实现按指针坐标定位，所以自检也必须按坐标派发，
            // 直接对目标元素派发 dragover 不再能代表真实拖拽。
            const centerOf = (el) => {
              const r = el.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            };
            const dragOverAt = (el, dt) => {
              const c = centerOf(el);
              el.dispatchEvent(new DragEvent('dragover', {
                bubbles: true, cancelable: true, dataTransfer: dt, clientX: c.x, clientY: c.y,
              }));
            };

            // 场景 A：把第 1 张拖到第 4 张上，期望 2,3,4,1
            if (tiles.length === 4) {
              const dt = new DataTransfer();
              tiles[0].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
              dragOverAt(tiles[3], dt);
              out.imageOrderDuringDrag = domNames();
              // 幂等性：同一位置反复触发 dragover，顺序必须保持不变（之前会来回抖）
              const snap = domNames().join(',');
              for (let i = 0; i < 6; i += 1) {
                dragOverAt(tiles[3], dt);
                await sleep(30);
              }
              out.imageOrderStableOnRepeat = domNames().join(',') === snap;
              out.imageDragNoJitter = domNames();
              tiles[3].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
              await sleep(250);
              out.imageOrderMoveFirstToLast = names();

              // 场景 B：再把最后一张拖回最前面，期望 1,2,3,4
              const tiles2 = Array.prototype.slice.call(document.querySelectorAll('.image-tile:not(.image-add)'));
              const dt2 = new DataTransfer();
              tiles2[3].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt2 }));
              dragOverAt(tiles2[0], dt2);
              tiles2[0].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt2 }));
              await sleep(250);
              out.imageOrderMoveLastToFirst = names();
            }

            // 场景 C：第 2 张拖到第 3 张上，期望 1,3,2,4
            const tiles3 = Array.prototype.slice.call(document.querySelectorAll('.image-tile:not(.image-add)'));
            if (tiles3.length === 4) {
              const dt3 = new DataTransfer();
              tiles3[1].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt3 }));
              dragOverAt(tiles3[2], dt3);
              tiles3[2].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt3 }));
              await sleep(250);
              out.imageOrderMiddleSwap = names();
            }

            // 落手不应该重建 DOM：drop 前后必须是同一批元素对象（位置可以变）
            const tiles5 = Array.prototype.slice.call(document.querySelectorAll('.image-tile:not(.image-add)'));
            if (tiles5.length === 4) {
              const beforeSet = new Set(tiles5);
              const dt5 = new DataTransfer();
              tiles5[0].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt5 }));
              dragOverAt(tiles5[3], dt5);
              tiles5[3].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt5 }));
              await sleep(120);
              const afterTiles = Array.prototype.slice.call(document.querySelectorAll('.image-tile:not(.image-add)'));
              // 若 drop 里调用了 renderImages，元素会被整体替换，这里就会是 false
              out.imageDropKeepsDom = afterTiles.length === 4 && afterTiles.every((el) => beforeSet.has(el));
            }

            // 动画存在性：拖拽经过时格子应有位移/过渡
            const tiles4 = Array.prototype.slice.call(document.querySelectorAll('.image-tile:not(.image-add)'));
            if (tiles4.length === 4) {
              const dt4 = new DataTransfer();
              tiles4[0].dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt4 }));
              const beforeRects = tiles4.map((el) => el.getBoundingClientRect().toJSON());
              dragOverAt(tiles4[3], dt4);
              await sleep(80);
              const afterRects = Array.prototype.slice
                .call(document.querySelectorAll('.image-tile:not(.image-add)'))
                .map((el) => el.getBoundingClientRect().toJSON());
              out.imageDragReordered = afterRects.some((r, i) => {
                const b = beforeRects[i];
                return b && (Math.abs(r.left - b.left) > 1 || Math.abs(r.top - b.top) > 1);
              });
              out.imageDragTransition = Array.prototype.slice
                .call(document.querySelectorAll('.image-tile:not(.image-add)'))
                .some((el) => (el.style.transition || '').indexOf('transform') >= 0);
              tiles4[3].dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt4 }));
              await sleep(150);
            }

            // 图文模式启动校验：不应该再报「请先选择视频文件」
            try {
              await window.api.startTask({
                mode: 'image',
                images: testImage ? [testImage] : [],
                videoPath: '',
                title: 'probe',
                platforms: [],
              });
              out.imageTaskStartError = 'NO_ERROR';
            } catch (err) {
              out.imageTaskStartError = String(err && err.message ? err.message : err);
            }

            // 清空表单必须把图片一起清掉
            const before = window.__mpDebug.getImages().length;
            await window.__mpDebug.clearForm();
            await sleep(150);
            out.imagesClearedByReset = before > 0 && window.__mpDebug.getImages().length === 0;
            out.tilesAfterReset = document.querySelectorAll('.image-tile:not(.image-add)').length;

            // 只有测试图片时才保留（便于截图核对九宫格），否则清空
            if (testImage) window.__mpDebug.setImages([testImage, testImage, testImage]);
          }
          return out;
        })()`,
        true
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const dialogId = view === 'settings' ? 'settings-dialog' : view === 'history' ? 'history-dialog' : '';
    if (dialogId) {
      for (let i = 0; i < 4; i += 1) {
        await mainWindow.webContents.executeJavaScript(
          `(function(){var d=document.getElementById('${dialogId}');if(d&&!d.open){var b=document.getElementById('${dialogId === 'settings-dialog' ? 'btn-settings' : 'btn-history'}');if(b)b.click();}return !!(d&&d.open);})()`,
          true
        );
        await new Promise((resolve) => setTimeout(resolve, 600));
        const opened = await mainWindow.webContents.executeJavaScript(
          `!!(document.getElementById('${dialogId}') || {}).open`,
          true
        );
        if (opened) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    const image = await mainWindow.webContents.capturePage();
    const outDir = path.join(app.getPath('userData'), 'selftest');
    fs.mkdirSync(outDir, { recursive: true });
    const file = path.join(outDir, view ? `ui-${view}.png` : 'ui.png');
    fs.writeFileSync(file, image.toPNG());
    const diag = await mainWindow.webContents.executeJavaScript(
      `({
        cards: document.querySelectorAll('.platform-card').length,
        tabs: document.querySelectorAll('.tab').length,
        progressRows: document.querySelectorAll('.progress-row').length,
        openDialogs: Array.from(document.querySelectorAll('dialog[open]')).map(function (d) { return d.id; }),
        videoPreview: (function () {
          var v = document.getElementById('video-preview');
          return v ? { src: v.getAttribute('src'), ready: v.readyState, error: v.error ? v.error.code : 0, currentSrc: v.currentSrc } : null;
        })(),
        concurrencySegs: document.querySelectorAll('[data-concurrency]').length,
        toast: (document.getElementById('toast') || {}).textContent || '',
        initError: window.__initError || '',
        bodyText: (document.body.innerText || '').slice(0, 600)
      })`,
      true
    );
    fs.writeFileSync(path.join(outDir, 'ui-diag.json'), JSON.stringify({ ...diag, uiChecks }, null, 2), 'utf8');
    console.log(`UI_SCREENSHOT=${file}`);
    console.log(`UI_DIAG=${JSON.stringify(diag)}`);
    if (uiChecks) console.log(`UI_CHECKS=${JSON.stringify(uiChecks)}`);
  } catch (err) {
    console.error('capture ui failed:', err);
  } finally {
    setTimeout(() => app.exit(0), 300);
  }
}

function createWindow() {
  const iconPath = path.join(__dirname, '..', '..', 'build', 'icon.ico');
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 860,
    minWidth: 980,
    minHeight: 640,
    title: '自媒体发布助手',
    backgroundColor: '#101319',
    autoHideMenuBar: true,
    show: false,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, '..', 'renderer', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  mainWindow.webContents.on('console-message', (_event, level, message) => {
    if (level >= 2) console.error(`[renderer] ${message}`);
    else console.log(`[renderer] ${message}`);
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    console.error('[renderer] 崩溃', details);
  });
  mainWindow.webContents.on('did-fail-load', (_event, code, desc) => {
    console.error(`[renderer] 加载失败 ${code} ${desc}`);
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    if (isCaptureUi()) captureUiAndQuit();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.on('close', (event) => {
    if (runner && runner.isRunning()) {
      const choice = dialog.showMessageBoxSync(mainWindow, {
        type: 'warning',
        buttons: ['取消', '停止任务并退出'],
        defaultId: 0,
        cancelId: 0,
        title: '任务进行中',
        message: '还有平台正在填写，确定要中止并退出吗？',
      });
      if (choice === 0) {
        event.preventDefault();
        return;
      }
      runner.cancel();
    }
  });
}

app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  registerMediaProtocol();

  // 数据目录建不出来时要给人看得懂的提示，而不是静默崩溃
  try {
    dirs = getDirs();
  } catch (err) {
    dialog.showErrorBox(
      '无法启动：数据目录不可写',
      `${err.message}\n\n` +
        '常见原因：\n' +
        '· 目标目录被安全软件 / 组策略锁定\n' +
        '· 以受限权限运行（例如“以其他用户身份运行”）\n' +
        '· 磁盘只读或空间不足\n\n' +
        '可以设置环境变量 MP_DATA_DIR 指定一个可写目录后重试。'
    );
    app.exit(1);
    return;
  }
  if (dirs.fallback) {
    console.warn('[startup] 首选数据目录不可写，已回退到临时目录：', dirs.base, dirs.fallbackReason);
  }
  settings = loadSettings(dirs);

  // 运行时再设置一次代理模式，确保所有 session（含平台分区）行为一致
  try {
    const { session } = require('electron');
    const proxyMode = settings.networkMode === 'direct' ? 'direct' : 'system';
    for (const ses of [session.defaultSession, session.fromPartition('persist:platforms')]) {
      ses.setProxy({ mode: proxyMode }).catch(() => {});
    }
  } catch (err) {
    /* ignore */
  }

  createWindow();

  // 清理历史诊断/日志，避免长期使用无限增长
  try {
    const diagnostics = require('./diagnostics');
    diagnostics.prune(dirs.diagnostics, 50, '.json');
    diagnostics.prune(dirs.logs, 100, '.jsonl');
  } catch (err) {
    /* ignore */
  }

  chrome = new ChromeChannel({
    userDataDir: dirs.base,
    networkMode: settings.networkMode,
    log: (message) => console.log('[chrome]', message),
  });

  tabs = new TabManager(mainWindow, {
    onUpdate: (list) => {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('tabs:update', list);
    },
    chrome,
  });
  runner = new Runner({
    tabs,
    dirs,
    getSettings: () => settings,
  });
  runner.on('event', (payload) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('task:event', payload);
  });

  registerIpc({
    app,
    dirs,
    tabs,
    runner,
    getSettings: () => settings,
    setSettings: (next) => {
      settings = next;
    },
    getWindow: () => mainWindow,
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (tabs) {
    tabs.dispose();
    tabs.closeAll();
  }
  app.quit();
});

let quitting = false;
app.on('before-quit', (event) => {
  if (quitting) return;
  if (runner && runner.isRunning()) runner.cancel();
  if (chrome) {
    // 等 Chrome 真正退出再结束程序，避免留下独立浏览器窗口
    event.preventDefault();
    quitting = true;
    Promise.resolve(chrome.shutdown())
      .catch(() => {})
      .finally(() => app.exit(0));
  }
});

process.on('uncaughtException', (err) => {
  console.error('uncaughtException', err);
  try {
    if (chrome) chrome.shutdown().catch(() => {});
  } catch (shutdownErr) {
    /* ignore */
  }
  // 主进程已处于不一致状态，继续运行只会让任务/窗口行为不可预期
  app.exit(1);
});
process.on('unhandledRejection', (err) => {
  console.error('unhandledRejection', err);
});
