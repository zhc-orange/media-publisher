'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const Runner = require('../src/main/runner');
const { resolveCopy } = Runner;

const youtube = { id: 'youtube' };
const tiktok = { id: 'tiktok' };
const bilibili = { id: 'bilibili' };

const task = {
  title: '室内攀岩',
  description: '中文简介',
  tags: ['室内攀岩'],
  // 历史任务里可能残留的英文字段，必须被完全忽略
  titleEn: 'Indoor Climbing',
  descriptionEn: 'English description',
  tagsEn: ['climbing', 'bouldering'],
};

test('所有平台统一使用中文文案（YouTube / TikTok 不再优先英文）', () => {
  for (const platform of [youtube, tiktok, bilibili]) {
    const c = resolveCopy(task, platform);
    assert.equal(c.title, '室内攀岩', `${platform.id} 标题应为中文`);
    assert.equal(c.desc, '中文简介', `${platform.id} 正文应为中文`);
    assert.deepEqual(c.tags, ['室内攀岩'], `${platform.id} 话题应为中文`);
  }
});

test('不再返回 language 相关字段', () => {
  const c = resolveCopy(task, youtube);
  assert.equal(c.usedLanguage, undefined);
  assert.equal(c.fallbackFields, undefined);
  assert.deepEqual(Object.keys(c).sort(), ['desc', 'tags', 'title']);
});

test('只有中文文案时行为不变', () => {
  const onlyZh = { title: '标题', description: '简介', tags: ['a'] };
  const c = resolveCopy(onlyZh, youtube);
  assert.equal(c.title, '标题');
  assert.equal(c.desc, '简介');
  assert.deepEqual(c.tags, ['a']);
});

test('英文字段缺失也不影响中文文案', () => {
  const noEn = { title: '标题', description: '简介', tags: ['a'] };
  const c = resolveCopy(noEn, tiktok);
  assert.equal(c.title, '标题');
  assert.equal(c.desc, '简介');
  assert.deepEqual(c.tags, ['a']);
});
