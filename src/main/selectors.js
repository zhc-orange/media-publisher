'use strict';

/**
 * 页面内的元素定位脚本集合。
 * 所有函数都会被序列化后注入页面执行，因此不能引用模块作用域里的任何变量。
 * 约定：命中元素会打上 data-dsh-hit="1"，文件输入打上 data-dsh-file="1"，方便 CDP 再次定位。
 */

const PAGE_HELPERS = `(function () {
  window.__dshAll = function (root, sel, out) {
    out = out || [];
    root = root || document;
    try {
      var list = root.querySelectorAll(sel);
      for (var i = 0; i < list.length; i++) out.push(list[i]);
    } catch (e) {}
    var all = root.querySelectorAll ? root.querySelectorAll('*') : [];
    for (var j = 0; j < all.length; j++) {
      var el = all[j];
      if (el.shadowRoot) window.__dshAll(el.shadowRoot, sel, out);
    }
    return out;
  };
  window.__dshDeep = function (sel) {
    var arr = window.__dshAll(document, sel, []);
    return arr.length ? arr[0] : null;
  };
  window.__dshText = function () {
    var parts = [];
    if (document.body) parts.push(document.body.innerText || document.body.textContent || '');
    var all = document.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      if (all[i].shadowRoot) parts.push(all[i].shadowRoot.textContent || '');
    }
    return parts.join('\\n');
  };
  window.__dshMarked = function () {
    var el = window.__dshEl;
    if (el && el.isConnected) return el;
    return window.__dshDeep('[data-dsh-hit="1"]') || window.__dshDeep('[data-dsh-file="1"]');
  };
})();`;

function toScript(fn, ...args) {
  return `${PAGE_HELPERS}(${fn.toString()})(${args.map((a) => JSON.stringify(a)).join(', ')})`;
}

/* ------------------------------------------------------------------ */
/* 页面内：通用元素查找                                                 */
/* ------------------------------------------------------------------ */
function pageFind(candidates, opts) {
  opts = opts || {};
  const res = {
    found: false,
    candidate: null,
    tag: null,
    rect: null,
    text: '',
    value: null,
    placeholder: '',
    disabled: false,
    visible: false,
    count: 0,
  };
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = window.getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) return false;
    return true;
  };
  const clickableScore = (el) => {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || '';
    if (tag === 'button' || tag === 'a' || role === 'button' || role === 'menuitem') return -1000000;
    if (el.hasAttribute('onclick')) return -500000;
    return 0;
  };
  const textMatch = (needle, exact) => {
    if (!needle) return null;
    const scope = window.__dshAll(
      document,
      'button, a, [role="button"], [role="menuitem"], [role="tab"], [role="option"], label, span, div, li, p, input[type="button"], input[type="submit"]',
      []
    );
    let best = null;
    let bestScore = Infinity;
    for (let i = 0; i < scope.length; i++) {
      const el = scope[i];
      const raw = el.tagName.toLowerCase() === 'input' ? el.value : el.innerText || el.textContent;
      const t = norm(raw);
      if (!t || t.length > 80) continue;
      const hit = exact ? t === needle : t.indexOf(needle) >= 0;
      if (!hit) continue;
      if (!isVisible(el)) continue;
      const r = el.getBoundingClientRect();
      const score = r.width * r.height + clickableScore(el);
      if (score < bestScore) {
        bestScore = score;
        best = el;
      }
    }
    return best;
  };
  const describe = (el, cand) => {
    const r = el.getBoundingClientRect();
    res.found = true;
    res.candidate = cand;
    res.tag = el.tagName.toLowerCase();
    res.rect = { x: r.left, y: r.top, width: r.width, height: r.height };
    res.text = norm(el.innerText || el.textContent).slice(0, 120);
    res.value = el.value != null ? String(el.value) : null;
    res.placeholder = el.getAttribute('placeholder') || el.getAttribute('aria-label') || '';
    res.disabled = !!(el.disabled || el.getAttribute('aria-disabled') === 'true');
    res.visible = isVisible(el);
  };
  try {
    window.__dshAll(document, '[data-dsh-hit], [data-dsh-file]', []).forEach((el) => {
      el.removeAttribute('data-dsh-hit');
      el.removeAttribute('data-dsh-file');
      el.removeAttribute('data-dsh-file-tag');
    });
  } catch (e) {
    /* ignore */
  }
  const list = Array.isArray(candidates) ? candidates : [candidates];
  const matches = [];
  for (let i = 0; i < list.length; i++) {
    const cand = list[i];
    if (!cand || typeof cand !== 'string') continue;
    let el = null;
    try {
      if (cand.indexOf('text==') === 0) {
        el = textMatch(cand.slice(6), true);
      } else if (cand.indexOf('text=') === 0) {
        el = textMatch(cand.slice(5), false);
      } else {
        el = window.__dshDeep(cand);
      }
    } catch (e) {
      el = null;
    }
    if (el && el.isConnected) matches.push({ el, cand });
  }
  if (!matches.length) return res;
  res.count = matches.length;
  const visibles = matches.filter((m) => isVisible(m.el));
  const chosen = visibles.length ? visibles[0] : matches[0];
  window.__dshEl = chosen.el;
  chosen.el.setAttribute('data-dsh-hit', '1');
  describe(chosen.el, chosen.cand);
  return res;
}

