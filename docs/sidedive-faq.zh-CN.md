# Memmy SideDive 常见问题

[中文首页](../README.zh-CN.md) · [English](sidedive-faq.md) · [开发指南](sidedive-mac.md)

<a name="sidedive"></a>

## SideDive 和 OpenAI 的 Skydive 有什么关系？

SideDive 是 Memmy 开发的开源实验功能，借鉴了 OpenAI 在 ChatGPT 中推出的 Skydive。两者都可以根据语音或文字指令指引你操作电脑，也可以代你执行。SideDive 的屏幕标注和键鼠操作由 Memmy 在 Mac 上完成，接入哪种模型服务由你选择。

[工作原理](../README.zh-CN.md#how-it-works)

<a name="download"></a>

## 在哪里下载 SideDive？支持哪些 Mac？

SideDive 随 Memmy 2.0.0 实验版提供。公开体验包适用于搭载 Apple 芯片、运行 macOS 14 或更高版本的 Mac，使用邮箱登录。安装会替换同名的 Memmy 并沿用本机数据。已有用户请先退出应用，备份原应用和数据。

[下载安装](sidedive-mac.md#第一次启动) · [校验安装包](sidedive-mac.md#校验安装包) · [从源码运行](../README.zh-CN.md#从源码运行)

<a name="models"></a>

## 没有 Codex 账号也能用 SideDive 吗？

可以。只有通过本机 Codex 接入 OpenAI sd-fast 需要这个账号。你也可以选千问 Omni、Memmy 云服务，或者自己配置支持图片输入和流式回复的视觉模型及实时语音识别服务。“OpenAI 兼容协议”指接口格式，也可以接入提供兼容接口的其他服务商。

[模型接入条件](sidedive-mac.md#模型和语音)

<a name="cost"></a>

## 开源后，使用模型还要付费吗？

SideDive 源码采用 MIT 许可证。模型用量按所选服务结算。OpenAI sd-fast 使用 Codex 账号额度，检测连接也可能消耗额度。千问 Omni 由服务商计费，Memmy 云服务消耗积分。自定义模型与语音识别服务分别结算。

[用量与费用](../README.zh-CN.md#接入方式与费用)

<a name="privacy"></a>

## “本机 Codex”是离线运行吗？谁能收到语音和画面？

需要联网。SideDive 通过本机 Codex 获取登录授权，使用账号额度连接 OpenAI 的 sd-fast 实时服务。使用 sd-fast 或千问 Omni 时，对应服务可以接收原始语音和屏幕画面。点击、拖动和输入由 SideDive 在 Mac 上执行。使用独立语音识别时，语音服务接收声音，视觉模型收到转写文字和相关画面。多块屏幕上的内容都可能进入任务。

[语音、画面与数据清理](sidedive-mac.md#数据和清理)

<a name="guide"></a>

## 能让 SideDive 只告诉我点哪里，先不操作吗？

可以。例如，第一次用一款设计软件时，你可以说“导出在哪儿？先帮我圈出来，别点”。看清位置后，你可以自己操作，也可以接着说“帮我打开导出窗口，先不要保存”。如果想停下来，连按两次 Esc。

[唤起和使用 SideDive](../README.zh-CN.md#首次使用)

<a name="stop"></a>

## 要给哪些权限？怎么让 SideDive 停下来？

首次打开 SideDive 需要屏幕录制、设备控制和麦克风权限，可以保持“电脑历史”关闭。连按两次 Esc 停止当前任务，关闭悬浮栏结束会话。停止后请检查目标窗口，已经输入的文字或已发送的消息不会自动撤回。

[授权与停止](sidedive-mac.md#授权和停止)

<a name="memory"></a>

## 换模型后，SideDive 还能记住我的偏好吗？

同一账号下，新会话可以沿用之前保存的偏好，例如表格中的日期格式。SideDive 可以把文字指令或语音任务摘要写入 Memmy 记忆。记忆保存在本机，整理和检索时可能调用远程模型。任务录音、画面和鼠标轨迹不写入这项记忆。

[记忆与数据处理](sidedive-mac.md#数据和清理)
