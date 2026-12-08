'use strict';

/**
 * 标签页管理：
 * - 普通平台：每个平台一个 WebContentsView，叠在主窗口内容区，共用持久化 session。
 * - YouTube / TikTok：走 Chrome 通道（真实 Chrome 窗口 + CDP），避免 Google 判定内嵌浏览器不安全。
 */

const { session, WebContentsView } = require('electron');
const { TAB_BAR_HEIGHT } = require('./constants');

const UA = () =>
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;

class TabManager {
  constructor(win, { onUpdate, chrome } = {}) {
    this.win = win;
    this.onUpdate = typeof onUpdate === 'function' ? onUpdate : () => {};
    this.chrome = chrome || null;
    this.tabs = new Map();
    this.activeId = null;
    this.ses = session.fromPartition('persist:platforms');
    this.ses.setUserAgent(UA());
    this.ses.setPermissionRequestHandler((webContents, permission, callback) => {
      // 平台页面只需要剪贴板/全屏这类常规权限，摄像头、麦克风、定位一律拒绝
      const allow = permission === 'clipboard-read' || permission === 'clipboard-sanitized-write' || permission === 'fullscreen';
      callback(allow);
    });
    const relayout = () => this.layout();
    this.win.on('resize', relayout);
    this.win.on('maximize', relayout);
    this.win.on('unmaximize', relayout);
    this.win.on('enter-full-screen', relayout);
    this.win.on('leave-full-screen', relayout);

    // 扫码登录成功后页面通常不会重新加载（二维码区域被直接替换成用户信息），
    // 只靠 did-finish-load 捕捉不到。这里做低频巡检。
    // 只检查"用户正在看的那个标签页"：扫码必须在该页面完成，隐藏页面不可能在登录，
    // 这样既准确又不会给后台页面增加开销。
    this.loginTimer = setInterval(() => this._pollPendingLogins(), 6000);
    this.loginTimer.unref && this.loginTimer.unref();
  }

  /** 巡检当前显示且仍为"需要登录"的标签页，登录成功后自动改为已登录 */
  async _pollPendingLogins() {
    if (this._polling) return;
    // 没有激活标签页，说明用户在看表单页，此时不会有登录发生
    const activeId = this.activeId;
    if (!activeId) return;

    const entry = this.tabs.get(activeId);
    if (!entry || entry.status !== 'need_login') return;
    const wc = entry.view && entry.view.webContents;
    if (!wc || wc.isDestroyed()) return;
    // 页面还在加载就跳过，等下一次轮询
    try {
      if (wc.isLoading && wc.isLoading()) return;
    } catch (err) {
      /* ignore */
    }

    this._polling = true;
    try {
      await this.refreshLoginStatus(activeId, { threshold: 1, timeoutMs: 2500 });
    } catch (err) {
      /* 巡检失败不影响主流程 */
    } finally {
      this._polling = false;
    }
  }

  bounds() {
    let width = 0;
    let height = 0;
    try {
      const size = this.win.getContentSize();
      width = size[0];
      height = size[1];
    } catch (err) {
      /* 窗口可能已销毁 */
    }
    return { x: 0, y: TAB_BAR_HEIGHT, width: Math.max(0, width), height: Math.max(0, height - TAB_BAR_HEIGHT) };
  }

  list() {
    return Array.from(this.tabs.values()).map((entry) => {
      const wc = entry.view.webContents;
      const destroyed = wc.isDestroyed();
      return {
        id: entry.platform.id,
        name: entry.platform.name,
        status: entry.status,
        message: entry.message,
        engine: entry.engine || 'electron',
        url: destroyed ? '' : wc.getURL(),
        title: destroyed ? '' : wc.getTitle(),
        active: entry.platform.id === this.activeId,
      };
    });
  }

  emitUpdate() {
    this.onUpdate(this.list());
  }

  _trackChromeTab(entry) {
    const wc = entry.view.webContents;
    wc.on('did-navigate', () => this.emitUpdate());
    wc.on('did-finish-load', () => {
      this.emitUpdate();
      // 与 Electron 标签页一致：页面加载完自动复核登录状态
      this.refreshLoginStatus(entry.platform.id).catch(() => {});
    });
    wc.on('page-title-updated', () => this.emitUpdate());
  }

