# 参与 SideDive

[中文首页](../README.zh-CN.md) · [English](sidedive-contributing.md) · [在 Mac 上运行](sidedive-mac.md) · [实验分支](https://github.com/MemTensor/memmy-agent/tree/sidedive-experimental)

如果你希望接入一个模型，或有一项工作想交给 SideDive，请在 [Discussions](https://github.com/MemTensor/memmy-agent/discussions) 写下模型、应用和想完成的事。有具体复现步骤时，请先[搜索已有问题](https://github.com/MemTensor/memmy-agent/issues?q=is%3Aissue%20SideDive)。标题加上 `[SideDive]`，方便在 Memmy 仓库里找到相关讨论。

## 从一件小事开始

| 方向 | 可以尝试的任务 | 提交什么 |
| --- | --- | --- |
| 让第一次使用更容易 | 在新目录按[指南](sidedive-mac.md)构建，记录第一次需要自行猜测的步骤。 | 卡住的位置、环境、能解决问题的最短步骤，或双语文档修订。 |
| 提高操作准确性 | 在两个空白测试窗口中放置名称相近的目标。第一次保持窗口不动，第二次移动其中一个窗口，比较实际输入位置。 | 匿名化的布局、操作顺序、两次结果。可从[动作观测测试](../App/shell/desktop/tests/side-dive-action-observation.test.ts)补回归用例。 |
| 改善连续任务 | 让模型在空白文档中输入两行。在第一行完成后修改第二行的要求，检查是否重复第一行。 | 改口的时点、最终内容和人工接管情况。参考[任务生命周期测试](../App/shell/desktop/tests/side-dive-task-lifecycle.test.ts)。 |
| 接入新模型 | 先判断能否复用已有协议。用一组不含凭据的请求和响应样例，验证输入、动作和取消。 | 服务要求、可重放测试、已验证和未验证的范围。请勿提交真实授权头或录屏。 |

## 反馈问题

复制下面的内容到 [Issues](https://github.com/MemTensor/memmy-agent/issues/new)。以下是填写示例，请换成自己的观察结果。

```text
[SideDive] 移动窗口后，文字仍输入到了原窗口
版本或源码提交号（git rev-parse --short HEAD）
macOS 版本、芯片、显示器数量和窗口位置
模型与接入方式、应用版本
步骤  1. 打开两份空白文档  2. 指定第二份  3. 移动窗口后继续输入
预期  只有第二份出现文字
实际  文字出现在第一份
复现次数、是否接管、如何恢复
```

提交前去掉账号、邮箱、密钥、个人路径和私人画面。请勿上传完整日志、开发目录或原始录音。安全问题请先通过 [Memmy 项目邮箱](mailto:memmy@memtensor.cn) 私下联系，说明受影响的版本和范围，等维护者确认材料交接方式后再提供细节。

## 接入模型

1. **判断能复用什么。** 对于兼容 Chat Completions、支持图片和流式回复的模型，先用「使用自定义模型」配置，并另配实时语音识别。验证成功时，分享配置条件通常就够了。
2. **跟踪一次连接。** [settings.ts](../App/shell/desktop/src/main/side-dive-memmy/settings.ts) 校验端点，[service.ts](../App/shell/desktop/src/main/side-dive-memmy/service.ts) 根据所选服务建立会话。[models.ts](../App/shell/desktop/src/main/side-dive-memmy/models.ts) 的 `chatConnection` 和 `omniConnection` 分别示范流式请求和实时多模态连接。语音转写见 [speech.ts](../App/shell/desktop/src/main/side-dive-memmy/speech.ts)。
3. **先跑现有用例。** 下面的测试在本机提供响应，覆盖自备服务、账号隔离、过期请求和实时连接。复制最接近的一条用例，只修改新协议不同的部分。
4. **保留共用的桌面行为。** 让[会话和执行模块](../App/shell/desktop/src/main/side-dive/)处理取画、操作和中断。检查当前任务取消后不会继续发送动作，连接失败不会自动切到其他服务。提供真实账号时另测第一次操作、改口和停止。

```bash
npm exec -w @memmy/desktop -- vitest run tests/side-dive-memmy/models.test.ts
```

## 验证改动

在相同设备、模型和窗口布局下，对比改动前后。只记录和本次改动相关的结果。

- **响应速度**　从说完到第一次可见动作用了多久，是否出现明显停顿。把冷启动和已连接的结果分开。
- **准确性**　哪个应用、窗口和控件实际收到了操作。记录成功次数和总次数。
- **连续性**　改口、切换应用或重连后是否漏做、重复，用户接管后是否仍有动作。

标明测试使用本地样例还是真实服务。请同时给出失败样例，避免仅依据模型回复判断任务成功。完整命令见[开发和验证](sidedive-mac.md#开发和验证)。

## 提交改动

从 `sidedive-experimental` 创建工作分支。推送到自己的 fork 后，在 GitHub 新建 Pull Request，将目标仓库设为 `MemTensor/memmy-agent`，**目标分支选 `sidedive-experimental`**。提交前检查比较页只包含本次改动。

请说明解决的问题、复现方法、受影响的接入方式、实际测试结果和已知限制。文档或界面改动请附上对应语言的检查结果。维护者可以据此复现和评审，后续进展在关联 Issue 或 PR 中跟进。
