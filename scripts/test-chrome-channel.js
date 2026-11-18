'use strict';

/**
 * Chrome 通道自测（开发用）：模拟主进程启动 WhatsApp/TikTok 用的 Chrome 通道，
 * 看它能否起来、能否开标签页，并打印每个阶段的耗时与错误。
 *
 * 用法：node scripts/test-chrome-channel.js [youtube|tiktok]
 */

const path = require('node:path');
const ChromeChannel = require('../src/main/chrome-channel');

const target = process.argv[2] || 'youtube';
const userDataDir = path.join(__dirname, '..', 'data');
const started = Date.now();
const log = (msg) => console.log(`[+${((Date.now() - started) / 1000).toFixed(1)}s] ${msg}`);

const channel = new ChromeChannel({ userDataDir, networkMode: 'system', log });

(async () => {
  try {
    log(`userDataDir = ${userDataDir}`);
    log(`profileDir  = ${path.join(userDataDir, 'chrome-profile')}`);
    log('启动通道…');
    await channel.ensureStarted();
    log('通道启动成功');

    log(`创建标签页：${target}`);
    const tab = await channel.createTab(target);
    const url = target === 'tiktok' ? 'https://www.tiktok.com/tiktokstudio/upload' : 'https://studio.youtube.com';
    log(`导航到：${url}`);
    await tab.webContents.loadURL(url).catch((e) => log(`loadURL 失败：${e.message}`));

    await new Promise((r) => setTimeout(r, 10000));
    log(`当前 URL：${tab.webContents.getURL()}`);
    const title = await tab.webContents.executeJavaScript('document.title').catch(() => '');
    log(`页面标题：${title}`);

    // 验证 Cdp 包装层能在 Chrome 标签页上工作（文件选择框拦截是图文上传的关键）
    if (process.argv.includes('--cdp')) {
      const Cdp = require('../src/main/cdp');
      const cdp = new Cdp(tab.webContents);
      try {
        await cdp.enableFileChooserIntercept();
        log('Cdp.enableFileChooserIntercept 成功');
        const backendNodeId = await cdp.waitFileChooser(1500);
        log(`waitFileChooser 返回 backendNodeId=${backendNodeId}`);
      } catch (err) {
        log(`Cdp 失败：${err.message}`);
        process.exitCode = 1;
      }
    }

    // 不关闭，留给人工查看
    log('（保留窗口不关闭，请手动关闭）');
  } catch (err) {
    log(`失败：${err.message}`);
    process.exitCode = 1;
  }
})();
