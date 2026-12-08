'use strict';

/**
 * 平台执行引擎：把「打开创作中心 → 检查登录 → 上传视频 → 填写标题/简介/话题/封面」
 * 这一串动作按平台配置跑完，结束后停在发布前，由用户手动点发布。
 */

const Cdp = require('./cdp');
const selectors = require('./selectors');
const { prepareForPlatform, inlineTags } = require('./limits');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SCRIPT_TIMEOUT_MS = 15000;

class StepError extends Error {
  constructor(step, message, detail = {}) {
    super(message);
    this.name = 'StepError';
    this.step = step;
    this.detail = detail;
  }
}

const normalize = (value) => String(value == null ? '' : value).replace(/\s+/g, ' ').trim();

async function evalScript(ctx, script) {
  if (!ctx.view || ctx.view.webContents.isDestroyed()) throw new StepError('page', '页面已被关闭');
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new StepError('page', '页面脚本执行超时（页面可能卡死），请点「重试」')), SCRIPT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([ctx.view.webContents.executeJavaScript(script, true), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function findTarget(ctx, candidates, opts = {}) {
  const list = (Array.isArray(candidates) ? candidates : [candidates]).filter(Boolean);
  if (!list.length) throw new StepError('find', '该步骤没有配置选择器');
  return evalScript(ctx, selectors.findScript(list, opts));
}

async function waitForTarget(ctx, candidates, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let last = { found: false };
  while (Date.now() < deadline) {
    if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
    try {
      last = await findTarget(ctx, candidates);
    } catch (err) {
      // 导航/重渲染瞬间求值会失败，继续等下一轮
      last = { found: false };
    }
    if (last.found) return last;
    await sleep(600);
  }
  throw new StepError(label, `等待「${label}」超时（${Math.round(timeoutMs / 1000)} 秒）`, { candidates });
}

async function clickMarked(ctx) {
  const scrolled = await evalScript(ctx, selectors.scrollHitIntoViewScript());
  const rect = scrolled && scrolled.ok ? scrolled.rect : null;
  if (rect && rect.width >= 2 && rect.height >= 2) {
    await ctx.cdp.clickAt(rect.x + rect.width / 2, rect.y + rect.height / 2);
  } else {
    const res = await evalScript(ctx, selectors.clickHitScript());
    if (!res.ok) throw new StepError('click', '无法点击目标元素');
  }
  await sleep(350);
}

async function clickTarget(ctx, candidates, label, timeoutMs = 20000) {
  const hit = await waitForTarget(ctx, candidates, timeoutMs, label);
  ctx.log(`点击「${label}」：${hit.candidate}`);
  await clickMarked(ctx);
  return hit;
}

/**
 * 依次点击多级入口。steps 可以是候选选择器数组，
 * 也可以是二维数组（例如 YouTube 的「创建」→「上传视频」）。
 * 某一级找不到时记录日志并继续，不阻塞后续步骤。
 */
async function clickSequence(ctx, steps, label) {
  const groups = Array.isArray(steps) && Array.isArray(steps[0]) ? steps : [steps];
  for (let i = 0; i < groups.length; i += 1) {
    const group = (Array.isArray(groups[i]) ? groups[i] : [groups[i]]).filter(Boolean);
    if (!group.length) continue;
    const hit = await findTarget(ctx, group).catch(() => ({ found: false }));
    if (!hit.found) {
      ctx.log(`未找到「${label}」入口（第 ${i + 1} 步），继续尝试后续步骤`);
      continue;
    }
    ctx.log(`点击「${label}」：${hit.candidate}`);
    await clickMarked(ctx);
    await sleep(900);
  }
}

async function typeText(ctx, text) {
  await ctx.cdp.insertText(text);
}

async function fillField(ctx, candidates, value, label, clearFirst) {
  if (!value) return { skipped: true };
  const hit = await waitForTarget(ctx, candidates, 30000, label);
  ctx.log(`定位「${label}」：${hit.candidate}（${hit.tag}）`);
  const info = await evalScript(ctx, selectors.hitInfoScript());
  if (!info.found) throw new StepError(label, `「${label}」元素已失效`);

  let ok = false;
  if (!info.editable && (hit.tag === 'input' || hit.tag === 'textarea')) {
    const set = await evalScript(ctx, selectors.setInputValueScript(value, clearFirst !== false));
    if (set.ok && normalize(set.value) === normalize(value)) ok = true;
    else ctx.log(`直接赋值未生效（${set.reason || '值不一致'}），改用键盘输入`);
  }
  if (!ok) {
    await evalScript(ctx, selectors.focusHitScript());
    await evalScript(ctx, selectors.selectHitContentsScript());
    await typeText(ctx, value);
  }

  const after = await evalScript(ctx, selectors.hitInfoScript());
  const got = after.editable ? after.text : after.value;
  if (!normalize(got)) {
    // 最后兜底：execCommand
    await evalScript(ctx, selectors.execInsertTextScript(value));
    const retry = await evalScript(ctx, selectors.hitInfoScript());
    const retryText = retry.editable ? retry.text : retry.value;
    if (!normalize(retryText)) throw new StepError(label, `「${label}」填写失败，页面未接收文本`);
  } else if (normalize(got).indexOf(normalize(value).slice(0, 10)) < 0) {
    ctx.log(`警告：「${label}」回读内容与预期不一致（可能被平台截断/过滤）`);
  }
  ctx.log(`已填写「${label}」：${normalize(value).slice(0, 40)}${value.length > 40 ? '…' : ''}`);
  await sleep(300);
  return { ok: true };
}

async function navigate(ctx, url) {
  ctx.log(`打开：${url}`);
  const wc = ctx.view.webContents;
  try {
    await Promise.race([wc.loadURL(url), sleep(60000)]);
  } catch (err) {
    // 站点内部重定向时 loadURL 可能抛 ERR_ABORTED，页面其实已经在加载
    ctx.log(`页面加载提示：${err.message}`);
  }
  const deadline = Date.now() + 60000;
  let settled = 0;
  while (Date.now() < deadline) {
    if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
    try {
      const st = await evalScript(ctx, '({ ready: document.readyState, len: (document.body ? document.body.innerText.length : 0), url: location.href })');
      // 连续两次 complete 即认为页面已稳定：SPA 会在 complete 之后继续渲染，
      // 后续的登录/上传等待会各自轮询元素，不需要在这里用正文长度猜。
      settled = st.ready === 'complete' ? settled + 1 : 0;
      if (settled >= 2) break;
    } catch (err) {
      /* 页面切换中，继续等 */
    }
    await sleep(400);
  }
  await sleep(1200);
}

async function ensureLogin(ctx) {
  const cfg = ctx.platform.loginCheck;
  if (!cfg.selectors.length && !cfg.rejectTexts.length) {
    ctx.log('该平台未配置登录检测，跳过');
    return;
  }
  const check = () => evalScript(ctx, selectors.loginStateScript(cfg.selectors, cfg.urlExcludes, cfg.rejectTexts));
  // 页面可能有重定向瞬间：必须连续两次判定为已登录才算数
  const evaluate = (st) => selectors.judgeLogin(st, cfg);
  let streak = 0;
  let lastState = null;
  for (let i = 0; i < 14; i += 1) {
    if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
    lastState = await check();
    streak = evaluate(lastState) ? streak + 1 : 0;
    if (streak >= 2) {
      ctx.log(lastState.loggedIn ? '登录状态正常' : '检测到上传输入框，判定已登录');
      return;
    }
    await sleep(1200);
  }
  const loginHint = lastState && lastState.rejectHits.length
    ? `页面提示需要登录（${lastState.rejectHits[0]}）`
    : '未检测到登录状态，请在当前页面扫码或账号登录';
  ctx.setStatus('need_login', loginHint);
  const deadline = Date.now() + cfg.timeoutMs;
  streak = 0;
  while (Date.now() < deadline) {
    await sleep(3000);
    if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
    const st = await check();
    streak = evaluate(st) ? streak + 1 : 0;
    if (streak >= 2) {
      ctx.log('已检测到登录，继续执行');
      ctx.setStatus('uploading', '登录成功，准备上传视频…');
      return;
    }
  }
  throw new StepError('login', '等待登录超时，请登录后点「重试」该平台');
}

async function waitFileInput(ctx, candidates, acceptHint, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let marked = { found: false };
  while (Date.now() < deadline) {
    if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
    marked = await evalScript(ctx, selectors.fileInputScript(candidates, acceptHint));
    if (marked.found) return marked;
    await sleep(400);
  }
  return marked;
}

async function waitPageTexts(ctx, texts, timeoutMs) {  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
    try {
      const st = await evalScript(ctx, selectors.textScript(texts));
      if (st && st.hits && st.hits.length) return st.hits;
    } catch (err) {
      /* 页面切换中 */
    }
    await sleep(500);
  }
  return [];
}

async function waitUploadAccepted(ctx, timeoutMs, before) {
  const cfg = ctx.platform.upload;
  const beforeUrl = (before && before.url) || '';
  const beforePending = ((before && before.pending) || []).join('|');
  const beforeEditor = !!(before && before.editorReady);
  const beforeProgress = (before && before.progress) || '';
  const deadline = Date.now() + timeoutMs;
  let last = {};
  while (Date.now() < deadline) {
    if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
    try {
      last = await evalScript(
        ctx,
        selectors.uploadStateScript(cfg.pendingTexts, cfg.doneSelectors, ctx.platform.title.selectors)
      );
    } catch (err) {
      await sleep(800);
      continue;
    }
    const pendingKey = (last.pending || []).join('|');
    let reason = '';
    // 注意：hasFile 只代表 input.files 被写入，并不代表页面已接收，不能单独作为"开始上传"依据
    if (last.progress && last.progress !== beforeProgress) reason = `进度 ${last.progress}%`;
    else if (pendingKey && pendingKey !== beforePending) reason = `上传提示 ${pendingKey}`;
    else if (last.editorReady && !beforeEditor) reason = '编辑区出现';
    else if (last.url && beforeUrl && last.url !== beforeUrl) reason = '页面跳转';
    else if (last.done) reason = `完成标志 ${last.done}`;
    else if (last.videoReady) reason = '视频预览生成';
    if (reason) return { ok: true, state: last, reason };
    await sleep(800);
  }
  return { ok: false, state: last };
}

/** 当前页面地址（不同 view 实现可能抛错，统一兜底） */
function getUrl(ctx) {
  try {
    return ctx.view.webContents.getURL() || '';
  } catch (err) {
    return '';
  }
}

/**
 * 按精确文本点击（tab / 按钮）。
 * 优先点"真正可交互"的元素（button/role=tab/…），并支持跳过已点过的位置。
 * 返回命中信息（含是否成功点到），点不到了返回 null。
 */
async function clickExactText(ctx, text, label, skipRects) {
  const hit = await evalScript(ctx, selectors.pickByTextScript(text, skipRects || [])).catch(() => null);
  if (!hit || !hit.ok) return null;
  await ctx.cdp.clickAt(hit.x, hit.y);
  ctx.log(
    `  已点击「${label || text}」（${hit.tag}${hit.role ? ` role=${hit.role}` : ''}${hit.interactive ? '' : '，非交互元素'} @${Math.round(hit.x)},${Math.round(hit.y)}）`
  );
  await sleep(800);
  return hit;
}

/**
 * 页面是否已经"切到图文"。
 * 这些平台切 tab 不改 URL，只能看 DOM：出现接受图片的 file input，或目标 tab 变选中。
 */
async function isImageEntrySwitched(ctx, text) {
  try {
    const st = await evalScript(ctx, selectors.imageEntryStateScript(text));
    return !!(st && st.switched);
  } catch (err) {
    return false;
  }
}

/**
 * 等待页面稳定（冷加载时 DOM 已经可见，但框架的点击监听还没挂上）。
 * 用 readyState + 连续两次 DOM 规模不变作为判据，而不是死等固定时间。
 */
async function waitPageSettled(ctx, timeoutMs) {
  const end = Date.now() + (timeoutMs || 4000);
  let lastSize = -1;
  let stable = 0;
  while (Date.now() < end) {
    if (ctx.isCancelled()) return;
    let snap = null;
    try {
      snap = await evalScript(
        ctx,
        '(function(){return {ready: document.readyState, size: document.querySelectorAll("*").length};})()'
      );
    } catch (err) {
      await sleep(300);
      continue;
    }
    if (snap && snap.ready === 'complete' && snap.size === lastSize) {
      stable += 1;
      if (stable >= 2) return;
    } else {
      stable = 0;
    }
    lastSize = snap ? snap.size : -1;
    await sleep(300);
  }
}

/**
 * 图文模式：点开图文入口 → 注入图片 → 等编辑表单出现。
 * 与视频模式的差别只在上传这一段，后面的标题/正文/话题完全复用。
 */
/**
 * 从平台配置里取出「图文入口」的首选文案（用于判断 tab 是否选中）。
 */
function primaryOpenLabel(cfg) {
  const btn = ((cfg && cfg.openButtons) || []).find((b) => String(b).startsWith('text='));
  return btn ? String(btn).slice(5) : '';
}

/**
 * 判断当前页面是不是"已经进入图文编辑页、且图片已经就位"。
 *
 * 只看 URL 不够可靠：抖音的 content/post/image 在图片还没传完时也会出现。
 * 因此要求同时满足：
 *  1) URL 表示图文编辑页
 *  2) 页面上出现了正文/描述输入区（说明表单渲染好了）
 *  3) 页面已有图片（"已添加 N 张图片" / 预览图 / 非空的 file input）
 */
async function isAlreadyImageEditor(ctx) {
  const url = getUrl(ctx);
  if (!/post\/image|media_type=image|finderNewLifeCreate/i.test(url)) return false;
  try {
    const st = await evalScript(
      ctx,
      `(function(){
        var text = (document.body ? document.body.innerText : '') || '';
        var hasEditor = !!document.querySelector(
          'input[placeholder*="标题"], input[placeholder*="作品描述"], div[contenteditable="true"], .input-editor'
        );
        var addedMatch = /已添加\\s*\\d+\\s*张/.test(text) || /继续添加/.test(text);
        var hasPreview = !!document.querySelector('img[src^="blob:"], img[src^="data:"]');
        var fileReady = false;
        var inputs = document.querySelectorAll('input[type="file"]');
        for (var i = 0; i < inputs.length; i++) {
          if (inputs[i].files && inputs[i].files.length > 0) fileReady = true;
        }
        return { hasEditor: hasEditor, added: addedMatch, preview: hasPreview, fileReady: fileReady };
      })()`
    );
    if (!st || !st.hasEditor) return false;
    return !!(st.added || st.preview || st.fileReady);
  } catch (err) {
    return false;
  }
}

async function uploadImages(ctx) {
  const cfg = ctx.platform.image || {};
  const images = (ctx.task && ctx.task.images) || [];
  if (!images.length) throw new StepError('image', '没有选择图片');

  const beforeUrl = getUrl(ctx);

  // 有些平台（如抖音）会把上传页直接重定向到图文编辑页（URL 带 media_type=image），
  // 此时页面上根本没有「发布图文」入口，图片也早已装好。这种情况下再去找入口、
  // 找上传框，就只会把成功误判成失败。先判断"是不是已经在图文编辑页"。
  if (await isAlreadyImageEditor(ctx)) {
    ctx.log('  已在图文编辑页，跳过入口点击和图片注入');
    return;
  }

  if (cfg.openButtons && cfg.openButtons.length) {
    // 冷加载时 DOM 已经渲染出"上传图文"几个字，但框架还没把点击监听挂上，
    // 此时点击落在静态文本上毫无反应。先等页面稳定再动手。
    await waitPageSettled(ctx, 4000);

    const primaryLabel = cfg.openButtons
      .filter((b) => b.startsWith('text='))
      .map((b) => b.slice(5))[0] || '';

    // 允许的尝试次数而不是"点一次就算成功"：点完必须验证真的切过去了
    const deadline = Date.now() + 25000;
    let clicked = false;
    let switched = false;
    const triedRects = [];
    let round = 0;

    while (Date.now() < deadline && !switched) {
      if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
      round += 1;

      if (round > 1) {
        // 重试前再确认一次是否其实已经切好了（可能只是响应慢）
        if (await isImageEntrySwitched(ctx, primaryLabel)) {
          switched = true;
          ctx.log(`  重试前检测到已切换图文（第 ${round - 1} 次点击生效）`);
          break;
        }
      }

      let hit = null;
      for (const btn of cfg.openButtons) {
        const label = btn.startsWith('text=') ? btn.slice(5) : '';
        // 优先精确文本点击（会先滚动到视口内再点），避免命中屏幕外的同名文案；
        // 精确匹配不到时再退回候选选择器（支持"容器里包含该文案"的场景）
        if (label) {
          hit = await clickExactText(ctx, label, '图文入口', triedRects);
          if (hit) {
            clicked = true;
            break;
          }
        }
        const cand = await findTarget(ctx, [btn]).catch(() => ({ found: false }));
        if (cand && cand.found) {
          await clickTarget(ctx, [btn], '图文入口', 8000);
          clicked = true;
          hit = { x: NaN, y: NaN };
          break;
        }
      }

      if (!clicked) {
        await sleep(1000);
        continue;
      }

      if (hit && Number.isFinite(hit.x)) triedRects.push({ x: hit.x, y: hit.y });

      // 点击后最多等 5 秒确认是否真的切过去
      const confirmEnd = Date.now() + 5000;
      while (Date.now() < confirmEnd) {
        if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
        if (await isImageEntrySwitched(ctx, primaryLabel)) {
          switched = true;
          break;
        }
        await sleep(400);
      }
      if (!switched) {
        ctx.log(`  第 ${round} 次点击后仍未切到图文，换一个候选元素重试`);
      }
    }

    if (!clicked) ctx.log('  没有找到图文入口按钮，直接尝试查找上传框');
    else if (!switched) ctx.log('  多次点击图文入口均未生效，继续尝试查找上传框');

    // 列表页（如视频号图文管理）点击后会跳到新的编辑页，等 URL 变化
    if (switched || clicked) {
      const navDeadline = Date.now() + 20000;
      let moved = false;
      while (Date.now() < navDeadline) {
        if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
        const url = getUrl(ctx);
        if (url && beforeUrl && url !== beforeUrl) {
          moved = true;
          ctx.log(`  已进入编辑页：${url}`);
          break;
        }
        const hit = await findTarget(ctx, ctx.platform.title.selectors).catch(() => ({ found: false }));
        if (hit && hit.found) {
          moved = true;
          ctx.log('  编辑表单已出现');
          break;
        }
        // 已经切到图文 tab 的平台（抖音/小红书/快手）不会跳转，这里不需要死等
        if (switched) break;
        await sleep(700);
      }
      if (!moved && !switched) ctx.log('  没有检测到页面切换，继续在当前页面查找上传框');
    }
    await sleep(800);
  }

  const deadline = Date.now() + 20000;
  let marked = { found: false };
  while (Date.now() < deadline) {
    if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
    const probe = await evalScript(ctx, selectors.fileInputScript(cfg.input || [], 'image'));
    // 图文模式下页面里常常还留着视频输入框，必须等到真的接受图片的那个
    if (probe && probe.found && (!probe.accept || /image|png|jpg|jpeg|webp/i.test(probe.accept))) {
      marked = probe;
      break;
    }
    await sleep(500);
  }
  if (!marked.found) {
    // 把页面上可见的可点文本打出来，方便校准入口按钮
    const texts = await evalScript(ctx, selectors.clickableTextsScript(24)).catch(() => []);
    if (Array.isArray(texts) && texts.length) {
      ctx.log(`  页面上可点的文本：${texts.join(' / ')}`);
    }
    // 明确指出"是入口没点开"还是"打开了但页面没有上传框"，两者修法完全不同
    const st = await evalScript(ctx, selectors.imageEntryStateScript(primaryOpenLabel(cfg))).catch(() => null);
    if (st && !st.imageInput) {
      throw new StepError(
        'image',
        `没能切换到图文上传（已点击入口但页面没有出现接受图片的上传框，当前只有${st.anyInput ? '视频' : '0 个'}上传框），请点「重试」`
      );
    }
    throw new StepError('image', '找不到图片上传入口');
  }

  if (marked.accept && !/image|png|jpg|jpeg|webp/i.test(marked.accept)) {
    throw new StepError('image', `找到的上传框不接受图片（accept=${marked.accept}）`);
  }

  await ctx.cdp.setFileInputFiles('input[data-dsh-file="1"]', images);
  ctx.log(`已注入 ${images.length} 张图片`);

  const editorAppeared = async (ms) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
      const hit = await findTarget(ctx, ctx.platform.title.selectors).catch(() => ({ found: false }));
      if (hit && hit.found) return true;
      await sleep(500);
    }
    return false;
  };

  /**
   * 图片是否真的被页面接收了。
   * CDP 的 setFileInputFiles 只往隐藏 input 里塞文件，很多站点（如视频号）
   * 的框架要靠 change 事件才更新状态，塞完不确认就会一直等表单出现直到超时。
   */
  const imagesLanded = async () => {
    try {
      const st = await evalScript(
        ctx,
        `(function(){
          var inputs = document.querySelectorAll('input[type="file"]');
          for (var i = 0; i < inputs.length; i++) {
            if (inputs[i].files && inputs[i].files.length > 0) return { ok: true, via: 'files' };
          }
          var text = (document.body ? document.body.innerText : '') || '';
          if (/已添加\\s*\\d+\\s*张/.test(text)) return { ok: true, via: 'text' };
          if (document.querySelector('img[src^="blob:"], img[src^="data:"]')) return { ok: true, via: 'preview' };
          return { ok: false };
        })()`
      );
      return !!(st && st.ok);
    } catch (err) {
      return false;
    }
  };

  if (await editorAppeared(8000)) return;

  // 直接注入没反应，先补发 change 事件（成本最低）
  if (!(await imagesLanded())) {
    ctx.log('  图片未进入页面，补发 change 事件');
    await evalScript(ctx, selectors.triggerFileChangeScript()).catch(() => null);
    await sleep(600);
    if (await editorAppeared(3000)) return;
  }

  // 有些平台（如快手、视频号）图片框是 display:none，且只认「点按钮 → 原生选择框」这条路径
  const btnCandidates = [];
  if (cfg.uploadButton) btnCandidates.push(cfg.uploadButton);
  if (Array.isArray(cfg.uploadButtonFallbacks)) {
    for (const b of cfg.uploadButtonFallbacks) if (b && !btnCandidates.includes(b)) btnCandidates.push(b);
  }
  if (btnCandidates.length) {
    await ctx.cdp.enableFileChooserIntercept();
    for (const btnText of btnCandidates) {
      if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
      // 先确认页面上真有这个按钮，避免 clickExactText 找不到时白等 10 秒文件选择框
      const probe = await evalScript(ctx, selectors.pickByTextScript(btnText, [])).catch(() => null);
      if (!probe || !probe.ok) {
        ctx.log(`  页面上没有「${btnText}」，尝试下一个候选`);
        continue;
      }
      ctx.log(`  直连注入无效，改为点击「${btnText}」走原生选择框`);
      const waiter = ctx.cdp.waitFileChooser(10000);
      const clickedHit = await clickExactText(ctx, btnText, '图片上传');
      if (!clickedHit) {
        await waiter;
        continue;
      }
      const backendNodeId = await waiter;
      if (backendNodeId) {
        await ctx.cdp.setFileInputFilesByBackend(backendNodeId, images);
        ctx.log(`  已通过文件选择框注入 ${images.length} 张图片`);
        if (await editorAppeared(20000)) return;
        break;
      }
      ctx.log('  没有等到文件选择框');
    }
  }

  ctx.log('  仍未响应，再补发 change 事件重试');
  await evalScript(ctx, selectors.triggerFileChangeScript()).catch(() => null);
  if (await editorAppeared(10000)) return;

  throw new StepError('image', '图片注入后编辑表单没有出现（可能上传失败或页面改版）');
}

