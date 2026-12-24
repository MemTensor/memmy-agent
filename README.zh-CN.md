# Memmy SideDive 2.0 实验版

[English](https://github.com/MemTensor/memmy-agent/blob/sidedive-experimental/README.md) · **简体中文**　|　[从源码运行](#从源码运行) · [模型与费用](#模型与费用) · [开发与排查](docs/sidedive-mac.md)

在 Mac 上打开 SideDive，用语音或文字告诉 Memmy 你想做什么。它可以在当前画面上圈出目标，也可以替你点击和输入。操作过程中，你可以补充一句、改主意，或随时接手。

![在会议草稿中圈出时间，先改到两点半，再改成三点，最后停下并保留草稿](docs/media/sidedive/voice-zh.gif)

*这段动画用虚构的日历和 SideDive 悬浮栏演示交互。步骤由脚本编排，未调用模型。*

> **实验分支 · macOS 14 及以上 · 建议使用 Apple 芯片 Mac**
>
> [`sidedive-experimental`](https://github.com/MemTensor/memmy-agent/tree/sidedive-experimental) 仅提供源码。`2.0.0` 是内部版本号。常规版 Memmy 见[主分支](https://github.com/MemTensor/memmy-agent/tree/main)。

## 从源码运行

准备 Node.js 22 或更新版本、npm 和带 Swift 6.1 或更新版本的 Xcode 命令行工具。在终端执行以下命令。首次安装需要联网下载依赖，启动时还会编译 Mac 原生组件。

```bash
git clone --single-branch --branch sidedive-experimental https://github.com/MemTensor/memmy-agent.git memmy-sidedive
cd memmy-sidedive
sed 's/^MEMMY_APP_EDITION=intl$/MEMMY_APP_EDITION=cn/' .env.example > .env
npm ci
npm ci --prefix App/memmy-agent
node scripts/internal/mac/side-dive-local.mjs --build
```

下次可以直接双击仓库里的 **启动 Memmy SideDive.command**。这个入口使用独立的开发数据目录。上面的命令选择国内版。要用邮箱登录，把 `.env` 中的 `MEMMY_APP_EDITION` 改为 `intl` 后，重新执行最后一条命令。[开发指南](docs/sidedive-mac.md)列出了目录位置、其他启动方式和常见问题。

### 试试第一条指令

1. 完成 Memmy 引导，登录或配置自定义模型，进入主界面。点左边的 **SideDive**，再选本次要用的模型。装好 Codex 后也需要先进入 Memmy。
2. 查看系统授权范围，再决定是否允许屏幕录制、设备控制和麦克风。无需开启「电脑历史」。点 **打开 SideDive**。
3. 在空白文档里说「帮我输入周五下午两点开会，先别换行」，再说「改成三点」。核对文档中的时间。第一次请用没有个人信息的测试窗口。

![Memmy 主窗口，SideDive 入口位于新任务下方，设置页可以改快捷键、操作速度和模型](docs/media/sidedive/settings-zh.png)

按 **⌥ 空格** 唤起悬浮栏，按 **⌘ D** 切换语音和文字，**连按两次 Esc** 停止任务。已发生的点击或输入不会自动撤销。结束使用时关闭悬浮栏或退出 Memmy。

## 模型与费用

![SideDive 模型选择页，显示本机 Codex、千问 Omni、Memmy 云服务或自定义模型三个选项](docs/media/sidedive/models-zh.png)

| 选择 | 使用条件 | 谁处理请求、怎样计费 |
| --- | --- | --- |
| 本机 Codex | Mac 上有已登录的 Codex，账号能建立 `sd-fast` 实时连接 | 通过本机登录连接 OpenAI，使用对应账号额度。连接检测也可能占用额度 |
| 千问 Omni | 在「使用自定义模型」中填写 Omni 实时模型、服务地址和密钥 | 千问实时模型直接处理画面和语音，按服务商规则计费 |
| Memmy 云服务 | 登录 Memmy，账号有可用积分 | 使用 Memmy 的任务模型和语音服务，按积分规则结算 |
| 自定义兼容模型 | 模型支持图片和流式 Chat Completions，另配或复用实时语音识别 | 语音服务接收声音，模型接收转写文字和相关画面。两项服务各自结算 |

各路径的响应速度、语音理解和操作准确度会有差异。连接失败时，SideDive 会提示你处理当前配置。执行过程中不会自动改用另一个模型。Codex 由用户另行安装，实时连接受客户端版本和账号可用性影响。

## 画面、语音和记忆

屏幕操作在 Mac 上执行。使用时，任务所需的画面、指令、声音或转写文字会发送给所选服务。请先关掉含密码、客户资料或私人消息的窗口，注意其他显示器上能看到的内容。

Memmy 可以在本机保存任务文字、摘要和偏好。记忆加工和检索可能调用已配置的远程服务，相关片段也可能交给当前模型。关闭悬浮栏不会清空本地记忆。[数据范围、清理方式和权限说明](docs/sidedive-mac.md#数据和清理)

## 开发与反馈

多屏操作时，请核对实际收到输入的窗口。网络中断后，上一句可能需要重说。模型可能漏记细节，也可能误点。发送或提交前，请先核对收件人和内容。

- [开发指南](docs/sidedive-mac.md)包含代码位置、测试命令和排查步骤。
- 在[仓库 Issues](https://github.com/MemTensor/memmy-agent/issues) 反馈时，请写明 `SideDive`、提交号、macOS 版本、所选模型、重现步骤和实际结果。请勿公开密钥、登录文件、原始录屏或含私人内容的日志。
- 项目采用 [MIT 许可证](LICENSE)。原生电脑操作组件沿用[上游署名和许可](App/native-computer-use/LICENSE.upstream)。感谢 [open-codex-computer-use](https://github.com/iFurySt/open-codex-computer-use)、[OpenClaw](https://github.com/openclaw/openclaw)、[hermes-agent](https://github.com/NousResearch/hermes-agent)、[nanobot](https://github.com/HKUDS/nanobot) 和[所有贡献者](https://github.com/MemTensor/memmy-agent/graphs/contributors)。
