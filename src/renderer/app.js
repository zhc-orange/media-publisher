'use strict';

(function () {
/**
 * 渲染层逻辑：表单录入、平台勾选、任务进度、历史与设置。
 * 只通过 window.api 与主进程通信。
 */

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));
const api = window.api;

const STATUS_KEYS = {
  idle: 'status.idle',
  opening: 'status.opening',
  need_login: 'status.need_login',
  uploading: 'status.uploading',
  filling: 'status.filling',
  filled: 'status.filled',
  partial: 'status.partial',
  failed: 'status.failed',
  skipped: 'status.skipped',
};

const T = (key, vars) => (window.T ? window.T(key, vars) : key);
const statusLabel = (status) => T(STATUS_KEYS[status] || 'status.idle');
const platformName = (platform) => {
  if (!platform) return '';
  return window.i18n && window.i18n.get() === 'en' && platform.nameEn ? platform.nameEn : platform.name;
};
const platformNote = (platform) => {
  if (!platform) return '';
  return window.i18n && window.i18n.get() === 'en' && platform.noteEn ? platform.noteEn : platform.note || '';
};

const DRAFT_KEY = 'media-publisher-draft-v1';
const CHROME_NOTICE_KEY = 'media-publisher-chrome-notice-v1';

const state = {
  info: null,
  platforms: [],
  tabs: [],
  checked: new Set(),
  statusMap: {},
  results: {},
  taskId: '',
  currentTask: null,
  running: false,
  mode: 'video',
  images: [],
  video: null,
  cover: null,
  tags: [],
  logs: [],
  settings: {},
  lastDiagnostic: '',
  themePref: 'system',
};

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let toastTimer = null;
function toast(message, kind = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast ${kind}`.trim();
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), kind === 'error' ? 5200 : 3200);
}

/* ---------------- 主题：跟随系统 / 浅色 / 深色 ---------------- */
const THEME_MEDIA = window.matchMedia('(prefers-color-scheme: dark)');

function resolveTheme(pref) {
  if (pref === 'light' || pref === 'dark') return pref;
  return THEME_MEDIA.matches ? 'dark' : 'light';
}

function syncThemeSegs() {
  for (const seg of $$('#theme-seg .seg')) {
    seg.dataset.active = seg.dataset.themeValue === (state.themePref || 'system') ? 'true' : 'false';
  }
}

function concurrencyValue() {
  const current = Number(state.settings && state.settings.concurrency);
  return Number.isFinite(current) ? current : 2;
}

function syncConcurrencySegs() {
  const value = String(concurrencyValue());
  for (const seg of $$('[data-concurrency]')) {
    seg.dataset.active = String(Number(seg.dataset.concurrency)) === value ? 'true' : 'false';
  }
}

function syncNetworkSegs() {
  const current = (state.settings && state.settings.networkMode) || 'system';
  for (const seg of $$('#network-seg .seg')) {
    seg.dataset.active = seg.dataset.network === current ? 'true' : 'false';
  }
}

function syncLanguageSegs() {
  const current = (state.settings && state.settings.language) || 'system';
  for (const seg of $$('#language-seg .seg')) {
    seg.dataset.active = seg.dataset.language === current ? 'true' : 'false';
  }
}

function applyLanguage(setting) {
  const resolved = window.i18n ? window.i18n.resolve(setting) : 'zh';
  if (window.i18n) window.i18n.setLang(resolved);
  syncLanguageSegs();
  if (!state.info) return;
  renderTabs();
  renderPlatforms();
  syncEnglishVisibility();
  syncModeUI();
  renderVideoInfo();
  renderCoverInfo();
  updateCounters();
  renderProgress();
  updateRunState();
}

function applyTheme(pref) {
  state.themePref = pref === 'light' || pref === 'dark' ? pref : 'system';
  document.documentElement.dataset.theme = resolveTheme(state.themePref);
  try {
    localStorage.setItem('media-publisher-theme', state.themePref);
  } catch (err) {
    /* ignore */
  }
  syncThemeSegs();
}

async function setThemePref(pref) {
  applyTheme(pref);
  try {
    state.settings = await api.saveSettings({ theme: state.themePref });
  } catch (err) {
    toast(err.message, 'error');
  }
}

THEME_MEDIA.addEventListener('change', () => {
  if ((state.themePref || 'system') === 'system') {
    document.documentElement.dataset.theme = resolveTheme('system');
  }
});

function saveDraft() {
  try {
    localStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({
        title: $('#input-title').value,
        description: $('#input-desc').value,
        tags: state.tags,
        mode: state.mode,
        images: state.images.map((i) => ({ path: i.path, name: i.name, sizeMB: i.sizeMB })),
        checked: Array.from(state.checked),
        video: state.video,
        cover: state.cover,
      })
    );
  } catch (err) {
    /* ignore */
  }
}

function restoreDraft() {
  let draft = null;
  try {
    draft = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
  } catch (err) {
    draft = null;
  }
  if (!draft) {
    state.checked = new Set(state.platforms.map((p) => p.id));
    return;
  }
  $('#input-title').value = draft.title || '';
  $('#input-desc').value = draft.description || '';
  state.tags = Array.isArray(draft.tags) ? draft.tags : [];
  state.mode = draft.mode === 'image' ? 'image' : 'video';
  state.images = Array.isArray(draft.images) ? draft.images : [];
  state.video = draft.video || null;
  state.cover = draft.cover || null;
  const ids = state.platforms.map((p) => p.id);
  const chosen = Array.isArray(draft.checked) ? draft.checked.filter((id) => ids.includes(id)) : [];
  state.checked = new Set(chosen.length ? chosen : ids);
}

function renderVideoInfo() {
  const info = $('#video-info');
  const clearBtn = $('#btn-clear-video');
  const wrap = $('#video-preview-wrap');
  const video = $('#video-preview');
  if (state.video) {
    info.textContent = `${state.video.name}（${state.video.sizeMB} MB）`;
    info.classList.remove('muted');
    clearBtn.classList.remove('hidden');
    wrap.classList.remove('hidden');
    attachVideoPreview(video);
  } else {
    info.textContent = T('form.noVideo');
    info.classList.add('muted');
    clearBtn.classList.add('hidden');
    wrap.classList.add('hidden');
    resetVideoPreview(video);
  }
}

/**
 * 绑定本地视频预览。
 * 部分 MP4 把 moov 放在文件尾部（录屏工具常见），preload="metadata" 需先拿到尾部元数据，
 * 大文件上可能长时间停留在「读取中」。这里做三件事：
 *  1. 显示「正在读取视频信息…」，让用户知道在加载而不是卡死；
 *  2. 超过 6 秒仍未就绪，给出「直接加载完整视频」按钮（改为 preload="auto" + load()）；
 *  3. 触发 error 时提示可重试，并保留原始错误码便于排查。
 */
let videoPreviewTimer = null;

function clearVideoTimer() {
  if (videoPreviewTimer) {
    clearTimeout(videoPreviewTimer);
    videoPreviewTimer = null;
  }
}

function setVideoHint(text, showReload) {
  const hint = $('#video-preview-hint');
  const reload = $('#btn-video-loadmore');
  if (!hint) return;
  const span = hint.querySelector('span');
  if (span && text) span.textContent = text;
  hint.classList.remove('hidden');
  if (reload) reload.classList.toggle('hidden', !showReload);
}

function hideVideoHint() {
  const hint = $('#video-preview-hint');
  if (hint) hint.classList.add('hidden');
}

function resetVideoPreview(video) {
  clearVideoTimer();
  hideVideoHint();
  if (!video) return;
  video.removeAttribute('src');
  try {
    video.load();
  } catch (err) {
    /* ignore */
  }
}

function attachVideoPreview(video) {
  if (!video) return;
  clearVideoTimer();
  const src = `app-media://video?v=${Date.now()}`;

  // 已经能播放同一来源时不必重复设置，避免播放进度被重置
  const cur = video.getAttribute('src') || '';
  if (cur && cur.split('?')[0] === src.split('?')[0] && video.readyState >= 1) {
    hideVideoHint();
    return;
  }

  if (video.getAttribute('src') !== src) video.setAttribute('src', src);
  video.setAttribute('preload', 'metadata');

  const loaded = () => video.readyState >= 1;
  if (loaded()) {
    hideVideoHint();
    return;
  }

  setVideoHint(T('form.videoLoading'), false);

  videoPreviewTimer = setTimeout(() => {
    videoPreviewTimer = null;
    if (loaded()) {
      hideVideoHint();
      return;
    }
    // 大文件 / moov 在尾部：给出手动降级入口
    setVideoHint(T('form.videoLoading'), true);
  }, 6000);
}

