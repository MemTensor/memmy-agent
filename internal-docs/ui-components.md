# 用户文档中的应用示例

仓库根目录的 `docs/` 只保留 `cn/`、`en/` 和 `assets/`。中英文页面分别放在对应语言目录，图片、视频、封面和下载示例统一放在 `docs/assets/`。研发说明和测试记录放在 `internal-docs/`。

交互组件由 Memmy-Web 的 `src/mdx-components.tsx` 注册。Teach Mode 页面直接使用 `<TeachModeVideo />`、`<TeachModePermissions />` 和 `<TeachModeControls />`，源码和样式在官网的 `src/components/docs/teach-mode/` 下。

## 历史应用示例

| 组件 | 用途 |
| --- | --- |
| `<MemmyWorkflowDemo scenario="file|history|handoff" />` | 三条核心教程的材料、请求与结果示例 |
| `<MemmyComposerDemo />` | 输入任务、添加示例附件、切换示例模型 |
| `<MemmySetupMode />` | 展示桌面前端当前欢迎页的实际截图 |
| `<MemmyMemoryPermission />` | 按桌面端源码展示首次授权弹窗截面 |
| `<MemmyMemoryDemo />` | 搜索、筛选和查看示例记忆 |
| `<MemmyHistoryDemo />` | 演示电脑历史记录开关与摘要时间线 |
| `<MemmySourceDemo />` | 演示同步与 Agent 接入状态 |

交互组件会标明示意状态；需要重复操作的示例提供重置按钮。不要在 MDX 中缩放组件或覆盖它们的字号。组件只使用本地状态，不连接真实模型、账户、历史或接入配置。

## 本地预览

在 Memmy-Web 仓库运行 `pnpm sync:docs`，再运行 `pnpm dev`。同步脚本会补入官网维护的中英文更新日志和导航，并发布下载示例、视频和封面。预览指定分支时，用 `DOCS_REPO_URL` 和 `DOCS_REPO_BRANCH` 指定文档仓库和已提交的分支。
