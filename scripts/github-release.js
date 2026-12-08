'use strict';
/** 用 GitHub API 创建发行版并上传资产（token 从 git credential 取，不落盘） */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const OWNER = 'zhc-orange';
const REPO = 'media-publisher';
const TAG = 'v1.0.1';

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
    /* 非 JSON 响应 */
  }
  if (!res.ok) {
    throw new Error(`${method} ${url} -> ${res.status}: ${text.slice(0, 400)}`);
  }
  return json;
}

const BODY = `## 主要更新

**图文发布模式可用**：抖音（≤35 张）、快手（≤31）、小红书（≤18）、微信视频号（≤9）、TikTok（≤35）。图片可拖拽调整顺序，顺序即发布顺序。

**修复图文入口点击不可靠**：点击「上传图文 / 发布图文」后会校验页面是否真的切换，未生效则换候选元素重试；已在图文编辑页时跳过重复点击，不再把成功误判为失败。

**修复登录状态不自动更新**：扫码登录后左侧栏不再一直停在「需要登录」，页面加载完成或登录成功后自动刷新。

**修复拖拽排序错位与抖动**：调整图片顺序不再出现「1 移到 4 位置」结果错乱，松手不重建 DOM。

**每次任务从干净页面开始**：任务开始前关闭旧标签页，避免上一轮残留状态干扰。

**界面调整**：移除平台卡片的「检测 / 刷新」按钮，扫描入口收敛到设置页的「扫描全部平台」；新增明暗主题、网络代理设置。

## 安装

1. 下载 \`media-publisher-1.0.1-setup.exe\`
2. 双击运行；如提示「未知发布者」，点「更多信息」→「仍要运行」
3. 默认安装目录即可，完成后从桌面快捷方式启动
4. 首次使用需在程序内登录各平台（YouTube / TikTok 会打开独立 Chrome 窗口）

## 说明

- 仅提供 Windows x64 安装版
- 封面暂未自动化，请在平台内手动设置
- 安装包未签名，SmartScreen 提示属正常现象
- 本工具只填写不发布，停在发布前由你手动确认

## 校验和

\`\`\`
SHA256  dbb18a1d33c2df7bd6d58999e2fa11a25e2140f5dc87c65b4e7e77a11eebcd87
\`\`\`
`;

async function main() {
  const token = getToken();

  const exePath = path.join(
    process.env.LOCALAPPDATA,
    'mp-build',
    'dist',
    'media-publisher-1.0.1-setup.exe'
  );
  if (!fs.existsSync(exePath)) throw new Error('installer missing: ' + exePath);
  const sizeMB = (fs.statSync(exePath).size / 1048576).toFixed(2);

  console.log('创建发行版...');
  const release = await api(token, 'POST', `https://api.github.com/repos/${OWNER}/${REPO}/releases`, {
    tag_name: TAG,
    target_commitish: 'main',
    name: TAG,
    body: BODY,
    draft: false,
    prerelease: false,
  });
  console.log('发行版已创建:', release.html_url, 'id=' + release.id);

  console.log(`上传资产 (${sizeMB} MB)...`);
  const name = path.basename(exePath);
  const uploadUrl = `https://uploads.github.com/repos/${OWNER}/${REPO}/releases/${release.id}/assets?name=${encodeURIComponent(name)}`;
  const buf = fs.readFileSync(exePath);
  const asset = await api(token, 'POST', uploadUrl, buf, true, 'application/octet-stream');
  console.log('资产上传完成:', asset.name, asset.size, 'bytes', asset.state);
  console.log(JSON.stringify({ html_url: release.html_url, asset: asset.browser_download_url }));
}

main().catch((e) => {
  console.error('FAILED:', e.message);
  process.exit(1);
});