function bindVideoPreviewEvents() {
  const video = $('#video-preview');
  const reload = $('#btn-video-loadmore');
  if (video) {
    const done = () => {
      clearVideoTimer();
      hideVideoHint();
    };
    video.addEventListener('loadedmetadata', done);
    video.addEventListener('canplay', done);
    video.addEventListener('error', () => {
      clearVideoTimer();
      if (!video.getAttribute('src')) return;
      setVideoHint(T('form.videoLoadFail'), true);
    });
  }
  if (reload) {
    reload.addEventListener('click', () => {
      if (!video) return;
      const src = `app-media://video?v=${Date.now()}`;
      video.setAttribute('preload', 'auto');
      video.setAttribute('src', src);
      try {
        video.load();
      } catch (err) {
        /* ignore */
      }
      setVideoHint(T('form.videoLoading'), false);
      clearVideoTimer();
      videoPreviewTimer = setTimeout(() => {
        videoPreviewTimer = null;
        if (video.readyState < 1 && video.getAttribute('src')) {
          setVideoHint(T('form.videoLoadFail'), true);
        }
      }, 10000);
    });
  }
}

function renderCoverInfo() {
  const info = $('#cover-info');
  const clearBtn = $('#btn-clear-cover');
  const img = $('#cover-preview');
  if (state.cover) {
    info.textContent = state.cover.name;
    info.classList.remove('muted');
    clearBtn.classList.remove('hidden');
    img.classList.remove('hidden');
    img.src = `app-media://cover?v=${Date.now()}`;
  } else {
    info.textContent = T('form.noCover');
    info.classList.add('muted');
    clearBtn.classList.add('hidden');
    img.classList.add('hidden');
    img.removeAttribute('src');
  }
}

async function setVideoFile(picked) {
  if (!picked || !picked.path) return;
  state.video = picked;
  try {
    await api.setMedia('video', picked.path);
  } catch (err) {
    toast(err.message, 'error');
  }
  renderVideoInfo();
  saveDraft();
  await refreshVideoLimits(picked.path);
}

async function setCoverFile(picked) {
  if (!picked || !picked.path) return;
  state.cover = picked;
  try {
    await api.setMedia('cover', picked.path);
  } catch (err) {
    toast(err.message, 'error');
  }
  renderCoverInfo();
  saveDraft();
}

async function resetForm(options = {}) {
  if (state.running) {
    toast(T('action.hintRunning'));
    return;
  }
  const hasContent = !!(
    state.video ||
    state.cover ||
    state.images.length ||
    $('#input-title').value.trim() ||
    $('#input-desc').value.trim() ||
    state.tags.length
  );
  if (hasContent && !options.skipConfirm && !window.confirm(T('toast.confirmClear'))) return;
  state.video = null;
  state.cover = null;
  state.tags = [];
  state.images = [];
  $('#input-title').value = '';
  $('#input-desc').value = '';
  $('#input-tags').value = '';
  $('#video-limits').textContent = '';
  try {
    await api.setMedia('video', '');
    await api.setMedia('cover', '');
    await api.syncImages([]);
  } catch (err) {
    /* ignore */
  }
  renderVideoInfo();
  renderCoverInfo();
  renderImages();
  renderTags();
  updateCounters();
  saveDraft();
  toast(T('toast.cleared'));
  state.results = {};
  state.statusMap = {};
  renderProgress();
  syncDots();
}

/** 第一次打开 Chrome 通道平台时说明原因（为什么会弹出一个独立浏览器窗口） */
async function ensureChromeNotice(platform) {
  if (!platform || platform.engine !== 'chrome') return;
  try {
    if (localStorage.getItem(CHROME_NOTICE_KEY)) return;
  } catch (err) {
    /* ignore */
  }
  await new Promise((resolve) => {
    const dialog = $('#chrome-dialog');
    const ok = $('#btn-chrome-notice-ok');
    const onOk = () => {
      try {
        localStorage.setItem(CHROME_NOTICE_KEY, '1');
      } catch (err) {
        /* ignore */
      }
      dialog.close();
    };
    const onClose = () => {
      ok.removeEventListener('click', onOk);
      dialog.removeEventListener('close', onClose);
      resolve();
    };
    ok.addEventListener('click', onOk);
    dialog.addEventListener('close', onClose);
    dialog.showModal();
  });
}

async function refreshVideoLimits(videoPath) {
  const box = $('#video-limits');
  if (!box) return;
  box.innerHTML = '';
  if (!videoPath) return;
  try {
    const check = await api.checkVideo(videoPath);
    const selected = new Set(state.checked);
    if (!selected.size) return;
    const bad = check.platforms.filter((p) => selected.has(p.id) && !p.ok);
    if (!bad.length) {
      box.textContent = T('form.sizeOk');
      return;
    }
    for (const item of bad) {
      const span = document.createElement('span');
      span.className = 'warn';
      span.textContent = `${item.name}：${item.errors.join('；')}`;
      box.appendChild(span);
    }
  } catch (err) {
    box.textContent = err.message;
  }
}