async function uploadVideo(ctx) {  const cfg = ctx.platform.video;
  // 先拦截系统文件选择框，避免点击平台「上传」按钮时弹出原生对话框卡住流程
  await ctx.cdp.enableFileChooserIntercept();

  if (cfg.readyTexts && cfg.readyTexts.length) {
    const ready = await waitPageTexts(ctx, cfg.readyTexts, 20000);
    if (ready.length) ctx.log(`上传页已就绪：${ready.join('、')}`);
    else ctx.log('未检测到上传页就绪提示，继续尝试注入');
  }

  let marked = await waitFileInput(ctx, cfg.input, cfg.accept, cfg.initialWaitMs || 2500);
  if (!marked.found && cfg.openButton.length) {
    ctx.log('页面上暂时没有上传输入框，尝试点击上传入口');
    await clickSequence(ctx, cfg.openButton, '上传入口');
    marked = await waitFileInput(ctx, cfg.input, cfg.accept, 30000);
  }
  if (!marked.found) {
    throw new StepError('upload', '页面上找不到视频上传输入框，请点「扫描页面」查看诊断', { fileInputCount: 0 });
  }

  // 记录注入前的页面状态，用来判断注入后页面是否真的开始上传
  const probeState = () =>
    evalScript(
      ctx,
      selectors.uploadStateScript(ctx.platform.upload.pendingTexts, ctx.platform.upload.doneSelectors, ctx.platform.title.selectors)
    ).catch(() => ({}));
  let before = await probeState();
  ctx.log(
    `注入前：url=${before.url || '未知'} · 提示=${(before.pending || []).join('|') || '无'} · 编辑区=${
      before.editorReady ? '有' : '无'
    } · 进度=${before.progress || '无'}`
  );

  ctx.log(`找到文件输入框（共 ${marked.count} 个），正在注入视频文件`);
  await ctx.cdp.setFileInputFiles('input[data-dsh-file="1"]', [ctx.videoPath]);

  let accepted = await waitUploadAccepted(ctx, 12000, before);
  if (!accepted.ok) {
    ctx.log('注入后页面没有开始上传，先尝试手动触发一次 change');
    await evalScript(ctx, selectors.triggerFileChangeScript()).catch(() => null);
    accepted = await waitUploadAccepted(ctx, 10000, before);
  }
  if (!accepted.ok) {
    ctx.log('仍无响应，清空输入框后重新注入');
    const again = await evalScript(ctx, selectors.fileInputScript(cfg.input, cfg.accept));
    if (again.found) {
      await evalScript(ctx, selectors.clearFileInputScript()).catch(() => null);
      await sleep(250);
      before = await probeState();
      await ctx.cdp.setFileInputFiles('input[data-dsh-file="1"]', [ctx.videoPath]);
      ctx.log('已重新注入文件，等待页面响应');
      accepted = await waitUploadAccepted(ctx, 15000, before);
    } else {
      ctx.log('重试时找不到上传输入框');
    }
  }
  if (!accepted.ok) {
    const last = accepted.state || {};
    ctx.log(
      `页面仍无反应（提示=${(last.pending || []).join('|') || '无'}，进度=${last.progress || '无'}，编辑区=${
        last.editorReady ? '有' : '无'
      }，url=${last.url || '未知'}）`
    );
    throw new StepError('upload', '注入视频后页面没有开始上传（可能页面尚未就绪），请点「重试」该平台');
  }

  const st = accepted.state || {};
  ctx.log(`已确认开始上传：${accepted.reason || '页面有反应'}`);
  if (st.hasFile) ctx.log(`页面已接收文件：${st.fileNames.join(', ')}`);
  if (st.url) ctx.log(`当前页面：${st.url}`);
}