  async ensureChrome(platform) {
    const existing = this.tabs.get(platform.id);
    if (existing && !existing.view.webContents.isDestroyed()) return existing;
    this.tabs.delete(platform.id);
    if (!this.chrome) throw new Error('Chrome 通道未初始化，无法打开该平台');
    const tab = await this.chrome.createTab(platform.id);
    const entry = { platform, view: tab, status: 'idle', message: '', engine: 'chrome' };
    this._trackChromeTab(entry);
    this.tabs.set(platform.id, entry);
    this.emitUpdate();
    return entry;
  }

  ensure(platform) {
    if (platform.engine === 'chrome') return this.ensureChrome(platform);
    return this.ensureElectron(platform);
  }

  ensureElectron(platform) {
    const existing = this.tabs.get(platform.id);
    if (existing && !existing.view.webContents.isDestroyed()) return existing;

    if (existing) {
      try {
        this.win.contentView.removeChildView(existing.view);
      } catch (err) {
        /* ignore */
      }
      this.tabs.delete(platform.id);
    }

    const view = new WebContentsView({
      webPreferences: {
        partition: 'persist:platforms',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    view.setBackgroundColor('#ffffff');
    this.win.contentView.addChildView(view);
    view.setBounds(this.bounds());
    try {
      view.setVisible(false);
    } catch (err) {
      view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    }

    const wc = view.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      // 登录/作者主页等弹窗，直接在同一个标签页里打开，避免丢失自动化上下文
      try {
        wc.loadURL(url);
      } catch (err) {
        /* ignore */
      }
      return { action: 'deny' };
    });
    wc.on('did-navigate', () => this.emitUpdate());
    wc.on('did-navigate-in-page', () => this.emitUpdate());
    wc.on('did-finish-load', () => {
      this.emitUpdate();
      // 用户可能在标签页里扫码/登录，页面一加载完就主动复核一次登录状态，
      // 否则左侧栏会一直停在"需要登录"，直到手动点检测。
      this.refreshLoginStatus(platform.id).catch(() => {});
    });
    wc.on('page-title-updated', () => this.emitUpdate());
    wc.on('render-process-gone', (_event, details) => {
      const entry = this.tabs.get(platform.id);
      if (entry) {
        entry.status = 'failed';
        entry.message = `页面崩溃：${details.reason}`;
      }
      this.emitUpdate();
    });

    const entry = { platform, view, status: 'idle', message: '', engine: 'electron' };
    this.tabs.set(platform.id, entry);
    this.emitUpdate();
    return entry;
  }

  hideView(entry) {
    if (entry.engine === 'chrome') return;
    try {
      entry.view.setVisible(false);
    } catch (err) {
      try {
        entry.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
      } catch (err2) {
        /* ignore */
      }
    }
  }

  async show(platformId) {
    const entry = this.tabs.get(platformId);
    if (!entry) throw new Error(`标签页不存在：${platformId}`);
    if (entry.engine === 'chrome') {
      // 切到 Chrome 窗口时，把内置浏览器标签页收起来，避免它继续盖住主窗口
      for (const [id, other] of this.tabs) {
        if (id !== platformId) this.hideView(other);
      }
      await entry.view.activate();
      this.activeId = platformId;
      this.emitUpdate();
      return entry;
    }
    for (const [id, other] of this.tabs) {
      if (id !== platformId) this.hideView(other);
    }
    entry.view.setBounds(this.bounds());
    try {
      entry.view.setVisible(true);
    } catch (err) {
      entry.view.setBounds(this.bounds());
    }
    this.activeId = platformId;
    try {
      entry.view.webContents.focus();
    } catch (err) {
      /* ignore */
    }
    this.emitUpdate();
    return entry;
  }

  hide() {
    for (const entry of this.tabs.values()) this.hideView(entry);
    this.activeId = null;
    this.emitUpdate();
  }

  async close(platformId) {
    const entry = this.tabs.get(platformId);
    if (!entry) return;
    if (this.activeId === platformId) this.activeId = null;
    if (entry.engine === 'chrome') {
      this.tabs.delete(platformId);
      try {
        await this.chrome.closeTab(platformId);
      } catch (err) {
        /* ignore */
      }
      this.emitUpdate();
      return;
    }
    try {
      this.win.contentView.removeChildView(entry.view);
    } catch (err) {
      /* ignore */
    }
    try {
      entry.view.webContents.close();
    } catch (err) {
      /* ignore */
    }
    this.tabs.delete(platformId);
    this.emitUpdate();
  }

  closeAll() {
    for (const id of Array.from(this.tabs.keys())) {
      this.close(id).catch(() => {});
    }
  }

  /**
   * 关闭全部标签页并等待真正关完。
   * 任务开始前用它重置干净状态：不等待的话，紧随其后的 ensure() 可能
   * 拿到正在关闭的旧 view，或者和关闭动作交错导致标签页状态错乱。
   */
  async closeAllAndWait() {
    const jobs = Array.from(this.tabs.keys()).map((id) => this.close(id).catch(() => {}));
    await Promise.all(jobs);
    this.activeId = null;
    this.emitUpdate();
  }

  setStatus(platformId, status, message) {
    const entry = this.tabs.get(platformId);
    if (!entry) return;
    if (status) entry.status = status;
    if (message !== undefined) entry.message = message;
    this.emitUpdate();
  }

  /**
   * 复核某个平台的登录状态并刷新左侧栏显示。
   *
   * 之前只有在用户手动点「检测」时才会判断登录，导致扫码登录后左侧栏
   * 一直停在"需要登录"。页面每次加载完成都会调用这里自动更新。
   *
   * @param {string} platformId
   * @param {object} [opts] { threshold: 连续命中次数, timeoutMs: 总超时 }
   */
  async refreshLoginStatus(platformId, opts = {}) {
    const entry = this.tabs.get(platformId);
    if (!entry) return null;
    const wc = entry.view.webContents;
    if (!wc || wc.isDestroyed()) return null;

    // 同一次检测可能被 did-finish-load 和巡检同时触发，去重避免重复执行脚本
    if (!this._loginChecks) this._loginChecks = new Map();
    const running = this._loginChecks.get(platformId);
    if (running) return running;

    const job = this._doRefreshLoginStatus(entry, wc, opts).finally(() => {
      this._loginChecks.delete(platformId);
    });
    this._loginChecks.set(platformId, job);
    return job;
  }

  async _doRefreshLoginStatus(entry, wc, opts) {
    const platformId = entry.platform.id;
    const platform = entry.platform;
    const check = platform && platform.loginCheck;
    if (!check || (!check.selectors.length && !check.rejectTexts.length)) return null;

    const selectors = require('./selectors');
    const threshold = Number(opts.threshold || 2);
    const deadline = Date.now() + Number(opts.timeoutMs || 12000);
    let streak = 0;
    let last = null;

    while (Date.now() < deadline) {
      if (wc.isDestroyed()) return null;
      // 页面加载中执行脚本会抛错，这里当作"还没准备好"继续轮询
      const st = await wc
        .executeJavaScript(
          selectors.loginStateScript(check.selectors, check.urlExcludes, check.rejectTexts),
          true
        )
        .catch(() => null);
      if (!st) {
        await new Promise((r) => setTimeout(r, 600));
        continue;
      }
      last = st;
      streak = selectors.judgeLogin(st, check) ? streak + 1 : 0;
      if (streak >= threshold) {
        if (entry.status !== 'idle' || entry.message !== '已登录') {
          this.setStatus(platformId, 'idle', '已登录');
        }
        return { loggedIn: true, url: st.url };
      }
      await new Promise((r) => setTimeout(r, 600));
    }

    // 只在"本来就没在跑任务"时改写，避免把 uploading/filling 冲掉
    const busy = entry.status && !['idle', 'need_login'].includes(entry.status);
    if (!busy && entry.status !== 'need_login') {
      this.setStatus(platformId, 'need_login', '未登录');
    }
    return { loggedIn: false, url: last && last.url };
  }

  layout() {
    const bounds = this.bounds();
    for (const entry of this.tabs.values()) {
      if (entry.engine === 'chrome') continue;
      try {
        entry.view.setBounds(bounds);
      } catch (err) {
        /* ignore */
      }
    }
  }

  /** 停掉登录巡检定时器（窗口关闭时调用，避免进程残留） */
  dispose() {
    if (this.loginTimer) {
      clearInterval(this.loginTimer);
      this.loginTimer = null;
    }
  }
}

module.exports = TabManager;
