'use strict';

/**
 * 本地媒体预览协议 app-media://
 * 只允许读取 media-store 里登记过的视频/封面，并支持 Range 请求（视频拖动进度条需要）。
 *
 * 关于大文件：响应体一律用 fs.createReadStream + Readable.toWeb 流式返回，
 * 读多少走多少，不会把整文件读进主进程内存。因此这里**不做人为分片**——
 * 之前按 8MB 截断过响应，导致播放器请求 bytes=0- 时只拿到前 8MB 却收到
 * 「Content-Range: bytes 0-8388607/250212943」，moov 在文件尾部的 MP4
 * 拿不到元数据，大视频就一直无法出画面。小文件因为不到 8MB 从未暴露该问题。
 */

const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const mediaStore = require('./media-store');

const MEDIA_MIME = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.flv': 'video/x-flv',
  '.wmv': 'video/x-ms-wmv',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
};

const PRIVILEGES = [{ scheme: 'app-media', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }];

/**
 * 解析单个字节区间。
 * 返回 {start,end} 表示可满足；{unsatisfiable:true} 表示越界；null 表示无法解析（按无 Range 处理）。
 * 多区间请求（bytes=0-1,5-6）取第一段，播放器实际只会发单段。
 */
function parseRange(range, total) {
  const raw = String(range || '').trim();
  const first = raw.split(',')[0].trim();
  const m = /^bytes=(\d*)-(\d*)$/i.exec(first);
  if (!m) return null;
  const hasStart = m[1] !== '';
  const hasEnd = m[2] !== '';
  if (!hasStart && !hasEnd) return null;
  if (!Number.isFinite(total) || total <= 0) return null;

  let start;
  let end;
  if (!hasStart) {
    // bytes=-500：最后 500 字节
    const suffix = Number(m[2]);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(m[1]);
    end = hasEnd ? Number(m[2]) : total - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (!Number.isFinite(total) || total <= 0) return null;
  if (start < 0) start = 0;
  // 起点已在文件末尾之后：这是「无法满足」而不是「格式错误」，需先判定再收敛 end
  if (start >= total) return { unsatisfiable: true };
  if (end >= total) end = total - 1;
  if (end < start) return null;
  return { start, end };
}

/**
 * 依据请求决定响应计划（纯函数，便于单测）。
 * 返回 {status, start, end, length, headers}；不再对区间做任何截断。
 */
function planResponse({ method, rangeHeader, total, mime }) {
  const base = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };

  if (total <= 0) {
    return { status: 200, start: 0, end: -1, length: 0, headers: { ...base, 'Content-Length': '0' } };
  }

  if (String(method || 'GET').toUpperCase() === 'HEAD') {
    return { status: 200, start: 0, end: total - 1, length: total, headers: { ...base, 'Content-Length': String(total) }, headOnly: true };
  }

  if (!rangeHeader) {
    // 整个文件：仍然流式返回，不会整段读入内存
    return { status: 200, start: 0, end: total - 1, length: total, headers: { ...base, 'Content-Length': String(total) } };
  }

  const parsed = parseRange(rangeHeader, total);
  if (parsed && parsed.unsatisfiable) {
    return {
      status: 416,
      start: 0,
      end: -1,
      length: 0,
      headers: { 'Content-Type': mime, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes */${total}`, 'Cache-Control': 'no-store' },
    };
  }
  if (!parsed) {
    // 语法不认识：按 RFC 允许的方式忽略 Range，返回完整内容（流式）
    return { status: 200, start: 0, end: total - 1, length: total, headers: { ...base, 'Content-Length': String(total) } };
  }

  const { start, end } = parsed;
  return {
    status: 206,
    start,
    end,
    length: end - start + 1,
    headers: {
      ...base,
      'Content-Length': String(end - start + 1),
      'Content-Range': `bytes ${start}-${end}/${total}`,
    },
  };
}

function streamResponse(filePath, start, end, status, headers, headOnly) {
  if (headOnly || status === 416 || end < start) {
    return new Response(status === 416 ? 'range not satisfiable' : null, { status, headers });
  }
  const nodeStream = fs.createReadStream(filePath, { start, end });
  const body = Readable.toWeb(nodeStream);
  return new Response(body, { status, headers });
}

function resolveMediaPath(url) {
  const host = url.hostname;
  if (host === 'image') {
    return mediaStore.getImageByPath(url.searchParams.get('p')) || mediaStore.getImage(url.searchParams.get('i'));
  }
  if (host === 'video') return mediaStore.get('video');
  if (host === 'cover') return mediaStore.get('cover');
  return '';
}

function registerMediaProtocol() {
  // 延迟取 electron，避免纯 Node 环境（单测）加载本模块时出问题
  const { protocol } = require('electron');
  protocol.handle('app-media', async (request) => {
    try {
      const url = new URL(request.url);
      const filePath = resolveMediaPath(url);
      if (!filePath || !fs.existsSync(filePath)) return new Response('not found', { status: 404 });
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) return new Response('not found', { status: 404 });

      const mime = MEDIA_MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      const plan = planResponse({
        method: request.method,
        rangeHeader: request.headers.get('range'),
        total: stat.size,
        mime,
      });
      return streamResponse(filePath, plan.start, plan.end, plan.status, plan.headers, plan.headOnly);
    } catch (err) {
      return new Response(`error: ${err.message}`, { status: 500 });
    }
  });
}

module.exports = { registerMediaProtocol, planResponse, parseRange, resolveMediaPath, PRIVILEGES, MEDIA_MIME };
