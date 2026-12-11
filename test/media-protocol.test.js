'use strict';

/**
 * app-media:// 协议响应计划测试。
 * 重点回归：大文件下 bytes=0- 不能被静默截断（曾导致 moov 在尾部的 MP4 无法预览）。
 */

const test = require('node:test');
const assert = require('node:assert');

const { planResponse, parseRange } = require('../src/main/media-protocol');

const MB = 1024 * 1024;
const BIG = 250212943; // 238.6MB，实测录屏文件大小
const HUGE = 863176704; // 823MB
const SMALL = 343143; // 0.3MB

function plan(total, rangeHeader, method = 'GET') {
  return planResponse({ method, rangeHeader, total, mime: 'video/mp4' });
}

test('大文件 bytes=0- 返回完整区间，不再截断到 8MB', () => {
  const r = plan(BIG, 'bytes=0-');
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.start, 0);
  assert.strictEqual(r.end, BIG - 1, 'end 必须是文件末尾');
  assert.strictEqual(r.length, BIG);
  assert.strictEqual(r.headers['Content-Range'], `bytes 0-${BIG - 1}/${BIG}`);
  assert.strictEqual(r.headers['Content-Length'], String(BIG));
});

test('823MB 文件的 bytes=0- 同样返回完整区间', () => {
  const r = plan(HUGE, 'bytes=0-');
  assert.strictEqual(r.end, HUGE - 1);
  assert.strictEqual(r.length, HUGE);
});

test('尾部 Range（moov 在文件尾的场景）精确返回请求区间', () => {
  const start = BIG - 560940; // 约最后 0.5MB
  const r = plan(BIG, `bytes=${start}-`);
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.start, start);
  assert.strictEqual(r.end, BIG - 1);
  assert.strictEqual(r.length, BIG - start);
  assert.strictEqual(r.headers['Content-Range'], `bytes ${start}-${BIG - 1}/${BIG}`);
});

test('明确的闭区间原样返回，不被改写', () => {
  const r = plan(BIG, 'bytes=0-1');
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.start, 0);
  assert.strictEqual(r.end, 1);
  assert.strictEqual(r.length, 2);
  assert.strictEqual(r.headers['Content-Range'], `bytes 0-1/${BIG}`);
});

test('后缀范围 bytes=-1024 取最后 1024 字节', () => {
  const r = plan(BIG, 'bytes=-1024');
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.end, BIG - 1);
  assert.strictEqual(r.length, 1024);
});

test('无 Range 时返回 200 且覆盖整个文件', () => {
  const r = plan(BIG, null);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.length, BIG);
  assert.strictEqual(r.headers['Content-Length'], String(BIG));
  assert.strictEqual(r.headers['Range' in r.headers ? 'Range' : 'Accept-Ranges'], 'bytes');
});

test('越界起点返回 416 并带 Content-Range 星号', () => {
  const r = plan(BIG, `bytes=${BIG + 10}-`);
  assert.strictEqual(r.status, 416);
  assert.strictEqual(r.headers['Content-Range'], `bytes */${BIG}`);
});

test('end 超过文件长度时收敛到文件末尾', () => {
  const r = plan(SMALL, `bytes=0-${SMALL + 1000}`);
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.end, SMALL - 1);
  assert.strictEqual(r.length, SMALL);
});

test('HEAD 请求只给头，不含正文', () => {
  const r = plan(BIG, null, 'HEAD');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headOnly, true);
  assert.strictEqual(r.headers['Content-Length'], String(BIG));
});

test('空文件返回 200 + 长度 0', () => {
  const r = plan(0, 'bytes=0-');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.length, 0);
  assert.strictEqual(r.headers['Content-Length'], '0');
});

test('多区间请求取第一段（播放器实际只发单段）', () => {
  const r = plan(BIG, 'bytes=0-499,1000-1999');
  assert.strictEqual(r.status, 206);
  assert.strictEqual(r.start, 0);
  assert.strictEqual(r.end, 499);
});

test('无法解析的 Range 按 RFC 忽略，返回完整内容', () => {
  for (const bad of ['bytes=abc', 'items=0-1', 'bytes=', '']) {
    const r = plan(SMALL, bad);
    assert.strictEqual(r.status, 200, `应忽略 ${JSON.stringify(bad)}`);
    assert.strictEqual(r.length, SMALL);
  }
});

test('parseRange 对非法输入返回 null', () => {
  assert.strictEqual(parseRange('bytes=-0', SMALL), null);
  assert.strictEqual(parseRange('nonsense', SMALL), null);
  assert.strictEqual(parseRange('bytes=5-3', SMALL), null);
});

test('parseRange 对越界返回 unsatisfiable', () => {
  assert.deepStrictEqual(parseRange(`bytes=${BIG}-`, BIG), { unsatisfiable: true });
});
