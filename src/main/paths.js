'use strict';

/**
 * 运行期目录：诊断、日志、历史、设置（各平台登录态由 Electron 自己管理在 userData 下）。
 * 说明：程序不保存任何截图。
 *
 * 健壮性：目标目录可能因为系统策略 / 权限问题而无法创建（EPERM / EACCES / 0x5）。
 * 这种情况下退回到系统临时目录，并且把原因记下来，而不是让整个程序崩掉。
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { app } = require('electron');

function buildLayout(base) {
  return {
    base,
    diagnostics: path.join(base, 'diagnostics'),
    logs: path.join(base, 'logs'),
    tasksFile: path.join(base, 'tasks.json'),
    settingsFile: path.join(base, 'settings.json'),
  };
}

function ensureDirs(base) {
  const dirs = buildLayout(base);
  for (const key of ['diagnostics', 'logs']) {
    fs.mkdirSync(dirs[key], { recursive: true });
  }
  return dirs;
}

let cached = null;
let fallbackReason = '';

/**
 * 依次尝试：首选目录 → 临时目录。
 * 返回 { dirs, fallback: boolean, reason }
 */
function resolveDirs() {
  const preferred = app.getPath('userData');
  const candidates = [preferred, path.join(os.tmpdir(), 'MediaPublisher')];
  const errors = [];

  for (const base of candidates) {
    try {
      const dirs = ensureDirs(base);
      return { dirs, fallback: base !== preferred, reason: errors.join('; ') };
    } catch (err) {
      errors.push(`${base}: ${err.code || err.message}`);
    }
  }

  // 两个位置都不可写：至少把结构返回出去，让上层能给出可读的错误
  throw new Error(`无法创建数据目录（已尝试 ${candidates.join(' 和 ')}）：${errors.join('; ')}`);
}

function getDirs() {
  if (cached) return cached;
  const res = resolveDirs();
  cached = res.dirs;
  cached.fallback = res.fallback;
  cached.fallbackReason = res.reason;
  if (res.fallback) fallbackReason = res.reason;
  return cached;
}

function getFallbackReason() {
  return fallbackReason;
}

module.exports = { getDirs, ensureDirs, getFallbackReason };