function renderTags() {
  const wrap = $('#tag-chips');
  wrap.innerHTML = '';
  for (const tag of state.tags) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const text = document.createElement('span');
    text.textContent = `#${tag}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '×';
    btn.title = T('form.remove');
    btn.addEventListener('click', () => {
      state.tags = state.tags.filter((t) => t !== tag);
      renderTags();
      saveDraft();
    });
    chip.appendChild(text);
    chip.appendChild(btn);
    wrap.appendChild(chip);
  }
}

function addTag(raw) {
  const parts = String(raw || '')
    .split(/[\s,，、;；]+/)
    .map((t) => t.trim().replace(/^#+/, ''))
    .filter(Boolean);
  for (const part of parts) {
    if (!state.tags.includes(part) && state.tags.length < 20) state.tags.push(part);
  }
  renderTags();
  saveDraft();
}

function checkedPlatforms() {  return state.platforms.filter((p) => state.checked.has(p.id));
}

/**
 * 英文文案区已下线：所有平台统一使用同一份标题 / 正文 / 话题。
 * 保留空函数，避免历史调用点报错。
 */
function syncEnglishVisibility() {}

/* ---------------- 视频 / 图文 模式切换 ---------------- */

// 自检钩子：让 --ui-check 能验证图片列表渲染与拖拽排序（不影响正常使用）
window.__mpDebug = {
  setImages: (list) => {
    state.images = (list || []).map((p) => ({ path: p, name: p.split(/[\\/]/).pop(), sizeMB: 0 }));
    renderImages();
  },
  getImages: () => state.images.map((img) => img.path),
  clearForm: () => resetForm({ skipConfirm: true }),
};

// 拖拽排序：直接持有被拖动的 DOM 元素，避免用会失效的索引
let imageDragEl = null;

/**
 * FLIP：先记录位置 → 改布局 → 反向位移 → 过渡归零。
 * 微信朋友圈那种"其余图片平滑让位"的效果就是靠它。
 */
function flipImageTiles(mutate) {
  const wrap = $('#image-list');
  if (!wrap) {
    mutate();
    return;
  }
  const tiles = Array.from(wrap.querySelectorAll('.image-tile:not(.image-add)'));
  const before = new Map();
  for (const el of tiles) before.set(el, el.getBoundingClientRect());

  mutate();

  const afterTiles = Array.from(wrap.querySelectorAll('.image-tile:not(.image-add)'));
  for (const el of afterTiles) {
    // 被拖起的那张有自己的放大/缩放手感，FLIP 的 translate 会把它覆盖掉
    if (el === imageDragEl) continue;
    const prev = before.get(el);
    if (!prev) continue;
    const next = el.getBoundingClientRect();
    const dx = prev.left - next.left;
    const dy = prev.top - next.top;
    if (!dx && !dy) continue;
    el.style.transition = 'none';
    el.style.transform = `translate(${dx}px, ${dy}px)`;
    void el.offsetWidth;
    el.style.transition = 'transform 220ms cubic-bezier(0.22, 0.61, 0.36, 1)';
    el.style.transform = '';
  }
}

/**
 * 只更新角标序号，不重建 DOM（拖拽过程中实时用）。
 */
function updateImageIndexes() {
  const tiles = Array.from(document.querySelectorAll('#image-list .image-tile:not(.image-add)'));
  tiles.forEach((tile, i) => {
    const badge = tile.querySelector('.tile-index');
    if (badge) badge.textContent = String(i + 1);
  });
}

/**
 * 按指针坐标算出「应该落在第几格」。
 *
 * 关键点：只用布局尺寸（offsetWidth / grid-template-columns）推算，完全不看
 * getBoundingClientRect —— 因为 FLIP 动画期间格子带着 translate，rect 会跟着漂移，
 * 用 rect 做命中判定会让同一个手指位置先后落在不同格子上，进而引发来回抖。
 */
function slotFromPoint(clientX, clientY) {
  const wrap = $('#image-list');
  if (!wrap) return 0;
  const style = getComputedStyle(wrap);
  const cols = (style.gridTemplateColumns || '').split(' ').filter(Boolean).length || 1;
  const gap = parseFloat(style.columnGap || style.gap || '0') || 0;
  const probe = wrap.querySelector('.image-tile:not(.image-add)');
  const w = (probe && probe.offsetWidth) || 94;
  const h = (probe && probe.offsetHeight) || 94;
  const rect = wrap.getBoundingClientRect();
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padTop = parseFloat(style.paddingTop) || 0;
  const x = clientX - rect.left - padLeft;
  const y = clientY - rect.top - padTop;
  const col = Math.max(0, Math.min(cols - 1, Math.floor(x / (w + gap))));
  const row = Math.max(0, Math.floor(y / (h + gap)));
  return row * cols + col;
}

/**
 * 把被拖元素放到第 slot 格（其余元素按顺序让位）。
 *
 * 这个操作是幂等的：目标位已经成立时直接返回，绝不做第二次交换。
 * 之前用「比较 from/to 索引」判断方向，插一次之后两者的相对顺序就翻转了，
 * 同一个 dragover 位置会被反复插回去，表现就是来回切换。
 */
function moveDraggedToSlot(slot) {
  const wrap = $('#image-list');
  const dragged = imageDragEl;
  if (!wrap || !dragged || !wrap.contains(dragged)) return;

  const others = Array.from(wrap.querySelectorAll('.image-tile:not(.image-add)'))
    .filter((el) => el !== dragged);
  const k = Math.max(0, Math.min(others.length, slot));
  // 落在末尾时插到「+」格子前面，保持加号永远在最后
  const anchor = others[k] || wrap.querySelector('.image-add') || null;
  const nextEl = dragged.nextElementSibling;
  if (anchor ? nextEl === anchor : !nextEl) return;

  flipImageTiles(() => {
    wrap.insertBefore(dragged, anchor);
  });
  updateImageIndexes();
}

/**
 * 把拖进来的文件加入图片列表（过滤格式、去重、补大小）。
 * 走 file.path，Electron 拖拽文件时能拿到真实路径。
 */
async function addImageFiles(fileList) {
  const allowed = ['.jpg', '.jpeg', '.png', '.webp', '.bmp'];
  const files = Array.from(fileList || []);
  if (!files.length) return;

  const added = [];
  const rejected = [];
  for (const file of files) {
    const fullPath = (file && (file.path || api.pathForFile(file))) || '';
    if (!fullPath) continue;
    const ext = (fullPath.match(/\.[^.\\/]+$/) || [''])[0].toLowerCase();
    if (!allowed.includes(ext)) {
      rejected.push(ext || '未知');
      continue;
    }
    if (state.images.some((img) => img.path === fullPath)) continue;
    let sizeMB = 0;
    try {
      const stat = await api.imageStat(fullPath);
      sizeMB = stat.sizeMB || 0;
    } catch (err) {
      /* 拿不到大小不影响使用 */
    }
    added.push({ path: fullPath, name: fullPath.split(/[\\/]/).pop(), sizeMB });
  }

  if (rejected.length) toast(T('toast.imageBadFormat', { ext: rejected[0] }), 'error');
  if (!added.length) return;
  state.images = state.images.concat(added);
  renderImages();
  saveDraft();
  toast(T('toast.imagesSelected', { n: state.images.length }));
}

function bindImageDrag(item) {
  item.draggable = true;
  item.addEventListener('dragstart', (event) => {
    imageDragEl = item;
    item.classList.add('dragging');
    try {
      event.dataTransfer.effectAllowed = 'move';
      // 用图片路径作为稳定标识，避免索引在重排后失效
      event.dataTransfer.setData('text/plain', item.dataset.path || item.title || '');
    } catch (err) {
      /* ignore */
    }
  });
  item.addEventListener('dragend', () => {
    // 拖拽结束：把 DOM 顺序回写一次，保证 state 与界面一致
    commitImageOrder();
    imageDragEl = null;
    item.classList.remove('dragging');
    for (const el of document.querySelectorAll('.image-tile.drop-target')) {
      el.classList.remove('drop-target');
    }
  });
  item.addEventListener('dragover', (event) => {
    if (!imageDragEl) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    moveDraggedToSlot(slotFromPoint(event.clientX, event.clientY));
    item.classList.add('drop-target');
  });
  item.addEventListener('dragleave', () => {
    item.classList.remove('drop-target');
  });
  item.addEventListener('drop', (event) => {
    if (!imageDragEl) return;
    event.preventDefault();
    event.stopPropagation();
    item.classList.remove('drop-target');
    // 拖拽过程中 DOM 已经是最终顺序了，这里只需要把顺序写回 state，
    // 绝不能重建列表：重建会删掉所有缩略图并强制重新解码，造成落手瞬间闪烁。
    commitImageOrder();
    saveDraft();
  });
}

/**
 * 把 DOM 里的当前顺序回写进 state.images（按图片路径匹配）。
 * 顺序没变化时不改动 state，避免无谓的草稿写入。
 */
function commitImageOrder() {
  const wrap = $('#image-list');
  if (!wrap) return;
  const byPath = new Map();
  for (const img of state.images) byPath.set(img.path, img);
  const ordered = Array.from(wrap.querySelectorAll('.image-tile:not(.image-add)'))
    .map((el) => byPath.get(el.dataset.path))
    .filter(Boolean);
  if (ordered.length !== state.images.length) return;
  const changed = ordered.some((img, i) => img !== state.images[i]);
  if (!changed) return;
  state.images = ordered;
  updateImageIndexes();
}

/**
 * 渲染九宫格。
 * @param {{animate?: boolean}} options animate=true 时用 FLIP 给「+」格子和已有图块补位移动画
 */
function renderImages(options = {}) {
  const wrap = $('#image-list');
  if (!wrap) return;

  // 登记给主进程，渲染层才能通过 app-media://image 读到这些文件
  api.syncImages(state.images.map((img) => img.path)).catch(() => null);

  // 记录「+」格子旧位置，重建后做 FLIP，避免它瞬移
  const addBtnBefore = wrap.querySelector('.image-add');
  const addRect = addBtnBefore ? addBtnBefore.getBoundingClientRect() : null;

  // 清掉旧缩略图，保留末尾的「+」格子
  for (const el of Array.from(wrap.querySelectorAll('.image-tile'))) {
    if (!el.classList.contains('image-add')) el.remove();
  }
  const addBtn = wrap.querySelector('.image-add');

  state.images.forEach((img, index) => {
    const tile = document.createElement('div');
    tile.className = 'image-tile';
    tile.title = img.path;
    // 稳定标识：拖拽重排时用它把 DOM 还原成数据顺序
    tile.dataset.path = img.path;

    const thumb = document.createElement('img');
    // 用路径做稳定键：同一张图永远同一个 URL，浏览器可以直接复用已解码的位图。
    // 早先这里拼了 Date.now()，每次重建都强制重新请求 + 重新解码，落手时会白一下。
    const thumbSrc = `app-media://image?p=${encodeURIComponent(img.path)}`;
    const loadSrc = () => {
      thumb.src = thumbSrc;
    };
    thumb.alt = img.name;
    thumb.draggable = false;
    // 登记是异步 IPC，首次请求可能早于登记完成，失败后重试一次
    let retried = false;
    thumb.addEventListener('error', () => {
      if (!retried) {
        retried = true;
        setTimeout(loadSrc, 200);
        return;
      }
      tile.classList.add('image-tile-broken');
      tile.title = `${img.path}（无法预览）`;
    });
    loadSrc();

    const badge = document.createElement('span');
    badge.className = 'tile-index';
    badge.textContent = String(index + 1);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'tile-remove';
    del.textContent = '×';
    del.title = T('form.remove');
    del.addEventListener('click', (event) => {
      event.stopPropagation();
      state.images.splice(index, 1);
      renderImages({ animate: true });
      saveDraft();
    });

    tile.appendChild(thumb);
    tile.appendChild(badge);
    tile.appendChild(del);
    bindImageDrag(tile);
    if (addBtn) wrap.insertBefore(tile, addBtn);
    else wrap.appendChild(tile);
  });

  // 「+」格子平滑滑到新位置
  if (options.animate && addBtn && addRect) {
    const next = addBtn.getBoundingClientRect();
    const dx = addRect.left - next.left;
    const dy = addRect.top - next.top;
    if (dx || dy) {
      addBtn.style.transition = 'none';
      addBtn.style.transform = `translate(${dx}px, ${dy}px)`;
      void addBtn.offsetWidth;
      addBtn.style.transition = 'transform 220ms cubic-bezier(0.22, 0.61, 0.36, 1)';
      addBtn.style.transform = '';
    }
  }

  const info = $('#image-info');
  if (info) {
    info.textContent = state.images.length
      ? T('form.imagesSelected', { n: state.images.length })
      : T('form.noImages');
  }
  const clearBtn = $('#btn-clear-images');
  if (clearBtn) clearBtn.classList.toggle('hidden', !state.images.length);
}