async function waitUploadComplete(ctx) {
  const cfg = ctx.platform.upload;
  const started = Date.now();
  const deadline = started + cfg.timeoutMs;
  const stallMs = cfg.stallTimeoutMs || 180000;
  let calm = 0;
  let warnedCalm = false;
  let lastLog = 0;
  let lastProgress = '';
  let lastChange = started;
  let lastUrl = '';

  while (Date.now() < deadline) {
    if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
    let st;
    try {
      st = await evalScript(
        ctx,
        selectors.uploadStateScript(cfg.pendingTexts, cfg.doneSelectors, ctx.platform.title.selectors)
      );
    } catch (err) {
      await sleep(1000);
      continue;
    }
    const elapsed = Date.now() - started;

    if (st.url && st.url !== lastUrl) {
      if (lastUrl) ctx.log(`页面已切换：${st.url}`);
      lastUrl = st.url;
      lastChange = Date.now();
    }
    if (st.progress && st.progress !== lastProgress) {
      lastProgress = st.progress;
      lastChange = Date.now();
      ctx.log(`上传进度：${st.progress}%`);
    }
    if (st.done) {
      ctx.log(`检测到上传完成标志：${st.done}`);
      await sleep(1000);
      return st;
    }
    if (st.videoReady && !st.pending.length) {
      ctx.log('检测到视频预览已生成，判定上传完成');
      await sleep(800);
      return st;
    }
    if (!st.pending.length && elapsed > 8000) calm += 1;
    else calm = 0;
    if (calm >= 4) {
      if (!warnedCalm && !st.hasFile && !st.done) {
        warnedCalm = true;
        ctx.log('页面持续没有上传提示，但也没检测到文件接收迹象，按完成处理；请核对视频是否真的上传成功');
      } else {
        ctx.log('页面已无「上传中」提示，判定上传完成（如仍在转码请稍等）');
      }
      await sleep(800);
      return st;
    }
    // 转码/处理提示可能长时间存在，但编辑区已经可用时不应继续死等
    if (st.pending.length && st.editorReady && elapsed > 15000 && Date.now() - lastChange > 30000) {
      ctx.log(`页面仍提示「${st.pending.join('、')}」，但编辑区已可用，继续填写（转码可在发布时继续）`);
      return st;
    }
    if (Date.now() - lastChange > stallMs) {
      throw new StepError(
        'upload',
        `上传 ${Math.round(stallMs / 1000)} 秒没有进展，已停止等待（页面提示：${st.pending.join('、') || '无'}）`
      );
    }
    if (Date.now() - lastLog > 10000) {
      lastLog = Date.now();
      const progressText = st.progress ? `（${st.progress}%）` : '';
      ctx.setStatus('uploading', `视频上传中…已等待 ${Math.round(elapsed / 1000)} 秒${progressText}`);
      ctx.log(
        `等待上传：${Math.round(elapsed / 1000)} 秒${progressText}` +
          (st.pending.length ? `，页面提示「${st.pending[0]}」` : '，页面无上传中提示')
      );
    }
    await sleep(1500);
  }
  throw new StepError('upload', `视频上传超时（${Math.round(cfg.timeoutMs / 60000)} 分钟未完成）`);
}