/* ------------------------------------------------------------------ */
/* 页面内：文件输入定位                                                 */
/* ------------------------------------------------------------------ */
function pageMarkFileInput(selectors, acceptHint) {
  const norm = (s) => String(s == null ? '' : s).toLowerCase();
  const inputs = window.__dshAll(document, 'input[type="file"]', []);
  const list = [];
  for (let i = 0; i < inputs.length; i++) {
    const el = inputs[i];
    const accept = norm(el.getAttribute('accept'));
    const hint = norm(acceptHint);
    const wantsImage = hint === 'image';
    let score = 0;
    if (hint && accept.indexOf(hint) >= 0) score += 100;
    // 同一个页面上往往同时有视频框和图片框，必须按用途区分，
    // 否则图文模式会错误地命中视频输入框。
    if (accept.indexOf('video') >= 0) score += wantsImage ? -80 : 30;
    if (accept.indexOf('image') >= 0) score += wantsImage ? 60 : -10;
    if (wantsImage && /\.png|\.jpe?g|\.webp/.test(accept)) score += 40;
    if (!wantsImage && /\.mp4|\.mov|\.mkv/.test(accept)) score += 20;
    const r = el.getBoundingClientRect();
    if (r.width > 2 && r.height > 2) score += 5;
    const styles = window.getComputedStyle(el);
    if (styles.display !== 'none') score += 2;
    list.push({ el, score, accept, rect: { x: r.left, y: r.top, width: r.width, height: r.height } });
  }
  if (selectors && selectors.length) {
    for (let i = 0; i < selectors.length; i++) {
      let el = null;
      try {
        el = window.__dshDeep(selectors[i]);
      } catch (e) {
        el = null;
      }
      if (el && el.tagName && el.tagName.toLowerCase() === 'input' && el.type === 'file') {
        const found = list.find((x) => x.el === el);
        if (found) found.score += 1000;
      }
    }
  }
  if (!list.length) {
    return { found: false, count: 0, total: 0, accept: '', rect: null, inShadow: 0 };
  }
  list.sort((a, b) => b.score - a.score);
  const best = list[0];
  window.__dshAll(document, '[data-dsh-file]', []).forEach((el) => el.removeAttribute('data-dsh-file'));
  window.__dshEl = best.el;
  best.el.setAttribute('data-dsh-file', '1');
  best.el.setAttribute('data-dsh-file-tag', 'video');
  return {
    found: true,
    count: list.length,
    total: inputs.length,
    accept: best.accept,
    rect: best.rect,
  };
}

