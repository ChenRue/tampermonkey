# AGENTS.md

本目录是个人 Tampermonkey 用户脚本集合，给 AI 编码助手的约定。

## 目录约定

- `src/`：脚本源码，一个脚本一个文件，直接可安装，无构建流程
- `docs/`：脚本说明、截图与抓包记录
- 不要为脚本引入打包器、TypeScript 编译或依赖管理，保持单文件可粘贴安装

## 脚本约定

- 头部统一指向本仓库：`@namespace` 用 `https://github.com/ChenRue/tampermonkey`，并带 `@homepageURL`、`@supportURL`、`@downloadURL`、`@updateURL`
- 第三方脚本的 `@author`、`@license` 与来源注释保留，派生改动写在文件头注释里
- 新增脚本必须写明 `@match`、`@grant`、`@version`；引用远端词库或接口时同步更新 `@require` 版本号
- 用户可配置项统一走 `GM_getValue` / `GM_setValue`，键名用小写驼峰
- 页面操作优先用 `MutationObserver` 监听变化，不要用固定 `setTimeout` 轮询整个页面
- 调试用的 `console.log` 不留在提交内容里

## 提交约定

- 仓库为独立 GitHub 仓库，README 遵循上层 `AGENTS.md` 的统一模板
- 依赖与构建产物不入库，`.gitignore` 已覆盖 `node_modules`、`dist`、`.DS_Store`