async function readChips(ctx, candidates) {
  const res = await evalScript(ctx, selectors.tagChipsScript(candidates)).catch(() => null);
  if (!res || !res.ok) return { ok: false, chips: [] };
  return res;
}

async function chipExists(ctx, candidates, tag) {
  const state = await readChips(ctx, candidates);
  return (state.chips || []).some((c) => c.text === tag);
}

/**
 * 在「输入框 + chip」型控件里加一个标签。
 * 平台行为差异很大：有的 Enter 直接提交，有的 Enter 只是收起联想下拉，
 * 所以这里做多级兜底，每一级都用「回读」判断是否真的写进去了。
 */
async function addOneChip(ctx, candidates, tag) {
  const hit = await waitForTarget(ctx, candidates, 10000, '标签输入框');
  // 必须真实点击一次：这类控件的输入框平时是不可交互状态，
  // 只有点击后容器才会切到 active 才吃键盘输入（B站是 .input-container-active）
  if (hit && hit.rect && hit.rect.width >= 2) {
    await ctx.cdp.clickAt(hit.rect.x + hit.rect.width / 2, hit.rect.y + hit.rect.height / 2);
    await sleep(250);
  }
  await evalScript(ctx, selectors.focusHitScript());
  await sleep(150);
  await typeText(ctx, tag);
  await sleep(250);

  // 1) Enter
  await ctx.cdp.pressEnter();
  await sleep(500);
  if (await chipExists(ctx, candidates, tag)) return 'enter';

  // 2) 再按一次 Enter（第一次可能只是收起联想）
  await ctx.cdp.pressEnter();
  await sleep(500);
  if (await chipExists(ctx, candidates, tag)) return 'enter2';

  // 3) 点联想下拉里与标签同名/同前缀的第一条
  for (const probe of [`text==${tag}`, `text=${tag}`]) {
    const sug = await evalScript(ctx, selectors.findScript([probe], {})).catch(() => null);
    if (sug && sug.found && sug.visible && sug.rect && sug.rect.width >= 2) {
      await ctx.cdp.clickAt(sug.rect.x + sug.rect.width / 2, sug.rect.y + sug.rect.height / 2);
      await sleep(600);
      if (await chipExists(ctx, candidates, tag)) return 'suggestion';
    }
  }

  // 4) 补一个空格再回车（部分实现要求分隔符）
  await evalScript(ctx, selectors.focusHitScript());
  await typeText(ctx, ' ');
  await ctx.cdp.pressEnter();
  await sleep(500);
  if (await chipExists(ctx, candidates, tag)) return 'space-enter';

  return '';
}