/* ------------------------------------------------------------------ */
/* 页面内：命中元素操作                                                 */
/* ------------------------------------------------------------------ */
function pageHitInfo() {
  const el = window.__dshMarked();
  if (!el) return { found: false };
  const r = el.getBoundingClientRect();
  const tag = el.tagName.toLowerCase();
  return {
    found: true,
    tag,
    type: el.getAttribute('type') || '',
    accept: el.getAttribute('accept') || '',
    placeholder: el.getAttribute('placeholder') || '',
    value: el.value != null ? String(el.value) : null,
    text: String(el.innerText || el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80),
    editable: !!(el.isContentEditable || el.getAttribute('contenteditable') === 'true'),
    disabled: !!(el.disabled || el.getAttribute('aria-disabled') === 'true'),
    rect: { x: r.left, y: r.top, width: r.width, height: r.height },
  };
}

function pageFocusHit() {
  const el = window.__dshMarked();
  if (!el) return { ok: false, reason: 'not_found' };
  try {
    if (el.scrollIntoView) el.scrollIntoView({ block: 'center', inline: 'center' });
    if (el.focus) el.focus();
  } catch (e) {
    /* ignore */
  }
  const editable = !!(el.isContentEditable || el.getAttribute('contenteditable') === 'true');
  return { ok: document.activeElement === el || editable, editable };
}

function pageSetInputValue(text, clearFirst) {
  const el = window.__dshMarked();
  if (!el) return { ok: false, reason: 'not_found' };
  const tag = el.tagName.toLowerCase();
  if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
    return { ok: false, reason: 'contenteditable' };
  }
  if (tag !== 'input' && tag !== 'textarea') return { ok: false, reason: 'unsupported_tag' };
  try {
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    el.focus();
    if (clearFirst !== false) {
      el.select && el.select();
      desc.set.call(el, '');
    }
    desc.set.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'a' }));
    return { ok: true, value: el.value, tag };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