function syncModeUI() {
  const isImage = state.mode === 'image';
  const seg = $('#mode-seg');
  if (seg) {
    for (const btn of seg.querySelectorAll('.seg')) {
      btn.dataset.active = btn.dataset.mode === state.mode ? 'true' : 'false';
    }
  }
  const videoField = $('#video-field');
  const imageField = $('#image-field');
  if (videoField) videoField.classList.toggle('hidden', isImage);
  if (imageField) imageField.classList.toggle('hidden', !isImage);

  // 图文模式下标出不支持图文的平台，并自动取消勾选，避免点了才报错
  for (const card of document.querySelectorAll('.platform-card')) {
    const platform = state.platforms.find((p) => p.id === card.dataset.id);
    if (!platform) continue;
    const unsupported = isImage && !platform.supportsImage;
    card.classList.toggle('mode-unsupported', unsupported);
    const box = card.querySelector('.platform-check');
    if (box) box.disabled = unsupported;
    if (unsupported && state.checked.has(platform.id)) {
      state.checked.delete(platform.id);
      if (box) box.checked = false;
      card.classList.remove('checked');
    }
    let hint = null;
    if (unsupported) {
      // 直接把提示并进平台说明行，避免新增块级元素挤压操作按钮
      const noteEl = card.querySelector('.platform-note');
      if (noteEl) {
        if (noteEl.dataset.orig === undefined) noteEl.dataset.orig = noteEl.textContent;
        noteEl.textContent = `${T('mode.unsupported')} · ${noteEl.dataset.orig}`;
        hint = noteEl;
      }
    } else {
      const noteEl = card.querySelector('.platform-note');
      if (noteEl && noteEl.dataset.orig !== undefined) {
        noteEl.textContent = noteEl.dataset.orig;
        delete noteEl.dataset.orig;
      }
    }
    void hint;
  }

  if (isImage) {
    renderImages();
    const limits = $('#image-limits');
    if (limits) {
      const caps = state.platforms.filter((p) => p.supportsImage && state.checked.has(p.id)).map((p) => p.maxImages);
      limits.textContent = caps.length ? T('form.imageLimitNow', { n: Math.min(...caps) }) : '';
    }
  }
  updateCounters();
}