async function fillChipTags(ctx, candidates, list) {
  const cfg = ctx.platform.tags;
  let state = await readChips(ctx, candidates);
  if (!state.ok) throw new StepError('tags', '找不到标签输入框（chip 模式）');

  if (cfg.replace) {
    const keep = new Set(list);
    const extras = (state.chips || []).filter((c) => !keep.has(c.text)).sort((a, b) => b.x - a.x);
    for (const chip of extras) {
      const rm = await evalScript(ctx, selectors.removeChipScript(chip.text)).catch(() => null);
      if (!rm || !rm.ok) {
        ctx.log(`  未能移除默认标签「${chip.text}」（找不到删除按钮）`);
        continue;
      }
      await ctx.cdp.clickAt(rm.point.x, rm.point.y);
      await sleep(400);
      ctx.log(`  移除平台默认标签：${chip.text}`);
    }
    state = await readChips(ctx, candidates);
  }

  const added = [];
  const missing = [];
  for (const tag of list) {
    if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
    if ((state.chips || []).some((c) => c.text === tag)) {
      ctx.log(`  标签已存在：${tag}`);
      continue;
    }
    const how = await addOneChip(ctx, candidates, tag);
    state = await readChips(ctx, candidates);
    if ((state.chips || []).some((c) => c.text === tag)) {
      added.push(tag);
      ctx.log(`  已添加标签：${tag}${how && how !== 'enter' ? `（经 ${how}）` : ''}`);
    } else {
      missing.push(tag);
      ctx.log(`  ✗ 标签没有写进去：${tag}`);
    }
  }

  return {
    mode: 'chip',
    ok: missing.length === 0,
    verified: true,
    tags: (state.chips || []).map((c) => c.text),
    added,
    missing,
  };
}