function pageSelectHitContents() {
  const el = window.__dshMarked();
  if (!el) return { ok: false };
  try {
    el.focus();
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      if (el.select) el.select();
      return { ok: true };
    }
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

function pageHitText() {
  const el = window.__dshMarked();
  if (!el) return { found: false, text: '' };
  return { found: true, text: String(el.innerText || el.textContent || '').trim().slice(0, 500) };
}

function pageClickHit() {
  const el = window.__dshMarked();
  if (!el) return { ok: false, reason: 'not_found' };
  try {
    el.click();
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

function pageScrollHitIntoView() {
  const el = window.__dshMarked();
  if (!el) return { ok: false, reason: 'not_found' };
  try {
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  } catch (e) {
    try {
      el.scrollIntoView();
    } catch (e2) {
      /* ignore */
    }
  }
  const r = el.getBoundingClientRect();
  return { ok: true, rect: { x: r.left, y: r.top, width: r.width, height: r.height } };
}

function pageCaretToEnd() {
  const el = window.__dshMarked();
  if (!el) return { ok: false, reason: 'not_found' };
  try {
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

function pageExecInsertText(text) {
  const el = window.__dshMarked();
  if (!el) return { ok: false, reason: 'not_found' };
  try {
    el.focus();
    return { ok: document.execCommand('insertText', false, text) };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

/* ------------------------------------------------------------------ */
/* 页面内：上传状态与登录判断                                           */
/* ------------------------------------------------------------------ */
function pageUploadState(pendingTexts, doneSelectors, titleSelectors) {
  const pending = [];
  const body = window.__dshText();
  for (let i = 0; i < pendingTexts.length; i++) {
    const t = pendingTexts[i];
    if (t && body.indexOf(t) >= 0) pending.push(t);
  }
  let done = null;
  for (let i = 0; i < doneSelectors.length; i++) {
    try {
      if (window.__dshDeep(doneSelectors[i])) {
        done = doneSelectors[i];
        break;
      }
    } catch (e) {
      /* ignore */
    }
  }
  const fileInputs = window.__dshAll(document, 'input[type="file"]', []);
  const hasFile = fileInputs.some((el) => el.files && el.files.length > 0);
  const fileNames = [];
  fileInputs.forEach((el) => {
    if (el.files) for (let i = 0; i < el.files.length; i++) fileNames.push(el.files[i].name);
  });
  let videoReady = false;
  const videos = window.__dshAll(document, 'video', []);
  for (let i = 0; i < videos.length; i++) {
    const v = videos[i];
    const src = v.currentSrc || v.src || (v.querySelector('source') && v.querySelector('source').src) || '';
    if (src && (v.readyState >= 1 || v.duration > 0 || v.videoWidth > 0)) {
      videoReady = true;
      break;
    }
  }
  const percentMatch = body.match(/(\d{1,3})\s*%/);
  const progress = percentMatch ? percentMatch[1] : '';
  let editorReady = false;
  const titleOptions = titleSelectors || [];
  for (let i = 0; i < titleOptions.length; i++) {
    try {
      const el = window.__dshDeep(titleOptions[i]);
      if (el) {
        const r = el.getBoundingClientRect();
        if (r.width > 2 && r.height > 2) {
          editorReady = true;
          break;
        }
      }
    } catch (e) {
      /* ignore */
    }
  }
  return {
    pending,
    done,
    hasFile,
    fileNames,
    videoReady,
    videoCount: videos.length,
    progress,
    editorReady,
    url: location.href,
    bodyLength: body.length,
    title: document.title,
  };
}

function pageTriggerFileChange() {
  const el = window.__dshMarked() || window.__dshDeep('input[type="file"]');
  if (!el) return { ok: false, reason: 'not_found' };
  try {
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, files: el.files ? el.files.length : 0 };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

function pageClearFileInput() {
  const el = window.__dshMarked() || window.__dshDeep('input[type="file"]');
  if (!el) return { ok: false, reason: 'not_found' };
  try {
    el.value = '';
    return { ok: true, files: el.files ? el.files.length : 0 };
  } catch (e) {
    return { ok: false, reason: String(e && e.message ? e.message : e) };
  }
}

function pageHasTexts(texts) {
  const body = window.__dshText();
  const hits = [];
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i];
    if (t && body.indexOf(t) >= 0) hits.push(t);
  }
  return { hits, url: location.href };
}

function pageLoginState(selectors, urlExcludes, rejectTexts) {  const body = window.__dshText();
  const hits = [];
  for (let i = 0; i < selectors.length; i++) {
    try {
      if (window.__dshDeep(selectors[i])) hits.push(selectors[i]);
    } catch (e) {
      /* ignore */
    }
  }
  const rejectHits = [];
  const rejects = rejectTexts || [];
  for (let i = 0; i < rejects.length; i++) {
    const t = rejects[i];
    if (t && body.indexOf(t) >= 0) rejectHits.push(t);
  }
  const hasFileInput = window.__dshAll(document, 'input[type="file"]', []).length > 0;
  const url = location.href;
  const excluded = !!(urlExcludes && url.indexOf(urlExcludes) >= 0);
  const loggedIn = hits.length > 0 && !excluded && rejectHits.length === 0;
  return {
    url,
    hits,
    rejectHits,
    hasFileInput,
    excluded,
    loggedIn,
    hasLoginText: /扫码登录|账号登录|手机号登录|登录后|Sign in/i.test(body),
  };
}

/* ------------------------------------------------------------------ */
/* 页面内：取当前频道的 channelId（YouTube 专用）                       */
/* ------------------------------------------------------------------ */
function pageChannelId() {
  const m = String(location.pathname || '').match(/\/channel\/(UC[\w-]+)/);
  if (m) return m[1];
  const links = Array.from(document.querySelectorAll('a[href*="/channel/UC"]'));
  for (const a of links) {
    const hit = String(a.getAttribute('href') || '').match(/\/channel\/(UC[\w-]+)/);
    if (hit) return hit[1];
  }
  return '';
}

function pageVisibleTextExists(texts) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const list = texts || [];
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = window.getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0;
  };
  const candidates = window.__dshAll(document, 'button, a, [role="button"], label, span, div', []);
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i];
    const text = norm(el.innerText || el.textContent);
    if (!text || text.length > 30) continue;
    if (list.indexOf(text) >= 0 && isVisible(el)) return { found: true, text };
  }
  return { found: false };
}

/* ------------------------------------------------------------------ */
/* 页面内：按可见文本点击按钮（用于弹窗里的 保存/完成/确定）             */
/* ------------------------------------------------------------------ */
function pageClickByText(texts) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const list = texts || [];
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = window.getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0;
  };
  const candidates = window.__dshAll(document, 'button, a, [role="button"], label, span, div', []);
  let best = null;
  let bestScore = Infinity;
  for (let i = 0; i < candidates.length; i += 1) {
    const el = candidates[i];
    const text = norm(el.innerText || el.textContent);
    if (!text || text.length > 30) continue;
    if (list.indexOf(text) < 0) continue;
    if (!isVisible(el)) continue;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
    const r = el.getBoundingClientRect();
    const score = r.width * r.height;
    if (score < bestScore) {
      bestScore = score;
      best = el;
    }
  }
  if (!best) return { found: false };
  const rect = best.getBoundingClientRect();
  return {
    found: true,
    text: norm(best.innerText || best.textContent),
    rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
  };
}

