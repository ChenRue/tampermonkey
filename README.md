# Tampermonkey 脚本集（Tampermonkey Userscripts）

> 个人 Tampermonkey 用户脚本集：GitHub 中文增强与页面元素样式导出。

仓库只存放可直接安装的单文件用户脚本，不含构建流程。脚本头部统一指向本仓库，`@downloadURL` / `@updateURL` 指向 `main` 分支的原始文件，Tampermonkey 可直接检查更新。

中文化所需的词库已快照到本仓库 `dictionary/`，`@require` 不再依赖 `greasyfork.org`，只依赖 `raw.githubusercontent.com`。

---

## 功能特性

- 单文件脚本，放在 `src/`，每个脚本自带 `==UserScript==` 元信息
- 头部统一：`@namespace` 为 `https://github.com/ChenRue/tampermonkey`，附带 `@homepageURL` / `@supportURL` / `@updateURL`
- 第三方来源脚本保留原作者、原始许可与来源注释，派生改动在文件内注明
- 中文化脚本在远端词库之上叠加本地补充词库，覆盖上游未收录的新版 React 页面文案

---

## 环境要求

- 浏览器扩展 [Tampermonkey](https://www.tampermonkey.net/)（Chrome / Edge / Safari 均可）
- 中文化脚本的 `@require` 指向 jsDelivr 上的本仓库词库快照，首次安装与更新词库时需要能访问 `cdn.jsdelivr.net`；安装后词库由 Tampermonkey 缓存，日常浏览不再请求网络
- `raw.githubusercontent.com` 在部分网络下拉取 2 MB 级文件会超时，因此大文件走 jsDelivr，脚本自身的 `@downloadURL` / `@updateURL` 仍用 raw

---

## 项目结构

```text
tampermonkey/
├── src/
│   ├── github-zh-fast-download.js     # GitHub 中文增强 - 高速下载（中文化 + 下载加速合并版）
│   └── shift-f-pick-element-style.js  # Cmd+Shift+F 拾取元素并导出 HTML/CSS 样式
├── dictionary/
│   └── github-chinese-locals.js       # GitHub 中文化词库快照（来源 maboloshi/github-chinese）
├── Reference/                         # 脚本参考稿，不纳入仓库
├── docs/                              # 脚本说明与截图
├── AGENTS.md                          # AI 代理开发约定
└── README.md
```

---

## 核心实现逻辑

### `src/github-zh-fast-download.js` — GitHub 中文增强 - 高速下载

- 由两份 GPL-3.0 脚本合并：界面中文化（maboloshi/github-chinese）+ 高速下载入口（XIU2/UserScript），两个 IIFE 各自独立作用域
- 中文化依赖 `@require` 词库，词库已快照到 `dictionary/github-chinese-locals.js`（上游 `v1.9.2.4-2026-11-10`），按页面类型取规则：`traverseNode()` 遍历文本节点、`transBySelector()` 处理选择器级翻译、`watchUpdate()` 监听 DOM 变化
- 新版 React 仓库页不再输出 `analytics-location`，`document.body.className` 也是空字符串，`getPage()` 会判定失败，因此新增按 `location.pathname` 兜底识别仓库页（排除 `settings` / `orgs` / `marketplace` 等保留首段），优先匹配 `repository/<子页>` 词库 key
- 上游词库被忽略规则挡住的节点，由本地补充词库 `LOCAL_TRANSLATIONS` / `LOCAL_PATTERNS` 与独立通道 `translateLocalSurface()` 处理，覆盖文件区工具栏、About 侧栏、发布与包等文案
- 中文化跳过高速下载注入的按钮（`.XIU2-*`、`.fileDownLink`），避免二次翻译
- 高速下载把加速源拼到 Git Clone/SSH、Release、Raw、Code(ZIP) 入口，源列表可在脚本内增删

### `src/shift-f-pick-element-style.js` — Cmd+Shift+F 拾取元素下载样式

- `Cmd+Shift+F` 冻结页面：暂停 CSS/WAAPI/transition/SMIL 与音视频，拦截 `rAF`，DOM 改动暂存、解冻时补放，保证 hover 菜单、canvas、shadow DOM 保持原样
- 点击套用固定模板打包成完整 `.html` 文档下载；`Shift+点击` 锁定元素后用方向键在父级/子级/同级间导航，`Enter` 导出
- 导出内容含命中样式（带 `:hover` / `::before` 等伪类）、被引用的 `@keyframes` / `@font-face` / `@property`，递归处理 `@layer` / `@import` / `@container` / `@scope` 与 CSS 嵌套
- 跨域样式表用 `fetch` 抓取 CSS 文本，抓不到才退回计算值；URL 全量绝对化，CSS 变量提升到 `:root`

---

## 模块与接口说明

| 文件 | 作用 |
| --- | --- |
| `src/github-zh-fast-download.js` | GitHub 界面中文化 + 下载加速入口，注册 `GM_registerMenuCommand` 菜单 |
| `src/shift-f-pick-element-style.js` | 元素选取、样式采集与 HTML 导出，暴露 `window.__lastPickElement` |
| `dictionary/github-chinese-locals.js` | 中文化词库快照，被 `@require` 引用，替换即可换词库版本 |
| `docs/` | 脚本的使用说明、截图与抓包记录 |

头部关键字段：

| 字段 | 说明 |
| --- | --- |
| `@match` | 生效站点；中文化限定 GitHub 域名，拾取脚本为 `*://*/*` |
| `@require` | 远端词库地址，版本号需与上游一致 |
| `@grant` | 使用的 GM API，`@grant` 启用后脚本运行在沙箱 |
| `@updateURL` / `@downloadURL` | 指向本仓库 `main` 分支原始文件，改名或换分支需同步修改 |
| `@namespace` + `@name` | 决定脚本身份；改动 `@namespace` 会被 Tampermonkey 当作新脚本 |

---

## 如何启动

无需构建，安装即用：

1. 浏览器安装 Tampermonkey 扩展
2. 选择一种安装方式：
   - Tampermonkey 面板「实用工具 → Install from URL」，填 `https://raw.githubusercontent.com/ChenRue/tampermonkey/main/src/<脚本名>.js`
   - 或把 `src/` 下文件内容粘贴到面板新建脚本，`Ctrl/Cmd + S` 保存
   - 或在本地起 `python3 -m http.server` 提供 `.user.js` 文件，再用浏览器打开该地址
   - 注意：直接在浏览器打开 raw 链接只会显示源码（`Content-Type: text/plain`），不会触发安装
3. 打开目标站点验证：GitHub 界面变中文、文件行出现加速下载入口、`Cmd+Shift+F` 出现拾取浮层

---

## 如何关闭

在 Tampermonkey 管理面板关闭对应脚本的开关，或直接删除。同一仓库装了多个版本时只保留一条，其余删除，否则会重复注入。

---

## 常见问题

**Q：装了中文化脚本，只有顶部导航变成中文？**

- 说明 `getPage()` 返回 `false`，整套翻译规则未启用，只剩导航翻译在跑
- 确认脚本版本已包含按 `location.pathname` 兜底识别仓库页的逻辑；旧版需要手动补

**Q：`@require` 词库加载失败怎么办？**

- 首次安装或更新词库时需要访问 `cdn.jsdelivr.net`，被拦截时界面完全不翻译
- 已装脚本用的是 Tampermonkey 缓存的词库副本，断网时仍可继续工作
- 需要完全离线安装时，把 `dictionary/github-chinese-locals.js` 下载到本地，在 Tampermonkey 面板里手动改 `@require` 为本地路径

**Q：词库怎么升级？**

- 从上游 `maboloshi/github-chinese` 取新的 locals 文件，覆盖 `dictionary/github-chinese-locals.js`
- 同时把 `src/github-zh-fast-download.js` 的 `@version` 加一，否则 Tampermonkey 不会重新拉取 `@require`
- jsDelivr 对分支地址有缓存，推送后若仍是旧词库，先访问 `https://purge.jsdelivr.net/gh/ChenRue/tampermonkey@main/dictionary/github-chinese-locals.js` 刷新缓存

**Q：`Cmd+Shift+F` 导出后样式丢失？**

- 跨域样式表需要 CDN 返回 `Access-Control-Allow-Origin`，否则退回计算值兜底，伪类规则会缺失
- 需要抓文本时启用脚本内注释掉的 `@grant GM_xmlhttpRequest` 与 `@connect *`，此时脚本运行在沙箱，`window.__lastPickElement` 挂在沙箱 window 上

**Q：为什么脚本头部为什么要带自己的仓库地址？**

- `@downloadURL` / `@updateURL` 指向本仓库，避免上游更新覆盖本地合并与适配的改动；代价是上游新词库不会自动跟进，需手动同步 `@require` 版本号

---

## 声明

- `src/github-zh-fast-download.js` 源于沙漠之子（maboloshi/github-chinese）与 X.I.U（XIU2/UserScript），两者均为 GPL-3.0，合并与适配部分同样遵循 GPL-3.0
- `dictionary/github-chinese-locals.js` 为 `maboloshi/github-chinese` 词库快照，版权归楼教主（52cik）与沙漠之子所有，遵循 GPL-3.0，本仓库仅原样留存
- `src/shift-f-pick-element-style.js` 为本仓库自有脚本
- 仓库不含构建产物，`Reference/` 仅作本地参考，不纳入版本管理
- 使用前请自行确认目标网站的服务条款
