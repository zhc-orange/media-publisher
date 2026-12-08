'use strict';

/**
 * 登录状态自动刷新（左侧栏"需要登录"能否自动变"已登录"）的行为验证。
 *
 * 用最小 stub 复现 TabManager 的判定路径，不需要真的启动 Electron：
 * refreshLoginStatus / _pollPendingLogins 的核心规则都可在这里断言。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const selectors = require('../src/main/selectors');

const DOUYIN_CHECK = {
  selectors: ['[class*="avatar"]'],
  rejectTexts: ['扫码登录'],
  urlExcludes: '/login',
};

/** 构造一个假的 webContents，按给定序列返回登录检测结果 */
function fakeWebContents(states) {
  let i = 0;
  return {
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
    isLoading() {
      return false;
    },
    async executeJavaScript() {
      const st = states[Math.min(i, states.length - 1)];
      i += 1;
      if (st instanceof Error) throw st;
      return st;
    },
  };
}

/**
 * 与 TabManager.refreshLoginStatus 相同的判定流程（连续 N 次命中才算已登录）。
 * 抽出来单测，避免为了跑测试而实例化整个 Electron 窗口。
 */
async function refreshLogin(wc, check, { threshold = 2, attempts = 6 } = {}) {
  let streak = 0;
  let last = null;
  for (let n = 0; n < attempts; n += 1) {
    const st = await wc.executeJavaScript().catch(() => null);
    if (!st) continue;
    last = st;
    streak = selectors.judgeLogin(st, check) ? streak + 1 : 0;
    if (streak >= threshold) return { loggedIn: true, url: st.url };
  }
  return { loggedIn: false, url: last && last.url };
}

test('扫码登录完成后，连续命中即可自动判定为已登录', async () => {
  const wc = fakeWebContents([
    { url: 'https://creator.douyin.com/x', loggedIn: true, rejectHits: [], hasFileInput: false, excluded: false },
  ]);
  const res = await refreshLogin(wc, DOUYIN_CHECK);
  assert.equal(res.loggedIn, true, '登录成功后左侧栏应自动变成已登录');
});

test('单次命中不算数，避免跳转瞬间误判', async () => {
  // 第一次命中、第二次未命中：不应判定已登录
  const wc = fakeWebContents([
    { url: 'https://creator.douyin.com/x', loggedIn: true, rejectHits: [], hasFileInput: false, excluded: false },
    { url: 'https://creator.douyin.com/login', loggedIn: false, rejectHits: ['扫码登录'], hasFileInput: false, excluded: false },
  ]);
  const res = await refreshLogin(wc, DOUYIN_CHECK);
  assert.equal(res.loggedIn, false);
});

test('还在登录页时保持需要登录', async () => {
  const wc = fakeWebContents([
    { url: 'https://creator.douyin.com/login', loggedIn: false, rejectHits: ['扫码登录'], hasFileInput: false, excluded: false },
  ]);
  const res = await refreshLogin(wc, DOUYIN_CHECK);
  assert.equal(res.loggedIn, false);
});

test('页面脚本抛错时按未登录处理而不是崩溃', async () => {
  const wc = fakeWebContents([new Error('页面正在跳转')]);
  const res = await refreshLogin(wc, DOUYIN_CHECK);
  assert.equal(res.loggedIn, false);
});

test('byUrl 类型（视频号）只要不在登录页且无登录文案即视为已登录', async () => {
  const wechat = { selectors: [], rejectTexts: ['扫码登录'], urlExcludes: '/login', byUrl: true };
  const wc = fakeWebContents([
    { url: 'https://channels.weixin.qq.com/platform/post/create', loggedIn: false, rejectHits: [], hasFileInput: false, excluded: false },
  ]);
  const res = await refreshLogin(wc, wechat);
  assert.equal(res.loggedIn, true);
});

test('快手的头像选择器命中即视为已登录', async () => {
  const kuaishou = { selectors: ['[class*="avatar"]'], rejectTexts: ['立即登录'], urlExcludes: '/login' };
  const wc = fakeWebContents([
    { url: 'https://cp.kuaishou.com/x', loggedIn: true, rejectHits: [], hasFileInput: false, excluded: false },
  ]);
  const res = await refreshLogin(wc, kuaishou);
  assert.equal(res.loggedIn, true);
});