/* ------------------------------------------------------------------ */
/* 页面内：读取「标签行」——已选标签 + 输入框位置                        */
/* 用途：B站/YouTube 这类「输入框 + 多个已选 chip」的控件，            */
/*       必须回读已选标签才算真的写成功，不能想当然。                  */
/* ------------------------------------------------------------------ */
function pageTagChips(inputSelectors) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const isVisible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = window.getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0;
  };
  const list = (inputSelectors || []).filter(Boolean);

  let input = null;
  for (let i = 0; i < list.length; i += 1) {
    let el = null;
    try {
      el = window.__dshDeep(list[i]);
    } catch (e) {
      el = null;
    }
    if (el && isVisible(el)) {
      input = el;
      break;
    }
  }
  if (!input) return { ok: false, reason: 'no_input', chips: [] };

  const ir = input.getBoundingClientRect();
  const centerY = ir.top + ir.height / 2;

  // 优先按结构识别（B站：.label-item-v2-container；其它平台用通用类名）
  const row =
    input.closest('[class*="input-container"]') ||
    (input.parentElement && input.parentElement.parentElement) ||
    input.parentElement;

  const chipSelectors = [
    '.label-item-v2-container',
    '[class*="tag-item"]',
    '[class*="tagItem"]',
    '[class*="label-item"]',
    '[class*="chip"]',
  ];
  let chipEls = [];
  if (row) {
    for (let i = 0; i < chipSelectors.length; i += 1) {
      let found = [];
      try {
        found = Array.prototype.slice.call(row.querySelectorAll(chipSelectors[i]));
      } catch (e) {
        found = [];
      }
      if (found.length) {
        chipEls = found;
        break;
      }
    }
  }

  // 兜底：结构识别失败时用同行的几何位置（老办法）
  if (!chipEls.length) {
    const scopes = [];
    let node = input.parentElement;
    for (let i = 0; i < 3 && node; i += 1) {
      scopes.push(node);
      node = node.parentElement;
    }
    const stopWords = /还可以添加|创建标签|添加标签|按回车|Add\b|最多/;
    const picked = [];
    for (let s = 0; s < scopes.length; s += 1) {
      const els = scopes[s].querySelectorAll('*');
      for (let i = 0; i < els.length; i += 1) {
        const el = els[i];
        if (el === input || el.contains(input) || input.contains(el)) continue;
        const text = norm(el.innerText || el.textContent);
        if (!text || text.length > 12 || stopWords.test(text)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 20 || r.width > 260 || r.height < 14 || r.height > 48) continue;
        if (Math.abs(r.top + r.height / 2 - centerY) > 48) continue;
        if (!isVisible(el)) continue;
        picked.push({ el: el, text: text, x: r.left, y: r.top, w: r.width, h: r.height });
      }
    }
    // 去掉「包含其它候选」的父容器，只留最内层
    chipEls = picked
      .filter(function (a) {
        return !picked.some(function (b) {
          return b !== a && a.el !== b.el && a.el.contains(b.el);
        });
      })
      .map(function (c) {
        return c.el;
      });
  }

  const out = {};
  for (let i = 0; i < chipEls.length; i += 1) {
    const el = chipEls[i];
    if (!el || !el.isConnected) continue;
    // 只取 chip 自身的文字，排除删除按钮/图标里的文本
    let text = '';
    const label = el.querySelector('p, [class*="content"], [class*="text"]');
    text = norm(label ? label.innerText || label.textContent : el.innerText || el.textContent);
    if (!text || text.length > 12) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 10 || r.height < 10) continue;
    if (!out[text] || r.width > out[text].w) {
      out[text] = { text: text, x: r.left, y: r.top, w: r.width, h: r.height };
    }
  }

  return {
    ok: true,
    input: { x: ir.left, y: ir.top, w: ir.width, h: ir.height },
    chips: Object.keys(out).map(function (k) {
      return out[k];
    }),
  };
}