function updateCounters() {
  const title = $('#input-title').value;
  const desc = $('#input-desc').value;
  $('#title-count').textContent = T('form.charUnit', { n: Array.from(title).length });
  $('#desc-count').textContent = T('form.charUnit', { n: Array.from(desc).length });

  const list = checkedPlatforms();
  const hint = $('#title-limit-hint');
  if (!list.length) {
    hint.textContent = '';
    return;
  }
  const strict = list.reduce((acc, p) => (p.limits.title < acc.limits.title ? p : acc), list[0]);
  const over = Array.from(title).length > strict.limits.title;
  hint.className = over ? 'warn' : '';
  hint.textContent = T('form.strict', { name: platformName(strict), limit: strict.limits.title }) + (over ? T('form.overText') : '');
}

function statusOf(platformId) {
  const tab = state.tabs.find((t) => t.id === platformId);
  if (tab && tab.status && tab.status !== 'idle') return tab.status;
  const map = state.statusMap[platformId];
  if (map && map.status) return map.status;
  return (tab && tab.status) || 'idle';
}

function messageOf(platformId) {
  const tab = state.tabs.find((t) => t.id === platformId);
  if (tab && tab.message) return tab.message;
  const map = state.statusMap[platformId];
  return (map && map.message) || '';
}

function renderTabs() {
  const nav = $('#tabs');
  nav.innerHTML = '';
  const activePlatform = state.tabs.find((t) => t.active);
  const formTab = document.createElement('button');
  formTab.className = `tab ${activePlatform ? '' : 'active'}`.trim();
  formTab.innerHTML = `<span class="tab-dot" style="background:var(--accent)"></span><span>${T('tab.form')}</span>`;
  formTab.addEventListener('click', async () => {
    try {
      await api.hideTabs();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  nav.appendChild(formTab);

  for (const tab of state.tabs) {
    const btn = document.createElement('button');
    btn.className = `tab ${tab.active ? 'active' : ''}`.trim();
    btn.title = tab.url || tab.name;
    const dot = document.createElement('span');
    dot.className = 'tab-dot';
    dot.dataset.status = tab.status;
    const label = document.createElement('span');
    label.textContent = platformName(state.platforms.find((p) => p.id === tab.id)) || tab.name;
    btn.appendChild(dot);
    btn.appendChild(label);
    btn.addEventListener('click', async () => {
      try {
        await api.showTab(tab.id);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    nav.appendChild(btn);
  }
}

/**
 * 当前模式下左侧平台列表的渲染顺序。
 * 图文模式时，不支持图文的平台统一排到最后（组内保持配置顺序）。
 */
function orderedPlatforms() {
  const list = state.platforms.slice();
  if (state.mode !== 'image') return list;
  const supported = list.filter((p) => p.supportsImage);
  const unsupported = list.filter((p) => !p.supportsImage);
  return supported.concat(unsupported);
}

function renderPlatforms() {
  const wrap = $('#platform-list');
  wrap.innerHTML = '';
  for (const platform of orderedPlatforms()) {
    const card = document.createElement('div');
    card.className = 'platform-card';
    card.dataset.id = platform.id;

    const main = document.createElement('label');
    main.className = 'platform-main';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'platform-check';
    checkbox.checked = state.checked.has(platform.id);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) state.checked.add(platform.id);
      else state.checked.delete(platform.id);
      card.classList.toggle('checked', checkbox.checked);
      updateCounters();
      renderProgress();
      syncEnglishVisibility();
  syncModeUI();
      saveDraft();
    });

    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.dataset.status = statusOf(platform.id);

    const name = document.createElement('span');
    name.className = 'platform-name';
    name.textContent = platformName(platform);

    const stateLabel = document.createElement('span');
    stateLabel.className = 'platform-state';
    stateLabel.dataset.status = statusOf(platform.id);
    stateLabel.textContent = statusLabel(statusOf(platform.id));

    main.appendChild(checkbox);
    main.appendChild(dot);
    main.appendChild(name);
    if (platform.engine === 'chrome') {
      const badge = document.createElement('span');
      badge.className = 'badge-chrome';
      badge.textContent = T('platform.chromeBadge');
      badge.title = T('platform.chromeBadgeTitle');
      main.appendChild(badge);
    }
    main.appendChild(stateLabel);

    const note = document.createElement('div');
    note.className = 'platform-note';
    note.textContent = platformNote(platform);
    note.title = platformNote(platform);

    const actions = document.createElement('div');
    actions.className = 'row-actions';

    const makeAction = (text, title, handler) => {
      const b = document.createElement('button');
      b.className = 'link-btn';
      b.textContent = text;
      b.title = title;
      b.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopPropagation();
        try {
          await handler();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      return b;
    };

    actions.appendChild(
      makeAction(T('platform.open'), T('platform.openTitle'), async () => {
        await ensureChromeNotice(platform);
        await api.showTab(platform.id);
      })
    );
    actions.appendChild(
      makeAction(T('platform.retry'), T('platform.retryTitle'), async () => {
        if (!state.currentTask) {
          toast(T('toast.retryNoTask'), 'error');
          return;
        }
        await ensureChromeNotice(platform);
        const res = await api.retryPlatform(state.currentTask, platform.id);
        if (res && res.queued) toast(T('toast.retryQueued', { name: platformName(platform) }));
        else toast(T('toast.retryRunning', { name: platformName(platform) }));
      })
    );
    actions.appendChild(
      makeAction(T('platform.logout'), T('platform.logoutTitle'), async () => {
        if (state.running) {
          toast(T('toast.logoutRunning'), 'error');
          return;
        }
        if (!window.confirm(T('toast.logoutConfirm', { name: platformName(platform) }))) return;
        await ensureChromeNotice(platform);
        const res = await api.logoutPlatform(platform.id);
        state.statusMap[platform.id] = { status: 'need_login', message: T('toast.logoutDone', { name: platformName(platform) }) };
        syncDots();
        renderProgress();
        toast(T('toast.logoutDone', { name: platformName(platform) }));
        return res;
      })
    );

    card.appendChild(main);
    if (note.textContent) card.appendChild(note);
    card.appendChild(actions);
    card.classList.toggle('checked', checkbox.checked);
    wrap.appendChild(card);
  }
}

function renderProgress() {
  const wrap = $('#progress-list');
  if (!wrap) return;
  const list = checkedPlatforms();
  wrap.innerHTML = '';
  if (!list.length) {
    wrap.innerHTML = `<div class="empty">${T('progress.noneSelected')}</div>`;
    return;
  }
  for (const platform of list) {
    const status = statusOf(platform.id);
    const message = messageOf(platform.id);
    const result = state.results[platform.id];
    const row = document.createElement('div');
    row.className = 'progress-row';
    row.dataset.id = platform.id;

    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.dataset.status = status;

    const name = document.createElement('span');
    name.className = 'p-name';
    name.textContent = platformName(platform);

    const msg = document.createElement('span');
    msg.className = 'p-msg';
    msg.textContent = message || statusLabel(status) || T('progress.waiting');
    msg.title = msg.textContent;

    const actions = document.createElement('div');
    actions.className = 'p-actions';

    const viewBtn = document.createElement('button');
    viewBtn.className = 'link-btn';
    viewBtn.textContent = T('progress.view');
    viewBtn.addEventListener('click', async () => {
      try {
        await api.showTab(platform.id);
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    actions.appendChild(viewBtn);

    if (result && (result.status === 'failed' || result.status === 'skipped' || result.status === 'partial')) {
      const retryBtn = document.createElement('button');
      retryBtn.className = 'link-btn';
      retryBtn.textContent = T('progress.retry');
      retryBtn.addEventListener('click', async () => {
        if (!state.currentTask) return;
        try {
          await api.retryPlatform(state.currentTask, platform.id);
          state.running = true;
          updateRunState();
          toast(T('toast.retryRunning', { name: platformName(platform) }));
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      actions.appendChild(retryBtn);
    }

    if (result && result.diagnosticFile) {
      const diagBtn = document.createElement('button');
      diagBtn.className = 'link-btn';
      diagBtn.textContent = T('progress.diagnose');
      diagBtn.title = result.diagnosticFile;
      diagBtn.addEventListener('click', async () => {
        try {
          await api.openPath(result.diagnosticFile);
        } catch (err) {
          toast(err.message, 'error');
        }
      });
      actions.appendChild(diagBtn);
    }

    row.appendChild(dot);
    row.appendChild(name);
    row.appendChild(msg);
    row.appendChild(actions);
    wrap.appendChild(row);
  }
}

function syncDots() {
  for (const card of $$('.platform-card')) {
    const id = card.dataset.id;
    const status = statusOf(id);
    const dot = card.querySelector('.dot');
    if (dot) dot.dataset.status = status;
    const label = card.querySelector('.platform-state');
    if (label) {
      label.dataset.status = status;
      label.textContent = statusLabel(status);
    }
    card.classList.toggle('checked', state.checked.has(id));
  }
  const rows = $$('.progress-row');
  for (const row of rows) {
    const dot = row.querySelector('.dot');
    if (dot) dot.dataset.status = statusOf(row.dataset.id);
  }
}

function addLog(platformId, message) {
  if (!message) return;
  state.logs.push({ platformId, message });
  if (state.logs.length > 300) state.logs.shift();
  renderLogs();
}

function renderLogs() {
  const box = $('#log-box');
  box.innerHTML = '';
  const start = Math.max(0, state.logs.length - 200);
  for (let i = start; i < state.logs.length; i += 1) {
    const entry = state.logs[i];
    const line = document.createElement('div');
    line.className = 'log-line';
    if (entry.platformId) {
      const pid = document.createElement('span');
      pid.className = 'log-pid';
      const name = (state.platforms.find((p) => p.id === entry.platformId) || {}).name || entry.platformId;
      pid.textContent = `[${name}] `;
      line.appendChild(pid);
    }
    line.appendChild(document.createTextNode(entry.message));
    box.appendChild(line);
  }
  box.scrollTop = box.scrollHeight;
}

function clearLogs() {
  state.logs = [];
  renderLogs();
  $('#log-box').innerHTML = '';
}

function updateRunState() {
  const startBtn = $('#btn-start');
  const cancelBtn = $('#btn-cancel');
  startBtn.disabled = state.running;
  startBtn.textContent = state.running ? T('action.running') : T('action.start');
  cancelBtn.classList.toggle('hidden', !state.running);
  $('#run-hint').textContent = state.running ? T('action.hintRunning') : '';
}

function handleTaskEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  if (ev.type === 'log') {
    addLog(ev.platformId, ev.message);
    return;
  }
  if (ev.type === 'status') {
    if (ev.platformId) {
      state.statusMap[ev.platformId] = { status: ev.status, message: ev.message };
      syncDots();
      const row = $(`.progress-row[data-id="${ev.platformId}"] .p-msg`);
      if (row) {
        row.textContent = ev.message || statusLabel(ev.status);
        row.title = row.textContent;
      }
    }
    return;
  }
  if (ev.type === 'platform-result') {
    if (ev.platformId) {
      state.results[ev.platformId] = ev.result || {};
      renderProgress();
      syncDots();
      if (ev.result && ev.result.status === 'failed') {
        addLog(ev.platformId, T('log.platformFailed', { msg: ev.result.message || '' }));
      }
    }
    return;
  }
  if (ev.type === 'task') {
    if (ev.state === 'running') {
      state.running = true;
      state.results = {};
      state.statusMap = {};
      state.taskId = ev.taskId || '';
      const logPanel = $('#log-panel');
      if (logPanel) logPanel.open = true;
      updateRunState();
      renderProgress();
      return;
    }
    if (ev.state === 'platform-start') {
      addLog(ev.platformId, T('log.platformStarted'));
      return;
    }
    if (ev.state === 'done' || ev.state === 'cancelled') {
      state.running = false;
      state.results = ev.results || {};
      updateRunState();
      renderProgress();
      syncDots();
      const results = Object.values(state.results);
      const filled = results.filter((r) => r.status === 'filled').length;
      const partial = results.filter((r) => r.status === 'partial').length;
      const failed = results.filter((r) => r.status === 'failed').length;
      if (ev.state === 'cancelled') {
        const skipped = results.filter((r) => r.status === 'skipped').length;
        toast(T('toast.cancelledSummary', { filled: filled + partial, skipped }), 'error');
      } else if (partial) toast(T('toast.partialFilled', { filled, partial }), 'error');
      else if (failed) toast(T('toast.partial', { filled, failed }), 'error');
      else toast(T('toast.allDone', { filled }), 'success');
      return;
    }
    return;
  }
  if (ev.type === 'fatal') {
    state.running = false;
    updateRunState();
    toast(ev.message || T('toast.cancelled'), 'error');
  }
}

async function startTask() {
  if (state.running) return;
  const isImage = state.mode === 'image';
  if (isImage) {
    if (!state.images.length) return toast(T('toast.startNoImages'), 'error');
  } else if (!state.video) {
    return toast(T('toast.startNoVideo'), 'error');
  }
  const title = $('#input-title').value.trim();
  if (!title) return toast(T('toast.startNoTitle'), 'error');
  const platforms = Array.from(state.checked);
  if (!platforms.length) return toast(T('toast.startNoPlatform'), 'error');

  // 勾选了 YouTube / TikTok 时，开始前先给出"为什么单独开 Chrome 窗口"的说明
  for (const id of platforms) {
    const platform = state.platforms.find((p) => p.id === id);
    if (platform) await ensureChromeNotice(platform);
  }

  const task = {
    mode: state.mode,
    images: isImage ? state.images.map((img) => img.path) : [],
    videoPath: isImage ? '' : state.video.path,
    coverPath: state.cover ? state.cover.path : '',
    title,
    description: $('#input-desc').value.trim(),
    tags: state.tags.slice(),
    platforms,
  };
  state.currentTask = task;
  state.results = {};
  state.statusMap = {};
  clearLogs();
  try {
    const res = await api.startTask(task);
    state.taskId = res.taskId;
    state.running = true;
    updateRunState();
    renderProgress();
    addLog('', `任务已创建：${res.taskId}`);
    const logPanel = $('#log-panel');
    if (logPanel) logPanel.open = true;
    toast('任务已开始，正在依次打开各平台创作中心…');
  } catch (err) {
    state.running = false;
    updateRunState();
    toast(err.message, 'error');
  }
}

async function renderHistory() {
  const list = await api.history();
  const wrap = $('#history-list');
  wrap.innerHTML = '';
  if (!list.length) {
    wrap.innerHTML = `<div class="empty">${T('history.empty')}</div>`;
    return;
  }
  for (const item of list) {
    const box = document.createElement('div');
    box.className = 'history-item';
    const title = document.createElement('div');
    title.className = 'history-title';
    title.textContent = item.title || T('history.untitled');
    const meta = document.createElement('div');
    meta.className = 'history-meta';
    const locale = window.i18n && window.i18n.get() === 'en' ? 'en-US' : 'zh-CN';
    const time = item.time ? new Date(item.time).toLocaleString(locale) : '';
    meta.textContent = `${time} · ${(item.videoPath || '').split(/[\\/]/).pop() || T('history.unknownFile')}`;
    const platforms = document.createElement('div');
    platforms.className = 'history-platforms';
    for (const id of item.platforms || []) {
      const name = platformName(state.platforms.find((p) => p.id === id)) || id;
      const result = (item.results || {})[id] || {};
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.dataset.status = result.status || 'idle';
      badge.textContent = T('history.badge', { name, status: statusLabel(result.status) });
      badge.title = result.message || '';
      platforms.appendChild(badge);
    }
    box.appendChild(title);
    box.appendChild(meta);
    box.appendChild(platforms);
    wrap.appendChild(box);
  }
}

function bindEvents() {
  $('#btn-pick-video').addEventListener('click', async () => {
    try {
      const picked = await api.pickVideo();
      if (!picked) return;
      await setVideoFile(picked);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#btn-clear-video').addEventListener('click', async () => {
    state.video = null;
    $('#video-limits').textContent = '';
    await api.setMedia('video', '').catch(() => null);
    renderVideoInfo();
    saveDraft();
  });

  // 视频 / 图文 切换
  const modeSeg = $('#mode-seg');
  if (modeSeg) {
    modeSeg.addEventListener('click', (event) => {
      const btn = event.target.closest('.seg');
      if (!btn || !btn.dataset.mode) return;
      state.mode = btn.dataset.mode;
      // 顺序依赖模式：图文模式要把不支持图文的平台挪到最后
      renderPlatforms();
      syncModeUI();
      saveDraft();
    });
  }

  $('#btn-pick-images').addEventListener('click', async () => {
    try {
      const picked = await api.pickImages();
      if (!picked || !picked.length) return;
      state.images = picked;
      await api.syncImages(state.images.map((img) => img.path)).catch(() => null);
      renderImages();
      saveDraft();
      toast(T('toast.imagesSelected', { n: picked.length }));
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#btn-clear-images').addEventListener('click', () => {
    state.images = [];
    renderImages();
    saveDraft();
  });

  // 拖拽图片到「图片」区域即可加入（像朋友圈那样），支持多文件
  const imageDrop = $('#image-drop');
  if (imageDrop) {
    const setDrag = (on) => imageDrop.classList.toggle('dragover', on);
    for (const type of ['dragenter', 'dragover']) {
      imageDrop.addEventListener(type, (event) => {
        event.preventDefault();
        event.stopPropagation();
        setDrag(true);
      });
    }
    imageDrop.addEventListener('dragleave', () => setDrag(false));
    imageDrop.addEventListener('drop', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      setDrag(false);
      const files = event.dataTransfer && event.dataTransfer.files;
      if (files && files.length) await addImageFiles(files);
    });
  }

  $('#btn-pick-cover').addEventListener('click', async () => {
    try {
      const picked = await api.pickCover();
      if (!picked) return;
      await setCoverFile(picked);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#btn-clear-cover').addEventListener('click', async () => {
    state.cover = null;
    await api.setMedia('cover', '').catch(() => null);
    renderCoverInfo();
    saveDraft();
  });

  $('#btn-reset-form').addEventListener('click', () => resetForm());

  // 拖拽选择视频
  const drop = $('#video-drop');
  const setDragging = (on) => drop.classList.toggle('dragover', on);
  for (const type of ['dragenter', 'dragover']) {
    drop.addEventListener(type, (event) => {
      event.preventDefault();
      event.stopPropagation();
      setDragging(true);
    });
  }
  drop.addEventListener('dragleave', (event) => {
    event.preventDefault();
    setDragging(false);
  });
  drop.addEventListener('drop', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    setDragging(false);
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (!file) return;
    const filePath = api.pathForFile(file);
    if (!filePath) {
      toast(T('toast.videoBadPath'), 'error');
      return;
    }
    try {
      const stat = await api.fileStat(filePath);
      const videoExt = ['.mp4', '.mov', '.m4v', '.avi', '.mkv', '.flv', '.wmv', '.webm'];
      if (!videoExt.includes(String(stat.ext || '').toLowerCase())) {
        toast(T('toast.videoBadFormat', { ext: stat.ext }), 'error');
        return;
      }
      await setVideoFile({ path: stat.path, name: stat.name, sizeMB: stat.sizeMB });
      toast(T('toast.videoSelected', { name: stat.name }));
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  // 防止把文件拖到窗口其它位置时浏览器直接打开文件
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => event.preventDefault());

  const titleInput = $('#input-title');
  const descInput = $('#input-desc');
  titleInput.addEventListener('input', () => {
    updateCounters();
    saveDraft();
  });
  descInput.addEventListener('input', () => {
    updateCounters();
    saveDraft();
  });

  const tagsInput = $('#input-tags');
  tagsInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
      event.preventDefault();
      addTag(tagsInput.value);
      tagsInput.value = '';
    } else if (event.key === 'Backspace' && !tagsInput.value && state.tags.length) {
      state.tags.pop();
      renderTags();
      saveDraft();
    }
  });
  tagsInput.addEventListener('blur', () => {
    if (tagsInput.value.trim()) {
      addTag(tagsInput.value);
      tagsInput.value = '';
    }
  });

  $('#btn-start').addEventListener('click', startTask);

  $('#btn-cancel').addEventListener('click', async () => {
    try {
      const res = await api.cancelTask();
      toast(res.cancelled ? T('toast.cancelRequested') : T('toast.cancelNone'));
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#btn-select-all').addEventListener('click', () => {
    for (const platform of state.platforms) state.checked.add(platform.id);
    renderPlatforms();
    renderProgress();
    updateCounters();
    syncEnglishVisibility();
  syncModeUI();
    saveDraft();
  });

  $('#btn-select-none').addEventListener('click', () => {
    state.checked.clear();
    renderPlatforms();
    renderProgress();
    updateCounters();
    syncEnglishVisibility();
  syncModeUI();
    saveDraft();
  });

  $('#btn-open-logdir').addEventListener('click', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    try {
      await api.openPath(state.info.dirs.logs);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#btn-history').addEventListener('click', async () => {
    try {
      await renderHistory();
      $('#history-dialog').showModal();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#btn-clear-history').addEventListener('click', async () => {
    try {
      await api.clearHistory();
      await renderHistory();
      toast(T('toast.historyCleared'));
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#btn-settings').addEventListener('click', async () => {
    try {
      state.settings = await api.getSettings();
      $('#opt-truncate').checked = state.settings.autoTruncate !== false;
      $('#opt-open-tabs').checked = state.settings.openTabsWhileRunning !== false;
      $('#opt-restore-draft').checked = state.settings.restoreDraft !== false;
      $('#settings-dir').textContent = state.info.dirs.base;
      $('#settings-version').textContent = T('settings.version', {
        v: state.info.version,
        e: state.info.electron,
        c: state.info.chrome,
      });
      syncThemeSegs();
      syncLanguageSegs();
      syncConcurrencySegs();
      syncNetworkSegs();
      $('#settings-dialog').showModal();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  $('#btn-open-dir').addEventListener('click', async () => {
    try {
      await api.openPath(state.info.dirs.base);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  // 开发者选项：一次性扫描全部平台
  const scanAllBtn = $('#btn-scan-all');
  if (scanAllBtn) {
    scanAllBtn.addEventListener('click', async () => {
      const resultEl = $('#scan-all-result');
      scanAllBtn.disabled = true;
      scanAllBtn.textContent = T('settings.devScanning');
      if (resultEl) resultEl.textContent = T('settings.devScanning');
      try {
        const res = await api.scanAllPages();
        const msg = T('settings.devScanDone', { ok: res.ok, total: res.total, failed: res.failed });
        if (resultEl) resultEl.textContent = `${msg}\n${res.file}`;
        toast(msg, res.failed ? 'error' : 'success');
        addLog('', T('log.diagPath', { file: res.file }));
      } catch (err) {
        if (resultEl) resultEl.textContent = err.message;
        toast(err.message, 'error');
      } finally {
        scanAllBtn.disabled = false;
        scanAllBtn.textContent = T('settings.devScan');
      }
    });
  }

  $('#opt-truncate').addEventListener('change', async () => {
    try {
      state.settings = await api.saveSettings({ autoTruncate: $('#opt-truncate').checked });
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('#opt-open-tabs').addEventListener('change', async () => {
    try {
      state.settings = await api.saveSettings({ openTabsWhileRunning: $('#opt-open-tabs').checked });
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  $('#opt-restore-draft').addEventListener('change', async () => {
    try {
      state.settings = await api.saveSettings({ restoreDraft: $('#opt-restore-draft').checked });
    } catch (err) {
      toast(err.message, 'error');
      return;
    }
    if (!$('#opt-restore-draft').checked) {
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch (err) {
        /* ignore */
      }
    }
  });

  for (const seg of $$('#theme-seg .seg')) {
    seg.addEventListener('click', () => setThemePref(seg.dataset.themeValue));
  }

  for (const seg of $$('#language-seg .seg')) {
    seg.addEventListener('click', async () => {
      try {
        state.settings = await api.saveSettings({ language: seg.dataset.language });
        applyLanguage(state.settings.language);
        toast(T('toast.languageSaved'));
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  for (const seg of $$('[data-concurrency]')) {
    seg.addEventListener('click', async () => {
      const value = Number(seg.dataset.concurrency);
      try {
        state.settings = await api.saveSettings({ concurrency: value });
        syncConcurrencySegs();
        if (value === 0) toast(T('toast.concurrencyAll'));
        else if (value === 1) toast(T('toast.concurrencySerial'));
        else toast(T('toast.concurrencyN', { n: value }));
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  for (const seg of $$('#network-seg .seg')) {
    seg.addEventListener('click', async () => {
      try {
        state.settings = await api.saveSettings({ networkMode: seg.dataset.network });
        syncNetworkSegs();
        toast(T('toast.networkSaved'));
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  for (const btn of $$('[data-close]')) {
    btn.addEventListener('click', () => {
      const dialog = document.getElementById(btn.dataset.close);
      if (dialog) dialog.close();
    });
  }

  window.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      startTask();
    }
  });
}

async function init() {
  if (!api) {
    document.body.innerHTML = `<div style="padding:40px;color:#ff9a9a">${T('toast.preloadError')}</div>`;
    return;
  }
  document.documentElement.style.setProperty('--tabbar-h', `${api.tabBarHeight || 52}px`);
  bindEvents();
  bindVideoPreviewEvents();
  try {
    state.info = await api.appInfo();
    state.platforms = state.info.platforms || [];
    state.settings = await api.getSettings();
    applyLanguage(state.settings.language);
    applyTheme(state.settings.theme || 'system');
    syncConcurrencySegs();
    if (state.settings.restoreDraft === false) {
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch (err) {
        /* ignore */
      }
    }

    restoreDraft();
    if (state.video && state.video.path) {
      try {
        await api.fileStat(state.video.path);
        await api.setMedia('video', state.video.path);
      } catch (err) {
        state.video = null;
        addLog('', T('toast.videoMissing'));
      }
    }
    if (state.cover && state.cover.path) {
      try {
        await api.fileStat(state.cover.path);
        await api.setMedia('cover', state.cover.path);
      } catch (err) {
        state.cover = null;
      }
    }
    renderVideoInfo();
    renderCoverInfo();
    renderTags();
    renderPlatforms();
    syncEnglishVisibility();
  syncModeUI();
    updateCounters();
    renderProgress();
    updateRunState();

    state.tabs = await api.tabsList();
    renderTabs();
    syncDots();

    api.onTabs((list) => {
      state.tabs = Array.isArray(list) ? list : [];
      renderTabs();
      syncDots();
    });
    api.onTaskEvent(handleTaskEvent);

    addLog('', T('log.ready', { n: state.platforms.length }));
  } catch (err) {
    window.__initError = err && err.message ? err.message : String(err);
    toast(T('toast.initFailed', { msg: err.message }), 'error');
    console.error(err);
  }
}

document.addEventListener('DOMContentLoaded', init);
})();
