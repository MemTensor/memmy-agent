# SideDive 实验版更新

[中文首页](../README.zh-CN.md) · [English](sidedive-builds.md) · [使用指南](sidedive-mac.md) · [问题反馈](sidedive-contributing.zh-CN.md#反馈问题)

目前可以[从实验分支运行源码](../README.zh-CN.md#从源码运行)。本页只列出已开放的获取方式。Memmy 正式版下载页和仓库的 Latest Release 用于正式版。

## 从源码更新

先退出开发版。如果修改过源码，请先提交或另行保存自己的改动。在原项目目录确认分支为 `sidedive-experimental`，工作区没有未保存的修改。

```bash
git status --short --branch
git branch --show-current
```

确认以上条件后执行下面的命令。若 Git 提示分支已经分叉，请保留本地提交，先解决分叉，或按[首次启动](sidedive-mac.md#第一次启动)在新目录重新构建。

```bash
git pull --ff-only origin sidedive-experimental
npm ci
npm ci --prefix App/memmy-agent
node scripts/internal/mac/side-dive-local.mjs --build
```

查看当前源码版本可运行 `git rev-parse --short HEAD`。开发版和应用程序目录内的 Memmy 分开存放数据，详见[数据和清理](sidedive-mac.md#数据和清理)。

## 使用 Mac 体验包时

如果「关于」显示「查看实验版更新」，该构建使用手动换包。这里会列明已开放的构建、校验值和已知限制。只有源码更新时，无需替换已安装的程序。旧构建可能仍显示正式版更新提示，请先核对来源和版本。

1. **替换前**　用 ⌘ Q 完全退出 Memmy。将当前应用和对应的本机数据一起备份到安全位置，确认备份可用。实验版与同名应用可能共用数据。未完成备份时请先保留现有安装。
2. **换包时**　按构建号和文件校验值确认下载的是预期版本。打开 DMG，将 Memmy 拖入「应用程序」并替换同名应用。重新打开后检查账号、模型配置、数据和权限。
3. **需要恢复时**　退出程序，先另存试用期间产生的新数据。使用同一次备份恢复原应用及对应数据。如果没有配套备份或文件不完整，请保留现状并[联系项目组](mailto:memmy@memtensor.cn)。直接换回旧程序无法保证旧程序能读取新数据。