/* ------------------------------------------------------------------ */
/* 页面内：在标签行里点掉某个已选标签（找删除元素，找不到再用坐标兜底）  */
/* ------------------------------------------------------------------ */
function pageRemoveChip(chipText) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').trim();
  const target = norm(chipText);

  // 按结构找 chip 容器（B站：.label-item-v2-container），再点它内部的关闭元素
  const chipSelectors = [
    '.label-item-v2-container',
    '[class*="tag-item"]',
    '[class*="tagItem"]',
    '[class*="label-item"]',
    '[class*="chip"]',
  ];
  let chip = null;
  for (let i = 0; i < chipSelectors.length && !chip; i += 1) {
    const list = window.__dshAll(document, chipSelectors[i], []);
    for (let j = 0; j < list.length; j += 1) {
      const el = list[j];
      const label = el.querySelector('p, [class*="content"], [class*="text"]');
      const t = norm(label ? label.innerText || label.textContent : el.innerText || el.textContent);
      if (t === target) {
        chip = el;
        break;
      }
    }
  }

  // 兜底：按文本找最小的可见元素
  if (!chip) {
    const all = window.__dshAll(document, '*', []);
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i];
      if (norm(el.innerText || el.textContent) !== target) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 10 || r.width > 260 || r.height < 10 || r.height > 48) continue;
      chip = el;
    }
  }
  if (!chip) return { ok: false, reason: 'chip_not_found' };

  const closeSels = ['.close', '[class*="close"]', '[class*="delete"]', '[class*="remove"]', 'svg'];
  for (let i = 0; i < closeSels.length; i += 1) {
    const btn = chip.querySelector(closeSels[i]);
    if (btn) {
      const r = btn.getBoundingClientRect();
      if (r.width >= 4 && r.height >= 4) {
        return { ok: true, via: 'element', point: { x: r.left + r.width / 2, y: r.top + r.height / 2 } };
      }
    }
  }
  const cr = chip.getBoundingClientRect();
  return { ok: true, via: 'rect', point: { x: cr.right - 9, y: cr.top + cr.height / 2 } };
}

