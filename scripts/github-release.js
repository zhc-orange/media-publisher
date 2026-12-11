'use strict';
/**
 * 创建 GitHub 发行版并上传构建产物。
 * token 从 git credential 取，不落盘；版本号从命令行参数传，避免每次发版改脚本。
 * 用法：node scripts/github-release.js v1.0.2 [发行说明文件]
 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const OWNER = 'zhc-orange';
const REPO = 'media-publisher';

function getToken() {
  const out = execFileSync('git', ['credential', 'fill'], {
    input: 'protocol=https\nhost=github.com\n\n',
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const m = out.match(/^password=(.+)$/m);
  if (!m) throw new Error('no token from credential helper');
  return m[1].trim();
}

async function api(token, method, url, body, isBinary, contentType) {
  const headers = {
    Authorization: `token ${token}`,
    'User-Agent': 'media-publisher-release-script',
    Accept: 'application/vnd.github+json',
  };
  const opts = { method, headers };
  if (body !== undefined) {
    if (isBinary) {
      headers['Content-Type'] = contentType || 'application/octet-stream';
      opts.body = body;
    } else {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
  }
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status}: ${text.slice(0, 400)}`);
  return json;
}

async function main() {
  const tag = process.argv[2];
  if (!tag) throw new Error('用法: node scripts/github-release.js v1.0.2 [说明文件]');
  const notesFile = process.argv[3];
  const body = notesFile && fs.existsSync(notesFile) ? fs.readFileSync(notesFile, 'utf8') : `${tag} 发版说明见 CHANGELOG.md`;
  const version = tag.replace(/^v/, '');
  const exePath = path.join(process.env.LOCALAPPDATA, 'mp-build', 'dist', `media-publisher-${version}-setup.exe`);
  if (!fs.existsSync(exePath)) throw new Error('installer missing: ' + exePath);

  const token = getToken();
  const sizeMB = (fs.statSync(exePath).size / 1048576).toFixed(2);

  let release = null;
  try {
    release = await api(token, 'GET', `https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${tag}`);
    console.log('发行版已存在，复用:', release.html_url);
  } catch {
    console.log('创建发行版...');
    release = await api(token, 'POST', `https://api.github.com/repos/${OWNER}/${REPO}/releases`, {
      tag_name: tag,
      target_commitish: 'main',
      name: tag,
      body,
      draft: false,
      prerelease: false,
    });
    console.log('已创建:', release.html_url);
  }

  const name = path.basename(exePath);
  const existing = (release.assets || []).find((a) => a.name === name);
  if (existing) {
    console.log('资产已存在，跳过上传:', existing.name);
  } else {
    console.log(`上传资产 (${sizeMB} MB)...`);
    const uploadUrl = `https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`;
    const asset = await api(token, 'POST', uploadUrl, fs.readFileSync(exePath), true, 'application/octet-stream');
    console.log('上传完成:', asset.name, asset.size, 'bytes', asset.state);
  }

  const final = await api(token, 'GET', `https://api.github.com/repos/${OWNER}/${REPO}/releases/tags/${tag}`);
  console.log('\n=== 结果 ===');
  console.log('发行版:', final.html_url);
  for (const a of final.assets) {
    console.log(`  ${a.name} | ${(a.size / 1048576).toFixed(2)} MB | ${a.state}`);
    console.log(`  ${a.browser_download_url}`);
    if (a.digest) console.log(`  digest: ${a.digest}`);
  }
}

main().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
