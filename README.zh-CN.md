<p align="center"><img src="docs/media/sidedive/sidedive-zh.png" width="1120" alt="SideDive · Memmy 2.0 实验版 · macOS 14 及以上"></p>

<p align="center"><strong>简体中文</strong> · <a href="README.md">English</a> · <a href="https://memmy.bot/cn/sidedive/?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=sidedive&amp;utm_content=experimental_zh">SideDive 官网</a> · <a href="docs/sidedive-faq.zh-CN.md">常见问题</a> · <a href="#memory">实时记忆</a> · <a href="#start">快速开始</a> · <a href="docs/sidedive-mac.md">开发指南</a> · <a href="#参与贡献">参与贡献</a> · <a href="https://x.com/MemTensor">X</a></p>

# 认识 SideDive

SideDive 是 Memmy 的一项开源实验。用语音或文字告诉它你想做什么，它可以在屏幕上圈出位置，教你下一步怎么做，也可以直接帮你操作 Mac。

第一次用 ChatGPT 的 [Skydive](https://openai.com/zh-Hans-CN/index/meet-skydive/) 时，最让我们惊艳的是它能跟上人说话的节奏。你看着屏幕告诉它想做什么，它就开始操作。中途改了主意，随时可以打断它。它知道刚才做到了哪一步，能按你的新要求接着做。

我们做 SideDive，是希望你用自己熟悉的模型，也能这样和 AI 一起工作。你可以选择[OpenAI sd-fast、千问 Omni、Memmy 云服务或自定义模型](#models)。

有时，你说的「接着上次做」，指的是几天前和另一个 AI 一起做的事。选择「本机 Codex」时，SideDive 可以借助 [Memmy 记忆](#memory)，回忆起当时的讨论和工作成果。如果这些信息已经够用，你不用在几个应用里来回翻找，SideDive 也不用。

<p align="center">
  <a href="https://memos-file.oss-cn-shanghai.aliyuncs.com/memmy/sidedive-experimental/Memmy-SideDive-2.0.0-Experimental.dmg"><img width="212" alt="下载 Mac 体验包" src="docs/media/sidedive/mac-zh.png"></a><br>
  <strong>Memmy 2.0.0 实验版</strong> · Apple 芯片 · macOS 14 及以上 · 邮箱登录<br>
  <a href="docs/sidedive-mac.md#校验安装包">校验安装包</a> · <a href="https://raw.githubusercontent.com/MemTensor/memmy-agent/sidedive-experimental/docs/media/sidedive/Memmy-SideDive-2.0.0-Notices.zip">软件与第三方声明（ZIP）</a>
</p>

已安装 Memmy？请先退出并备份原应用和数据。体验包会替换同名应用并沿用本机数据。

<a name="demos"></a>

## <img src="docs/media/sidedive/chapter-demo.svg" width="30" align="absmiddle" alt=""> SideDive 接入不同模型的表现

SideDive 分别接入 OpenAI sd-fast、千问 Omni 和 DeepSeek 1214。打开[三段实录](docs/sidedive-demos.md)，看看它如何定位目标、输入文字，再根据画面变化继续操作。

<table>
  <tr>
    <td width="33%" align="center"><a href="docs/sidedive-demos/codex.md"><img src="docs/media/sidedive/codex-zh.png" alt="SideDive × OpenAI sd-fast" width="100%"><br>选择并调整布局</a></td>
    <td width="33%" align="center"><a href="docs/sidedive-demos/omni.md"><img src="docs/media/sidedive/omni-zh.png" alt="SideDive × 千问 Omni" width="100%"><br>定位并填写文本框</a></td>
    <td width="33%" align="center"><a href="docs/sidedive-demos/memmy-cloud.md"><img src="docs/media/sidedive/memmy-cloud-zh.png" alt="SideDive × DeepSeek 1214" width="100%"><br>改写并调整格式</a></td>
  </tr>
</table>

三段实录保留了实际操作和等待时间。每段任务不同，时长不能直接用来比较模型速度。

## <img src="docs/media/sidedive/chapter-why.svg" width="30" align="absmiddle" alt=""> 为什么开源 SideDive

并非每个人都能使用或愿意使用 OpenAI 的服务。除了所在地区和使用成本，大家也会考虑数据安全，尤其是工作中的语音和屏幕画面可以交给谁处理。

**我们相信，随着模型不断进步，用其他模型操作电脑的体验也会逐渐接近甚至超过今天的 Skydive。**

开发 SideDive 时，我们接入了 OpenAI 的 sd-fast 实时服务，以 Skydive 为参照，重点评估指令响应速度、目标定位精度和连续操作的稳定性。

我们把这套工具开源，希望和大家一起接入更多模型。开发者可以直接复用屏幕采集、窗口定位和键鼠控制等功能。大家对这些功能的改进，能让不同的模型受益。随着模型理解指令和辨认屏幕内容的能力提升，同一套工具也能帮你完成更复杂的操作。

我们也希望，你可以根据手头的工作选择合适的模型。即使换了 AI 助手，之前讨论过什么、做到了哪一步，也不用每次都从头讲一遍。这是我们把 Memmy 记忆接入 SideDive 的初衷。

<a name="models"></a>

## <img src="docs/media/sidedive/chapter-models.svg" width="30" align="absmiddle" alt=""> 模型接入与体验建议

**如果你的 Codex 账号能使用 OpenAI 的 sd-fast 实时服务，我们建议先选「本机 Codex」体验 SideDive。**

SideDive 的四种接入方式分为两种模式。使用 OpenAI sd-fast 或千问 Omni 时，实时模型可以直接接收语音和画面。使用 Memmy 云服务或自定义模型时，语音识别服务负责实时转写，视觉模型结合转写文字和屏幕画面判断下一步操作。

### 模式一　实时多模态模型

**OpenAI sd-fast**　选择「本机 Codex」时，SideDive 通过本机 Codex 获取登录授权，使用你的账号额度连接 OpenAI 的实时服务。实时模型运行在 OpenAI 的服务器上，负责理解你的语音和屏幕画面。SideDive 根据模型返回的指令，在你的 Mac 上执行点击、拖动和输入等操作。

通过这种方式接入，SideDive 还可以在操作过程中实时查找记忆。其他三种接入方式使用 Memmy 的通用记忆检索。

**千问 Omni** 是阿里云百炼提供的实时模型。我们选择 [Qwen3.8-Omni-Flash-Realtime](https://help.aliyun.com/zh/model-studio/qwen3-8-omni-flash-realtime)，看重的是它能在同一次会话中持续接收语音和画面，支持语音打断，还能调用工具。你在操作中途改了主意，模型可以结合新的要求和最新画面，调整下一步操作。

### 模式二　语音识别服务与视觉模型

**Memmy 云服务** 是 Memmy 自带的模型服务，已经配好了实时语音识别和能理解文字与图片的多模态大模型。登录有可用积分的 Memmy 账号就可以使用。

如果你或团队已经开通了模型服务，可以选择 **自定义模型**，分别指定语音识别服务和视觉模型。设置里的「OpenAI 兼容协议」指的是接口格式，其他服务商也可以提供这种接口。

上面的第三段实录通过 Memmy 云服务接入 DeepSeek 1214。这里的模型名称对应本次录屏，云服务实际使用的模型可能随配置调整。

### 接入方式与费用

| 接入方式 | 如何连接 | 用量与费用 |
| --- | --- | --- |
| OpenAI sd-fast | 在 Mac 上安装并登录 Codex，选择「使用本机 Codex 额度」检测账号能否建立 `sd-fast` 实时连接 | 使用 Codex 账号额度，连接检测也可能消耗额度 |
| 千问 Omni | 选择「使用自定义模型」中的「千问 Omni 实时协议」，填写模型 ID、服务地址和对应地域的 API 密钥 | 按服务商的规则计费 |
| Memmy 云服务 | 选择「使用 Memmy 云服务」，登录有可用积分的 Memmy 账号 | 消耗 Memmy 积分 |
| 自定义模型 | 在「使用自定义模型」中选择「OpenAI 兼容协议」，配置支持图片输入和流式回复的模型，再配置或复用实时语音识别服务 | 模型和语音识别服务分别结算 |

[模型和语音服务配置](docs/sidedive-mac.md#模型和语音) · [画面、语音和记忆的处理方式](docs/sidedive-mac.md#数据和清理)

<a name="start"></a>

## <img src="docs/media/sidedive/chapter-start.svg" width="30" align="absmiddle" alt=""> 快速开始

### 首次使用

打开[体验包](https://memos-file.oss-cn-shanghai.aliyuncs.com/memmy/sidedive-experimental/Memmy-SideDive-2.0.0-Experimental.dmg)，将 **Memmy** 拖入「应用程序」，再从那里打开。开发者也可以[从源码运行](#从源码运行)。

1. 使用邮箱登录或配置自定义模型。完成首次设置后，在左侧打开 **SideDive**，选择电脑操作使用的[模型服务](#models)。
2. 按提示允许屏幕录制、设备控制和麦克风访问。如果 macOS 要求重启应用，请重新打开 Memmy，回到 SideDive。如果仍提示缺少权限，点击 **重新检测**。三项权限就绪后，点击 **打开 SideDive**。

选择「本机 Codex」后，如果你看到「正在检查已有记忆」或「正在后台整理记忆」，**无需等待，现在就可以使用 SideDive**。进度条显示的是 Memmy 在本机整理记忆的进度，整理过程不消耗模型额度。

<details>
<summary>查看授权面板和 SideDive 设置</summary>

![首次使用时的权限设置](docs/media/sidedive/permissions-zh.png)

*图 1　授权面板会显示每项权限的状态和对应的系统设置入口。*

![SideDive 在 Memmy 主界面的位置和常用设置](docs/media/sidedive/settings-zh.png)

*图 2　在 SideDive 设置中，可以调整唤起快捷键、操作速度和悬浮栏位置。*

</details>

按 **⌥ 空格** 唤起悬浮栏，用语音或文字告诉 SideDive 想做什么。你可以让它圈出屏幕上要找的位置，也可以让它直接操作。按 **⌘ D** 切换输入方式，连按两次 **Esc** 停止当前任务。关闭悬浮栏会结束本次会话。

### 从源码运行

[实验分支](https://github.com/MemTensor/memmy-agent/tree/sidedive-experimental)提供完整源码。请先安装 Node.js 22 或更新版本、npm 和包含 Swift 6.1 或更新版本的 Xcode 命令行工具。

```bash
git clone --single-branch --branch sidedive-experimental https://github.com/MemTensor/memmy-agent.git memmy-sidedive
cd memmy-sidedive
cp .env.example .env
npm ci
npm ci --prefix App/memmy-agent
node scripts/internal/mac/side-dive-local.mjs --build
```

首次构建完成后，Memmy 会自动启动。以后可以直接双击项目目录中的 **启动 Memmy SideDive.command**。

[首次启动](docs/sidedive-mac.md#第一次启动) · [授权和停止](docs/sidedive-mac.md#授权和停止) · [故障排查](docs/sidedive-mac.md#常见问题)

<a name="how-it-works"></a>

## <img src="docs/media/sidedive/chapter-architecture.svg" width="30" align="absmiddle" alt=""> SideDive 的实现

不同模型共用一套 Mac 端的桌面操作工具。会话管理模块记录任务进度，调用 Mac 原生组件执行操作，并将结果反馈给模型。接入新模型时，开发者可以从图中的「模型适配层」入手，按模型要求的格式发送指令和画面，再将模型返回的动作转换为 SideDive 能执行的指令。

![SideDive 通过本机 Codex 接入 OpenAI sd-fast。模型按需发起查询，Memmy 在 Mac 上查找记忆，返回相关片段和来源。](docs/media/sidedive/memory-recall-zh.svg)

*图 3　SideDive 通过本机 Codex 接入 OpenAI sd-fast。模型结合记忆和当前画面，决定继续查找、回答问题还是操作 Mac。*

### 语音与画面同步

SideDive 可在语音输入期间采集屏幕画面，供模型识别指令中的操作对象。页面滚动或窗口移动可能改变目标位置，因此 Mac 端会在点击前核对当前窗口和目标坐标。

### 执行中调整任务

你可以在操作过程中随时补充要求。SideDive 会把你刚说的话、原来的任务和最近几步的执行结果一起交给模型。模型据此判断哪些步骤已经完成，接下来该继续、调整还是停下来。

<a name="memory"></a>

### Memmy 记忆

你可以告诉 SideDive，以后处理表格时用哪种日期格式。在同一账号下，即使换了模型，新会话也可以沿用这项偏好。如果这次指定了其他格式，就以这次的要求为准。

任务结束后，SideDive 可以把文字指令或语音任务摘要写入 Memmy 记忆。开始新任务时，SideDive 会查找相关偏好，供当前模型参考。记忆保存在本机，Memmy 处理原始记录和检索通用记忆时可能调用远程模型。

使用「本机 Codex」时，SideDive 还可以在任务进行中主动回忆。你和 Codex、Claude Code 等 AI 助手的对话、任务摘要和工作成果，都可以成为线索。如果当时开启了「电脑历史记录」，SideDive 也能查找你自己在其他应用里做过的工作。它只查找 Memmy 已经记录并处理的内容。

需要了解之前的工作时，模型可以调用 `recall_memory`。Memmy 在 Mac 上按关键词和语义查找，把相关片段和来源发给 OpenAI 的实时模型。模型可以顺着线索继续查，也可以边查边告诉你找到了什么。你随时可以补充要求，SideDive 会结合你刚说的话和当前画面接着做。

## <img src="docs/media/sidedive/chapter-contribute.svg" width="30" align="absmiddle" alt=""> 一起改进 SideDive

如果你希望 SideDive 支持某个模型，欢迎在 [Discussions](https://github.com/MemTensor/memmy-agent/discussions) 告诉我们你用的是哪款模型，希望它在哪个应用里帮你做什么。

如果你已经用过 SideDive，也欢迎分享实际体验。哪些操作能顺利完成，哪些环节还需要自己接手，都能帮助我们确定改进的重点。

| 改进方向 | 具体目标 |
| --- | --- |
| **响应速度** | 缩短从语音指令结束到执行首个动作的等待时间，减少连续操作中的停顿。 |
| **操作准确性** | 提高相邻控件的定位精度，减少窗口移动或切换显示器后的误点。 |
| **连续操作的稳定性** | 在用户修改指令、切换应用或网络重连后，根据当前任务进度继续执行，避免重复操作。 |
| **实时回忆** | 根据任务找到相关的历史记录。用户补充线索时，能及时调整查找方向。 |

### 参与贡献

[选择一项任务](docs/sidedive-contributing.zh-CN.md) · [反馈示例和隐私提醒](docs/sidedive-contributing.zh-CN.md#反馈问题) · [验证改动](docs/sidedive-contributing.zh-CN.md#验证改动)

- **反馈问题**时，请在 [Issues](https://github.com/MemTensor/memmy-agent/issues) 中提交，标题注明 `[SideDive]`。正文请附上 macOS 版本、模型、应用、复现步骤、预期结果和实际结果。涉及多块屏幕时，也请说明窗口所在的屏幕。
- **接入新模型**时，可以从[模型接入代码](App/shell/desktop/src/main/side-dive-memmy/)看起。屏幕采集、标注和键鼠控制都可以直接复用。
- **提交改动**时，请向 `sidedive-experimental` 分支发起合并请求（Pull Request），附上改动说明和验证方法。我们欢迎模型适配、问题修复、测试用例和文档方面的贡献。各模块的代码位置和测试方法见[开发指南](docs/sidedive-mac.md#开发和验证)。

## <img src="docs/media/sidedive/chapter-community.svg" width="30" align="absmiddle" alt=""> 社区与致谢

[项目讨论](https://github.com/MemTensor/memmy-agent/discussions) · [问题反馈](https://github.com/MemTensor/memmy-agent/issues) · [参与贡献](#参与贡献) · [X @MemTensor](https://x.com/MemTensor) · [Discord](https://discord.gg/zfhKKn52wP) · [Memmy 微信群](https://github.com/MemTensor/memmy-agent/blob/sidedive-experimental/docs/assets/wechat-code.png)

感谢 [MiniSkydive](https://github.com/MiG-NJU/MiniSkydive)、[open-codex-computer-use](https://github.com/iFurySt/open-codex-computer-use)、[OpenClaw](https://github.com/openclaw/openclaw)、[hermes-agent](https://github.com/NousResearch/hermes-agent)、[nanobot](https://github.com/HKUDS/nanobot) 等开源项目，也感谢[每一位参与 Memmy 开发的贡献者](https://github.com/MemTensor/memmy-agent/graphs/contributors)。

SideDive 与 Memmy 一样，采用 [MIT 许可证](LICENSE)。Mac 原生电脑操作组件的来源和许可见[上游声明](App/native-computer-use/LICENSE.upstream)。

<img src="docs/media/sidedive/signoff.svg" width="1080" alt="">