/* ------------------------------------------------------------------ */
/* 页面内：按「精确文本」找最小可点元素（tab / 按钮）                    */
/* 比 text= 更严格：要求 innerText 完全相等，且滚动后在视口内，          */
/* 避免点到屏幕外或层级错误的元素。                                     */
/* ------------------------------------------------------------------ */
function pagePickByText(exactText, skipRects) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const target = norm(exactText);
  if (!target) return { ok: false };
  const vis = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = window.getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) !== 0;
  };
  // 是否"真的能点"：原生可交互标签，或带 role，或样式上像可点击（cursor:pointer）
  const interactivity = (el) => {
    const tag = el.tagName.toLowerCase();
    if (tag === 'button' || tag === 'a' || tag === 'label' || tag === 'input' || tag === 'li') return 2;
    const role = String(el.getAttribute('role') || '').toLowerCase();
    if (role === 'tab' || role === 'button' || role === 'menuitem' || role === 'option') return 2;
    try {
      if (window.getComputedStyle(el).cursor === 'pointer') return 1;
    } catch (e) {
      /* ignore */
    }
    return 0;
  };

  const scope = window.__dshAll(document, 'button,a,[role="button"],[role="tab"],li,div,span,p', []);
  const skipped = skipRects || [];
  let best = null;
  for (let i = 0; i < scope.length; i += 1) {
    const el = scope[i];
    if (!vis(el)) continue;
    if (norm(el.innerText || el.textContent) !== target) continue;
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch (e) {
      /* ignore */
    }
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (cx < 1 || cy < 1 || cx > window.innerWidth - 1 || cy > window.innerHeight - 1) continue;
    // 上一轮已经点过并失败的位置，换下一个候选
    let redo = false;
    for (let k = 0; k < skipped.length; k += 1) {
      const s = skipped[k] || {};
      if (Math.abs(Number(s.x) - cx) < 3 && Math.abs(Number(s.y) - cy) < 3) redo = true;
    }
    if (redo) continue;

    const rank = interactivity(el);
    // 排序：先看"能不能点"（权重最高），再看面积小的（更可能是真正的控件而不是外层容器）
    const score = rank * 1000000 - r.width * r.height;
    if (!best || score > best.score) {
      best = {
        ok: true,
        x: cx,
        y: cy,
        w: r.width,
        h: r.height,
        tag: el.tagName.toLowerCase(),
        role: String(el.getAttribute('role') || ''),
        interactive: rank,
        score: score,
      };
    }
  }
  return best || { ok: false };
}

/* ------------------------------------------------------------------ */
/* 页面内：判断"图文入口"到底有没有切换成功                              */
/* 这些平台切 tab 不改 URL，只能看 DOM：出现接受图片的 file input，     */
/* 或者目标 tab 变成选中态。                                            */
/* ------------------------------------------------------------------ */
function pageImageEntryState(exactText) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const target = norm(exactText || '');

  // 1) 有没有一个"接受图片"的文件输入框
  let imageInput = false;
  let anyInput = false;
  const inputs = window.__dshAll(document, 'input[type="file"]', []);
  for (let i = 0; i < inputs.length; i += 1) {
    const accept = String(inputs[i].getAttribute('accept') || '').toLowerCase();
    anyInput = true;
    // 明确只收视频的框不算；空的 accept 保守地当作"还没切过去"
    if (!accept) continue;
    if (/image|\.png|\.jpe?g|\.webp|\.bmp|\.gif/.test(accept) && !/^video\//.test(accept)) imageInput = true;
  }

  // 2) 目标 tab 是否处于选中态
  let selected = false;
  let foundTab = false;
  if (target) {
    const tabs = window.__dshAll(document, '[role="tab"],button,a,li,div,span', []);
    for (let i = 0; i < tabs.length; i += 1) {
      const el = tabs[i];
      if (norm(el.innerText || el.textContent) !== target) continue;
      foundTab = true;
      const aria = String(el.getAttribute('aria-selected') || '').toLowerCase();
      const cls = String(el.className || '').toLowerCase();
      if (aria === 'true' || /active|selected|current|checked/.test(cls)) {
        selected = true;
        break;
      }
    }
  }

  return {
    imageInput: imageInput,
    anyInput: anyInput,
    selected: selected,
    foundTab: foundTab,
    switched: imageInput || selected,
  };
}

