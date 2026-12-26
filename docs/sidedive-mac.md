# 在 Mac 上运行 Memmy SideDive 实验版

[中文首页](../README.zh-CN.md) · [English guide](sidedive-mac.en.md) · [源码分支](https://github.com/MemTensor/memmy-agent/tree/sidedive-experimental)

[参与贡献](sidedive-contributing.zh-CN.md) · [更新](#更新) · [SideDive 使用问答](sidedive-faq.zh-CN.md)

## 第一次启动

**安装体验包**　[下载 Memmy 2.0.0](https://memos-file.oss-cn-shanghai.aliyuncs.com/memmy/sidedive-experimental/Memmy-SideDive-2.0.0-Experimental.dmg)，适用于 Apple 芯片和 macOS 14 及以上版本。已有用户请先退出 Memmy，备份原应用和本机数据。安装会替换同名应用并沿用原数据。打开 DMG，将 Memmy 拖到「应用程序」，从那里启动。若要恢复旧版，请先退出应用，再使用安装前的应用和配套数据备份。

欢迎页用来设置 Memmy。登录或配置自定义模型后进入主界面，再从左侧 **SideDive** 选择这次电脑操作要使用的模型。这里也可以调整唤起快捷键、速度和悬浮栏位置。请保持 Mac 解锁，先关掉私人窗口，在空白文档中试用。

**从源码运行**　开发者按[源码启动步骤](../README.zh-CN.md#从源码运行)安装依赖。以下三项仅适用于源码版。

- 第一次运行 `node scripts/internal/mac/side-dive-local.mjs --build` 会编译工作区、Agent 和 Swift 组件。终端留在前台，退出 Memmy 后命令才会结束。
- 之后可以直接双击根目录的 **启动 Memmy SideDive.command**。提示启动后可关闭终端。修改过代码、切换分支或更换了登录地区，请退出正在运行的开发版，重新执行带 `--build` 的命令。
- 源码启动默认使用国际版（邮箱登录）。启动脚本先读取终端中的 `MEMMY_APP_EDITION`，再读取项目根目录的 `.env`。两处都没有设置时使用 `intl`。如需国内版（手机号登录），可显式设置 `MEMMY_APP_EDITION=cn`。两个版本共用开发数据目录，切换前请先退出账号和开发版，修改后重新运行带 `--build` 的命令。

### 第一次试用

在空白文档里试一句「请在这里输入下周计划，先不要换行」。核对文字是否只出现一次。再试着补充要求，或连按两次 Esc 停止。看一下目标文档里的结果。登录和模型配置是两个步骤，首次引导中的历史导入可以跳过。

## 模型和语音

[模型与费用](../README.zh-CN.md#models)列出了四种使用方式。点击第三张卡片会选择 Memmy 云服务。自备兼容模型时，请点卡片下方的「使用自定义模型」。

- **本机 Codex**　先自行安装并登录 Codex。选择该选项后，SideDive 通过本机 Codex 获取登录授权，使用账号额度连接 OpenAI 的 sd-fast 实时服务。鼠标和键盘操作由 SideDive 在 Mac 上执行。连接检测用空白画面，不会为此读取当前桌面或麦克风。账号能登录不保证能建立 `sd-fast` 实时会话。此连接依赖所安装的客户端和账号能力，可能随服务变化。仓库不包含 Codex 程序。
- **千问 Omni**　点击千问 Omni 卡片，或从「使用自定义模型」选择「千问 Omni 实时协议」。核对模型 ID、WebSocket 地址和 API 密钥所属地域。语音由同一个实时模型处理。
- **Memmy 云服务**　使用 Memmy 账号、任务模型和语音服务。具体任务模型和积分消耗取决于当前服务配置。
- **自定义兼容模型**　选择 OpenAI 兼容协议，配置支持图片和流式响应的 Chat Completions 服务。还需要支持实时输入的语音识别，可以复用已有兼容配置。例如百炼中国内地的 `qwen3-asr-flash-realtime` 和 `wss://dashscope.aliyuncs.com/api-ws/v1/realtime`。请核对模型、地址和密钥是否属于同一地域。只支持上传录音文件的转写服务无法在这里使用。

首次配置千问 Omni 时，界面预填通用地址。已有配置会显示之前保存的值。具体型号支持的地址请查阅[百炼实时接入说明](https://help.aliyun.com/zh/model-studio/realtime)，模型 ID 单独填写。

<details>
<summary>查看自定义模型的协议选择</summary>

![使用自定义模型时，可选择兼容协议或千问 Omni 实时协议](media/sidedive/protocols-zh.png)

</details>

## 授权和停止

![SideDive 权限面板示例，屏幕录制、设备控制和麦克风尚待授权](media/sidedive/permissions-zh.png)

*首次进入的权限页。请以自己 Mac 上的检测结果为准。*

**屏幕录制**用于读取当前画面，**设备控制**用于操作键盘和鼠标，**麦克风**用于接收语音。SideDive 无需开启「电脑历史」。请先看清 macOS 显示的权限范围，再决定是否允许。

1. 从权限弹窗进入系统设置，选择正在使用的 **Memmy**。安装包对应 `/Applications/Memmy.app`。使用源码版时，在访达按 **⌘ ⇧ G**，输入 `~/Library/Application Support/Memmy Development/` 找到开发版程序。两个版本可能需要分别授权。
2. 系统和版本不同，可能需要开启对应开关，或按卡片提示添加应用。macOS 27.3.x 上，当前实现需要整机与所有 App 的控制范围及键鼠输入权限。系统可能要求逐项确认重要权限，包括访问数据和记录键盘输入。若不接受该范围，请停止设置。
3. 根据系统提示重启 Memmy，回到 SideDive。如果仍提示缺少权限，请点「重新检测」。点击「打开 SideDive」时会先在本机检查能否读到画面。看到「画面不可用」时，请核对正在运行的应用、屏幕是否解锁和系统权限，再重试。

在悬浮栏按 **⌘ D** 切换语音和文字。按 **Esc 两次** 停止当前任务，关闭悬浮栏可以结束本次会话。任务停止后请核对目标窗口，已执行的输入、点击或发送不会自动回退。需要撤销授权时，退出程序，在系统设置里关闭对应应用的权限。

## 数据和清理

| 内容 | 处理方式 |
| --- | --- |
| 屏幕和指令 | 任务所需画面和指令交给选中的服务处理。多显示器时，其他屏幕上的内容也可能进入任务 |
| 语音 | OpenAI sd-fast 和千问 Omni 的远程实时服务可以接收原始语音。使用独立语音识别时，语音服务接收声音，任务模型收到转写文字和相关画面 |
| 对话和偏好 | 开发版将文字记录按账号保存在本机。记忆服务接收任务文字、摘要或偏好，不接收 SideDive 的录音、画面或鼠标轨迹。加工和检索可能使用远程模型，相关片段会提供给当前任务 |
| 自定义密钥 | 源码启动入口使用开发目录中的本地密钥加密配置。请将整个目录视为敏感数据。打包版使用 Electron 的系统加密存储 |

进入已配置的 SideDive 页面或唤起悬浮栏时，Memmy 可以提前查找你曾要求沿用的偏好。语音摘要可能遗漏具体编号。检索结果晚到时，当前任务可能已经开始。更换模型不会清空同一账号已保存的记忆。

- 在 Memmy 的记忆来源页面选择清除本地数据前，请阅读「清空记忆数据库」确认框。这个操作会影响本机记忆库、导入去重缓存和同步进度，范围不限于当前 SideDive 任务。模型设置、账号和密钥需要另行处理。
- 首次从源码启动时，开发数据保存在 `~/Library/Application Support/Memmy SideDive Local/`。升级时，如果只有旧目录 `Memmy Sky Dive Local/`，开发版会继续使用它。两个目录都存在时，开发版使用新目录，不会合并数据。
- 如需重置开发环境，请先退出开发版，把上述实际存在的目录分别移到安全的备份位置。下次启动会创建新目录。备份可能包含账号、密钥、文字记录和开发录制，请勿上传。
- 在本机清理数据或停止任务，无法撤回已经交给所选服务处理的内容。需要停用自备密钥时，请在对应服务商后台撤销。

## 校验安装包

以下校验值对应 [`ab90ac34d`](https://github.com/MemTensor/memmy-agent/tree/ab90ac34da442e577845cb81843667f6af359321) 构建的邮箱登录版。可在下载目录打开终端，运行 `shasum -a 256 Memmy-SideDive-2.0.0-Experimental.dmg`。若结果与下方 SHA-256 不一致，请勿安装。

```text
fbcca81f8d9722a649de8a5c77ac0b4659dbcd6ce811866b4ee4118143436eee
```

## 更新

通过安装包使用 Memmy 时，可在「设置 → 关于」检查更新。SideDive 实验版沿用 Memmy 的更新服务。只有服务端向你的 Mac 提供更高版本时才会提示更新，请先阅读新版说明，确认需要的功能仍然可用。GitHub 上的源码提交不会触发安装包更新。

从源码运行时，先退出开发版，保存自己的改动，确认当前分支为 `sidedive-experimental` 且工作区干净。在项目目录执行下列命令。如果本地分支已分叉，请先保留自己的提交，再处理分叉或从新目录构建。

```bash
git pull --ff-only origin sidedive-experimental
npm ci
npm ci --prefix App/memmy-agent
node scripts/internal/mac/side-dive-local.mjs --build
```

## 开发和验证

| 从哪里看 | 负责什么 |
| --- | --- |
| [桌面入口](../App/frontend/desktop/src/pages/side-dive-page.tsx) | 引导、模型选择、权限和设置 |
| [主进程](../App/shell/desktop/src/main/side-dive/) | 悬浮栏、语音、画面、标注、操作和中断 |
| [模型接入](../App/shell/desktop/src/main/side-dive-memmy/) | Codex、Omni、云服务、自定义模型和语音识别 |
| [记忆服务](../App/backend/src/services/side-dive-memory.ts) | 读取偏好和保存任务摘要 |
| [原生组件](../App/native-computer-use/) | Mac 取画、输入、权限检测和焦点处理 |
| [分发检查](../App/shell/desktop/side-dive-distribution.cjs) | 确认运行文件齐全，排除开发录制及诊断写盘 |

源码路径使用 `side-dive`，类型名使用 `SideDive`。从旧版更新后，请重新执行带 `--build` 的启动命令，让桌面端和原生组件使用同一套接口。

实时模型的协议字段、计费请求标识、记忆来源和跨进程输入锁沿用原值。改动这些值可能导致连接失败、重复计费、找不到旧偏好，或让两个版本同时发送输入。兼容读取和分发检查也会识别旧名称。

完成构建后，可在根目录运行以下检查。Swift 单元测试需要含 XCTest 的完整 Xcode。

```bash
npm exec -w @memmy/desktop -- vitest run side-dive
npm exec -w @memmy/frontend-desktop -- vitest run side-dive
npm exec -w @memmy/backend -- vitest run side-dive-memory
npm run test:packaging-guards
node scripts/internal/mac/check-side-dive.mjs
swift test --package-path App/native-computer-use
```

如只想核对真实授权，先启动一次源码版，再运行 `node scripts/internal/mac/check-memmy-permissions.mjs --local --agent --frames`。它会在每块屏幕上依次显示三种颜色，请保持桌面解锁。`verified` 表示取画和设备控制检测通过。麦克风请另看 `microphone` 是否为 `granted`。这项检查不会连接模型，也不能替代实际输入测试。

如果已经安装 Xcode，仍提示缺少 `XCTest`，可仅为这次测试指定工具目录，不用更改系统默认工具。

```bash
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcrun swift test --package-path App/native-computer-use
```

### 运行整个仓库的测试

上面的 SideDive 检查可以单独运行。要在新下载的源码里运行根目录的 `npm test`，先在本机生成 Office 插件测试所需的文件。这个步骤不需要发布插件。

```bash
npm ci --prefix plugins/office
npm run package:mpp --prefix plugins/office
npm test
```

如果用的是启用了实验性 Web Storage 的 Node.js 25，将最后一行改为 `NODE_OPTIONS=--no-experimental-webstorage npm test`。

### 可选调试

诊断和开发录制默认关闭。退出开发版后，可按需要选择以下命令。仅在获得同意且没有私人信息的测试环境中开启录制。

```bash
MEMMY_SIDE_DIVE_DIAGNOSTICS=1 node scripts/internal/mac/side-dive-local.mjs
MEMMY_SIDE_DIVE_RECORDING_TOOLS=1 node scripts/internal/mac/side-dive-local.mjs
```

诊断日志位于开发目录的 `logs/side-dive-diagnostics.jsonl`。开启录制后，悬浮栏出现时会录制各屏幕和鼠标，聆听时还会保存麦克风声音。关闭悬浮栏结束录制，文件保存在 `developer-recordings/`。如之前用 `developer-recording.enabled` 持久开启过录制，请将内容改为 `0` 并重启。用 `MEMMY_SIDE_DIVE_RECORDING_TOOLS=0` 也可为当前启动关闭录制。

### 常见问题

- **启动后没有 SideDive**　安装包用户请确认打开的是「应用程序」中的 Memmy 2.0.0 实验版，并已完成首次设置。源码用户请用 `git branch --show-current` 核对分支，缺少构建文件时重新运行带 `--build` 的命令。
- **模型连接失败**　先核对登录、账号额度、模型 ID、服务地址和语音配置。任务不会在途中改用另一家服务。
- **输入跑到别的窗口**　先停止，在单屏空白文档里重试，再把相同任务移到另一块屏幕。确认实际输入的位置和次数，尤其要检查焦点切换以及改口后的动作。
- **前端测试提示 localStorage 不可用**　在启用了实验性 Web Storage 的 Node.js 25 环境中，可仅对测试命令设置 `NODE_OPTIONS=--no-experimental-webstorage`。

[提交反馈](https://github.com/MemTensor/memmy-agent/issues)时请附上系统版本、模型、复现步骤和实际结果。安装包用户请注明文件名和版本，源码用户请注明分支及 `git rev-parse --short HEAD` 的输出。先删去个人信息、凭证、账号、路径和私人画面。

[反馈示例、模型接入和提交改动](sidedive-contributing.zh-CN.md)
