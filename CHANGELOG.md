# Changelog

## [Unreleased] — 2026-12-03

### 变更：下线「YouTube / TikTok 英文文案优先」
- 移除表单里的「英文文案」区（英文标题 / 正文 / 标签），以及草稿中对应的 `titleEn` / `descriptionEn` / `tagsEn`。
- 平台配置不再支持 `language` 字段；`resolveCopy` 统一返回表单里的中文标题 / 正文 / 话题。
- 任务结果不再返回 `usedLanguage` / `fallbackFields`。
- 影响：YouTube、TikTok 原先"有英文用英文、缺字段回落中文"的行为取消，现在与其他平台一致，直接用中文文案。

## [Unreleased] — 2026-11-18

### 新增：图文发布模式（引擎部分）
- 新增 `mode: 'image'`：切图文入口 → 注入多图 → 等到编辑器 → 填标题/正文/话题，仍然不发布。
- 实测通过：**小红书**（点「上传图文」，多图直连注入）、**抖音**（点「发布图文」）、
  **快手**（图片框 display:none，走「上传图片」按钮 + 原生选择框注入）。
- 配置新增 `image` 段（entry / openButtons / input / uploadButton / maxImages / maxFileMB）；
  没配该段的平台会被明确拒绝："暂不支持图文发布"。
- 修掉两个通用问题：
  - 文件框打分不区分用途 → 图文模式会误命中视频输入框（现按 acceptHint 区分）；
  - `clickSequence` 点 tab 不可靠 → 新增 `pickByText` 精确文本点击（要求文本相等且在视口内）。
- 新增 `scripts/probe-web.js`（页面结构探测）与 `scripts/verify-engine.js`（不启动 GUI 直接验证引擎）。

## [Unreleased] — 2026-11-17

### 修复
- **B 站标签注入失败**：新增 `chip` 话题模式，逐个标签「输入 → 回车 → 回读校验」，
  失败时依次尝试二次回车、点联想下拉首条、补空格再回车；平台自带的默认标签可自动清掉。
- **"假成功"**：话题写入不再无条件返回成功。写入失败会标记平台为 `partial`，
  并在结果里给出 `missingTags`，界面提示"请手动补全"。
- 标签删除改为优先点 chip 内的删除元素（`svg` / `class*=close`），找不到才退回坐标兜底。

### 新增
- **中英双文案**：勾选 YouTube / TikTok 时表单出现英文文案区（标题 / 简述 / 话题）。
  这两个平台优先用英文，**某个字段留空则单独回落中文**，不会整条空着发出去；
  其他平台始终使用中文文案。结果里会带 `usedLanguage` 与 `fallbackFields`。
- **单平台退出登录**：平台行新增「退出」，只清本程序该平台的 Cookie 与站点存储，
  不影响用户日常浏览器；内置浏览器走会话清理，Chrome 通道走 CDP 删 Cookie。
- **取消后的清晰反馈**：任务取消时提示"已填好 N 个（页面保留，可手动发布）/ M 个未开始"。
- `partial`（部分完成）状态：橙色标识，历史与进度条同步展示，可一键重试。

### 内部
- 新增页面脚本 `tagChipsScript` / `removeChipScript`（读取标签行、精确删除单个标签）。
- 新增 `src/main/logout.js`（域名归并 + Cookie/存储清理），补充单元测试。