/* ------------------------------------------------------------------ */
/* 主进程：登录态判定（IPC 与引擎共用同一套规则）                        */
/* ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ */
/* 页面内：收集可见的可点文本（失败时用于诊断入口按钮）                  */
/* ------------------------------------------------------------------ */
function pageClickableTexts(limit) {
  const max = Number(limit) || 20;
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  const out = [];
  const els = window.__dshAll(document, 'button,a,[role="button"],span,div,li', []);
  for (let i = 0; i < els.length && out.length < max; i += 1) {
    const el = els[i];
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;
    const cs = window.getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    const text = norm(el.innerText || el.textContent);
    if (!text || text.length > 14) continue;
    if (out.indexOf(text) < 0) out.push(text);
  }
  return out;
}

function judgeLogin(state, cfg) {
  if (!state || state.excluded) return false;
  const check = cfg || {};
  if (check.urlIncludes && String(state.url || '').indexOf(check.urlIncludes) < 0) return false;
  const rejectHits = state.rejectHits || [];
  // byUrl：没有可用的正向选择器时，只要没被重定向到登录页、也没有"请登录"文案就算已登录
  if (check.byUrl && !rejectHits.length) return true;
  return !!(state.loggedIn || (state.hasFileInput && !rejectHits.length));
}

/* ------------------------------------------------------------------ */
/* 导出                                                                */
/* ------------------------------------------------------------------ */
module.exports = {
  toScript,
  judgeLogin,
  findScript: (candidates, opts) => toScript(pageFind, candidates || [], opts || {}),
  fileInputScript: (selectors, acceptHint) => toScript(pageMarkFileInput, selectors || [], acceptHint || 'video'),
  channelIdScript: () => toScript(pageChannelId),
  triggerFileChangeScript: () => toScript(pageTriggerFileChange),
  clearFileInputScript: () => toScript(pageClearFileInput),
  hitInfoScript: () => toScript(pageHitInfo),
  focusHitScript: () => toScript(pageFocusHit),
  setInputValueScript: (text, clearFirst) => toScript(pageSetInputValue, text, clearFirst !== false),
  selectHitContentsScript: () => toScript(pageSelectHitContents),
  hitTextScript: () => toScript(pageHitText),
  clickableTextsScript: (limit) => toScript(pageClickableTexts, limit || 20),
  clickHitScript: () => toScript(pageClickHit),
  uploadStateScript: (pendingTexts, doneSelectors, titleSelectors) =>
    toScript(pageUploadState, pendingTexts || [], doneSelectors || [], titleSelectors || []),
  loginStateScript: (selectors, urlExcludes, rejectTexts) =>
    toScript(pageLoginState, selectors || [], urlExcludes || '', rejectTexts || []),
  textScript: (texts) => toScript(pageHasTexts, texts || []),
  scrollHitIntoViewScript: () => toScript(pageScrollHitIntoView),
  caretToEndScript: () => toScript(pageCaretToEnd),
  execInsertTextScript: (text) => toScript(pageExecInsertText, text),
  clickByTextScript: (texts) => toScript(pageClickByText, texts || []),
  tagChipsScript: (inputSelectors) => toScript(pageTagChips, inputSelectors || []),
  removeChipScript: (chipText) => toScript(pageRemoveChip, String(chipText || '')),
  pickByTextScript: (text, skipRects) => toScript(pagePickByText, String(text || ''), skipRects || []),
  imageEntryStateScript: (text) => toScript(pageImageEntryState, String(text || '')),
  visibleTextScript: (texts) => toScript(pageVisibleTextExists, texts || []),
  pageFind,
};