async function fillTags(ctx) {
  const { tags } = ctx.platform;
  const list = ctx.effective.tags || [];
  if (!list.length || tags.mode === 'none') {
    if (list.length) ctx.log('该平台不处理话题，已跳过');
    return { mode: 'none', ok: true, tags: [] };
  }
  if (tags.mode === 'inline-hash') {
    const contentCandidates = ctx.platform.content.selectors.length
      ? ctx.platform.content.selectors
      : ctx.platform.title.selectors;
    await waitForTarget(ctx, contentCandidates, 15000, '正文（追加话题）');
    await evalScript(ctx, selectors.caretToEndScript());
    const text = ` ${inlineTags(list, tags.prefix)}`;
    await typeText(ctx, text);
    await sleep(600);
    ctx.log(`已在正文末尾追加话题：${text.trim()}`);
    return { mode: 'inline', ok: true, tags: list };
  }
  const candidates = tags.selectors.length ? tags.selectors : ctx.platform.content.selectors;
  if (tags.openButton && tags.openButton.length) {
    // 例如 YouTube 的话题输入框藏在「显示更多」折叠区里，先展开
    await clickSequence(ctx, tags.openButton, '话题展开');
    await sleep(900);
  }

  if (tags.mode === 'chip') {
    return await fillChipTags(ctx, candidates, list);
  }

  const hit = await waitForTarget(ctx, candidates, 20000, '话题输入框');
  ctx.log(`定位话题输入框：${hit.candidate}`);
  await evalScript(ctx, selectors.focusHitScript());
  if (tags.mode === 'enter-input' || tags.confirm) {
    for (const tag of list) {
      if (ctx.isCancelled()) throw new StepError('cancel', '任务已取消');
      await typeText(ctx, tag);
      await sleep(150);
      await ctx.cdp.pressEnter();
      await sleep(300);
    }
    ctx.log(`已逐个添加话题：${list.join('、')}`);
  } else {
    await typeText(ctx, list.join(', '));
    await sleep(300);
    ctx.log(`已填写话题：${list.join(', ')}`);
  }
  // 这类平台没有可靠的回读方式，标记为未校验
  return { mode: tags.mode, ok: true, verified: false, tags: list };
}

