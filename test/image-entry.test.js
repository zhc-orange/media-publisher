'use strict';

/**
 * 图文入口判定脚本的行为验证。
 *
 * 注意求值方式：主进程用 webContents.executeJavaScript(script) 执行，
 * 语义是"求值整个脚本、取最后一个表达式的值"。这里用 eval 模拟，
 * 不能用 new Function('return ' + script) —— 那样会被脚本里的分号截断。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const selectors = require('../src/main/selectors');

function el(props) {
  return {
    isConnected: true,
    innerText: props.text || '',
    textContent: props.text || '',
    className: props.className || '',
    shadowRoot: null,
    tagName: (props.tag || 'DIV').toUpperCase(),
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 30 }),
    getAttribute: (name) => {
      if (name === 'accept') return props.accept || '';
      if (name === 'aria-selected') return props.ariaSelected || '';
      return '';
    },
  };
}

/**
 * 跑一次判定脚本。
 * @param {string[]} fileAccepts 页面上所有 file input 的 accept
 * @param {object} [tabProps]    目标 tab 的属性（className / ariaSelected）
 */
function runImageEntryState(fileAccepts, tabProps) {
  const fileInputs = fileAccepts.map((a) => el({ accept: a, tag: 'input' }));
  const tab = el(Object.assign({ text: '上传图文', tag: 'div' }, tabProps || {}));
  const all = fileInputs.concat([tab]);

  const document = {
    querySelectorAll: (sel) => (sel === 'input[type="file"]' ? fileInputs : all),
    body: { innerText: '' },
  };
  const window = { document };

  const script = selectors.imageEntryStateScript('上传图文');
  // eslint-disable-next-line no-eval
  return eval(script);
}

test('页面只有视频上传框时判定为未切换', () => {
  const st = runImageEntryState(['video/*,.mp4,.mov,.mkv']);
  assert.equal(st.imageInput, false);
  assert.equal(st.anyInput, true);
  assert.equal(st.switched, false);
});

test('出现接受图片的输入框时判定为已切换', () => {
  const st = runImageEntryState(['image/*']);
  assert.equal(st.imageInput, true);
  assert.equal(st.switched, true);
});

test('accept 为空时不冒进判定为已切换', () => {
  const st = runImageEntryState(['']);
  assert.equal(st.imageInput, false);
  assert.equal(st.switched, false);
});

test('目标 tab 带 active 类时判定为已切换', () => {
  const st = runImageEntryState(['video/*'], { className: 'tab-item active' });
  assert.equal(st.selected, true);
  assert.equal(st.switched, true);
});

test('目标 tab 的 aria-selected 为 true 时判定为已切换', () => {
  const st = runImageEntryState(['video/*'], { ariaSelected: 'true' });
  assert.equal(st.selected, true);
  assert.equal(st.switched, true);
});

test('页面上完全没有上传框时 anyInput 为 false', () => {
  const st = runImageEntryState([]);
  assert.equal(st.anyInput, false);
  assert.equal(st.imageInput, false);
  assert.equal(st.switched, false);
});
