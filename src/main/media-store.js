'use strict';

/**
 * 当前选中的本地媒体文件（视频/封面/图文图片），供自定义协议 app-media:// 读取。
 * 只允许读取这里登记过的路径，渲染层无法借此访问任意文件。
 */

const state = {
  video: '',
  cover: '',
  images: [],
};

const KINDS = ['video', 'cover'];

function set(kind, filePath) {
  if (!KINDS.includes(kind)) throw new Error(`未知媒体类型：${kind}`);
  state[kind] = filePath || '';
  return { ...state };
}

function get(kind) {
  return state[kind] || '';
}

/** 图文模式：登记当前图片列表（顺序即发布顺序） */
function setImages(list) {
  state.images = Array.isArray(list) ? list.filter((item) => typeof item === 'string' && item) : [];
  return state.images.slice();
}

/** 取第 index 张图片的绝对路径（越界返回空串） */
function getImage(index) {
  const i = Number(index);
  if (!Number.isInteger(i) || i < 0 || i >= state.images.length) return '';
  return state.images[i];
}

/**
 * 按路径取图片。
 * 渲染层用路径作为缩略图 URL 的稳定键（顺序变化时 URL 不变，可直接复用位图），
 * 这里只允许返回已登记过的路径，避免变成任意文件读取。
 */
function getImageByPath(filePath) {
  const p = String(filePath || '');
  if (!p) return '';
  return state.images.indexOf(p) >= 0 ? p : '';
}

module.exports = { set, get, setImages, getImage, getImageByPath, state };