async function setCover(ctx) {
  if (!ctx.coverPath) return;
  // 封面各平台 UI 差异太大，暂不自动设置；保留视频/标题/正文/话题的自动填写
  ctx.log('封面暂未支持自动设置，请在平台上手动选择封面（不影响其它填写）');
}

/**
 * 执行单个平台。
 * @param {object} opts
 * @param {object} opts.view WebContentsView
 * @param {object} opts.platform 平台配置
 * @param {object} opts.task { videoPath, coverPath, title, description, tags }
 * @param {object} [opts.prepared] 已按平台截断好的文案
 * @param {(platformId:string, msg:string)=>void} [opts.onLog]
 * @param {(platformId:string, status:string, message:string)=>void} [opts.onStatus]
 * @param {()=>boolean} [opts.isCancelled]
 */
async function runPlatform(opts) {
  const { view, platform, task } = opts;
  const prepared = opts.prepared || prepareForPlatform(task, platform, { autoTruncate: true });
  const cdp = new Cdp(view.webContents);
  const ctx = {
    view,
    cdp,
    platform,
    task,
    videoPath: task.videoPath,
    coverPath: task.coverPath || '',
    effective: prepared,
    isCancelled: opts.isCancelled || (() => false),
    log: (msg) => opts.onLog && opts.onLog(platform.id, msg),
    setStatus: (status, message) => opts.onStatus && opts.onStatus(platform.id, status, message),
  };

  try {
    ctx.setStatus('opening', '正在打开创作中心…');
    // 图文模式优先用平台单独配置的入口（例如视频号的图文列表页与视频投稿页不同）
    const startUrl = opts.mode === 'image' && platform.image && platform.image.entry
      ? platform.image.entry
      : platform.entry;
    await navigate(ctx, startUrl);
    if (opts.mode === 'image') {
      // 图文入口常常会重定向（未登录会跳 login.html），把实际地址打出来便于排查
      try {
        ctx.log(`  页面地址：${opts.view.webContents.getURL() || '(未知)'}`);
      } catch (err) {
        /* ignore */
      }
    }

    ctx.setStatus('opening', '检查登录状态…');
    await ensureLogin(ctx);

    // YouTube 的「创建」菜单在 Shadow DOM 里点不到，改为拿到 channelId 后直达上传弹窗
    if (opts.mode !== 'image' && platform.uploadEntry) {
      const channelId = await evalScript(ctx, selectors.channelIdScript()).catch(() => '');
      if (channelId) {
        await navigate(ctx, platform.uploadEntry.replace('{channelId}', channelId));
      } else {
        ctx.log('未找到频道 ID，继续使用普通入口');
      }
    }

    if (opts.mode === 'image') {
      ctx.setStatus('uploading', '正在上传图片…');
      await uploadImages(ctx);
    } else {
      ctx.setStatus('uploading', '正在上传视频…');
      await uploadVideo(ctx);
      await waitUploadComplete(ctx);
    }

    if (platform.combineTitleDesc) {
      // 快手这类平台没有独立标题框，标题和正文共用「作品描述」，按 标题\n正文 写入
      const combined = [prepared.title, prepared.description].filter(Boolean).join('\n');
      ctx.setStatus('filling', '正在填写作品描述…');
      await fillField(ctx, platform.title.selectors, combined, '作品描述', platform.title.clearFirst);
    } else {
      ctx.setStatus('filling', '正在填写标题…');
      await fillField(ctx, platform.title.selectors, prepared.title, '标题', platform.title.clearFirst);

      if (prepared.description) {
        if (platform.content.selectors.length) {
          ctx.setStatus('filling', '正在填写简介…');
          await fillField(ctx, platform.content.selectors, prepared.description, '简介', platform.content.clearFirst);
        } else {
          ctx.log('该平台没有独立的简介输入框，简介内容已忽略');
        }
      }
    }

    let tagResult = null;
    if (prepared.tags.length && platform.tags.mode !== 'none') {
      ctx.setStatus('filling', '正在填写话题…');
      try {
        tagResult = await fillTags(ctx);
      } catch (tagErr) {
        ctx.log(`话题填写失败：${tagErr.message}`);
        tagResult = { mode: platform.tags.mode, ok: false, verified: true, tags: [], missing: prepared.tags, error: tagErr.message };
      }
    }

    if (ctx.coverPath) {
      ctx.setStatus('filling', '正在设置封面…');
      try {
        await setCover(ctx);
      } catch (coverErr) {
        ctx.log(`封面设置未完成（不影响发布）：${coverErr.message}`);
      }
    }

    // 话题没写全就不算"填好"，如实上报，交给界面提示人工补
    const tagsOk = !tagResult || tagResult.ok !== false;
    ctx.setStatus(
      'filled',
      tagsOk ? '信息已填好，请切到该平台确认并手动发布' : '部分内容未写入（话题），请手动补后再发布'
    );
    return {
      status: tagsOk ? 'filled' : 'partial',
      warnings: prepared.warnings,
      tags: tagResult,
    };
  } catch (err) {
    if (err instanceof StepError) throw err;
    throw new StepError('unknown', err.message || String(err));
  }
}

module.exports = { runPlatform, StepError, normalize, sleep };
