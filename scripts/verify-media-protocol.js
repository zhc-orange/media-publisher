'use strict';

/**
 * 集成验证：模拟真实播放器对 app-media:// 的请求序列，
 * 确认大文件（moov 在尾部）能拿到元数据所在区间。
 * 用法：node scripts/verify-media-protocol.js "<视频路径>"
 */

const fs = require('node:fs');
const path = require('node:path');
const { planResponse } = require('../src/main/media-protocol');

function mb(n) {
  return (n / 1048576).toFixed(2) + 'MB';
}

function main() {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) {
    console.log('用法: node scripts/verify-media-protocol.js "<视频路径>"');
    process.exit(1);
  }
  const total = fs.statSync(file).size;
  console.log(`文件: ${path.basename(file)} (${mb(total)})`);
  console.log('');

  // 播放器真实会发的请求序列
  const requests = [
    { label: '初始探测', range: 'bytes=0-' },
    { label: '读末尾元数据', range: `bytes=${Math.max(0, total - 65536)}-` },
    { label: 'seek 到中部', range: `bytes=${Math.floor(total / 2)}-${Math.floor(total / 2) + 65535}` },
    { label: '无 Range 全量', range: null },
  ];

  let pass = 0;
  let fail = 0;

  for (const req of requests) {
    const plan = planResponse({ method: 'GET', rangeHeader: req.range, total, mime: 'video/mp4' });
    const cr = plan.headers['Content-Range'] || '(none)';
    const ok = plan.status === 206 || plan.status === 200;
    // 关键断言：返回的区间必须与请求匹配，不能短于请求
    let coversRequest = true;
    if (req.range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.range);
      const wantStart = m[1] === '' ? Math.max(0, total - Number(m[2])) : Number(m[1]);
      const wantEnd = m[2] === '' ? total - 1 : Math.min(Number(m[2]), total - 1);
      coversRequest = plan.start === wantStart && plan.end === wantEnd;
    }
    const good = ok && coversRequest;
    if (good) pass += 1;
    else fail += 1;
    console.log(
      `  ${good ? 'PASS' : 'FAIL'}  ${req.label.padEnd(12)} ${String(plan.status)}  ${cr.padEnd(34)} 给${mb(plan.length)}`
    );
  }

  console.log('');
  console.log(fail === 0 ? `全部通过 (${pass}/${requests.length})` : `失败 ${fail} 项`);
  process.exit(fail === 0 ? 0 : 1);
}

main();
