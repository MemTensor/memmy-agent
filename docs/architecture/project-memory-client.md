# Memmy 客户端项目记忆接口

同一个 Space 可以关联多个工作区、文件夹和 Agent 分组，同一个目录也可以关联多个 Space。Backend 按账号保存绑定和任务选择。原生 Hook 同时上报启动位置和宿主会话标识，Backend 逐个 Space 判断本轮可用的项目，合并重复命中。

项目协作在本机登记了工作区后，项目记忆会自动使用该工作区，包括通过邀请加入的项目。工作区与协作项目解除关联后，自动绑定随之失效。

Backend 按启动目录及其上级目录查找绑定。例如，只把 `/repo/api` 绑定到项目 A 和 B 后，在 `/repo/api/src` 开启会话，每轮都会检索两个项目的记忆，并在完成时向两个项目分别写入一次。在 `/repo/web` 开启的会话只使用普通本地记忆。会话中执行 `cd` 不改变归属。

对于工作区绑定，Backend 也会用桌面工作区登记的目录匹配第三方会话。宿主提供具体启动目录时，以该目录为准。编辑器只提供多个已打开的工作区根目录时，合并这些目录命中的项目。没有可识别的位置或任务关联时，只使用普通本地记忆。每轮开始确定项目范围，新增绑定在下一轮生效。解绑、切换账号或权限失效后，后续读写重新核对范围。

当 Space 对某个 Agent 保存了任务选择时，该 Agent 的会话需要同时满足保存的选择和当前协作关联。未选中或已排除的会话即使在同一工作区也不自动检索、写入或补传。仅逐条选择时，新会话不继承。勾选整组后，组内未排除的会话、新建会话和以后移入的会话均生效。判断依据是当前分组和排除名单，不用最后活跃时间推断会话是否新增。分组目录不写入通用文件夹绑定。

升级时保留 SQLite 已保存的选择、同步进度和回执。缺少选择记录时，在当前账号的旧版关联文件中优先使用 `memoryLinks`，其次读取明确保存的 `groups` 和 `sessions`。迁移 0038 为本机会话补充宿主标识，旧会话在下次打开或提问时补齐。每轮保留选择版本，发送前再次检查关联和授权。

## 项目管理页和主题页

本机 Backend 的前缀为 `/api/project-memory`，使用桌面运行时的 `X-Memmy-Local-Token` 请求头。账号由 Backend 读取。路径、绑定清单和桌面凭证均在本机处理。

| 方法与路径 | 参数 | 响应 |
| --- | --- | --- |
| `GET /bindings` | 查询参数 `project_id` | `project_id, workspace_ids[], folder_paths[]` |
| `PUT /bindings` | JSON 含 `project_id, workspace_ids[], folder_paths[]`。传两组空数组可清除该项目的手动绑定 | 当前有效的绑定。桌面工作区使用工作区选择器的 ID，文件夹使用绝对路径 |
| `GET /topics` | `project_id, page?, size?`。页码从 1 开始，每页默认 20，最多 50 | `topics[], page, size, total` |
| `GET /topics/{id}` | 查询参数 `project_id` | 网关授权的主题详情、决策、分歧和来源 |
| `GET /items/{id}` | 查询参数 `project_id`，同名消息可带 `source_conversation_id`、`kind` | `memory_id, project_id, kind, content` |
| `GET /status/{task_id}` | 路径传整理任务 ID | `task_id, status`。完成时从 `memory_views.project.memory_ids` 读取主题 ID，失败时读取 `error`。 |

按 ID 读取时，本机每次向网关请求正文并核验当前身份。SQLite 保存绑定、轮次范围、引用定位和待确认提交状态。

## 批量关联会话

看板的「关联任务」分别保存单条会话和整组关联。单条会话按来源和会话 ID 同步，移到其他目录后仍然关联。逐条勾完当前列表的所有会话，也不会自动关联后续新增的会话。

勾选整组后，项目记忆同步组内已有会话，并在启动时和每分钟扫描新增或移入的会话。已排除的会话跳过。仅靠整组关联的会话移出后停止后续同步，已经写入的记忆保留。如果该会话还单独关联过，它会继续同步。

Codex 按当前侧栏归属分组。桌面端提供项目清单时，未分配到本地项目的会话保持未分组。旧版没有侧栏项目清单时，优先读取会话分配记录和索引中的 `threads.project_id`，缺少明确记录时再按工作目录匹配最深的项目根目录。同一路径由多个项目登记时，优先匹配将它作为主目录的项目，仍有歧义时不自动关联。项目记忆扫描完整的 Codex 会话索引，不受选择器近期列表条数限制。

其他 Agent 使用各自记录的当前会话归属。Cursor 优先读取全局会话头和工作区配置，包括移到空窗口的情况。OpenCode、Antigravity 和 Hermes 使用各自的会话索引，Hermes 的旧版文件会话仍可使用记录中的工作目录。WorkBuddy 优先读取会话的 `.meta.json`。Claude Code、Pi、QwenWork 和 DeepSeek Harness 按会话记录中的工作目录分组。OpenClaw 的读取器没有目录信息，只支持按会话关联。

后台同步按已授权且有关联的 Agent 扫描完整的可读会话历史。选择器的近期列表上限不影响后台发现、按 ID 读取和归属复核。只要宿主已经记录目录变更，移入已关联目录的旧会话即使没有新消息，也会在下一次同步时按当前选择处理。原目录的其他会话不会因此关联。协作看板仍按每位成员的云端配额保留最近的任务，项目记忆同步不受该配额限制。

整组关联在搜索、入队、发送、重试和协作看板上传时核对归属。已上传过的分组和旧启动目录不能证明会话仍属于原组。暂时无法确认归属时暂停整组上传。确认移出后清除该 Space 中失去授权的待发送内容，保留已成功的回执。移回时，即使会话时间没变也能恢复未提交的轮次。

自定义 Agent 提交的任务只跟随单独绑定的记录文件。原路径被其他文件复用时停止跟随。旧版记录会先核对提交时的 Agent 名称和提问，再保存文件标识。

项目看板保存选择后通过 `PUT /api/project-memory/linked-sessions` 触发后台扫描。看板进度条统计协作会话上传，项目记忆另行提交。扫描只处理有完整回复的轮次，将各轮及其分片按时间顺序写入 SQLite。扫描结束和每 10 秒的定时器共同唤醒提交。后台最多同时处理 8 个请求，同一账号、项目、来源会话只取队首。拿到任务号后即可处理下一片或下一轮，无需等待整理完成。每次发送都复查授权和关联状态。

实时完成和后台扫描共用关联任务队列及回执。Codex 和 Cursor 使用宿主原始会话、轮次 ID，其他来源按会话记录解析原始消息 ID。每个 Space 单独去重，分片沿用原提交 ID 和分片序号。若之前通过目录绑定提交过同一轮，会核对已知的 Memory 会话 ID 和旧回执，避免再次上传。

### Codex 项目调用和桌面日志

同一个 Codex 项目可以关联多个 Memmy 空间。项目 Hook 为每个匹配的空间注入独立的 `<collab_project>` 段。同一空间同时通过项目和单条会话命中时只注入一次。自动检索使用全部有效空间 ID，按空间交替取候选。网关返回满页且有空间完全没有候选时，客户端会单独补查这些空间。结果仍受相关性和条数限制。完成的轮次按空间分别提交、去重。

在 Codex 内运行 `memmy-project session search` 时，默认按当前会话关联的空间逐个检索共享任务。输出列出检索范围和失败的空间。用户指定 `--project` 时只按该条件检索。手动运行 `memmy-memory search`、`get` 或 `add` 时，命令读取 `CODEX_THREAD_ID` 来确认项目范围。显式传入的其他来源、会话、轮次或工作目录优先。

仅授权协作项目时，Codex 项目 Hook 在提问时使用本机会话 ID 检查逐条选择和整组归属。只有当前授权的关联项目参与检索。结束时 Hook 只上报会话标识和工作目录，后端从本机会话读取已完成的轮次，沿用后台同步的队列和回执。宿主稍后才写入的完整轮次由下一次扫描补齐。若用户已安装个人记忆 Hook，对应事件由个人记忆 Hook 处理，项目 Hook 不再重复调用。这条路径不会开启个人记忆采集。

「记忆管理 → 日志」按时间合并本机记忆日志与当前账号的项目调用记录。项目专用检索显示结果数量，项目写入显示受理、待确认或失败状态。可按来源会话或项目空间 ID 查询，同一轮写入多个空间时分开显示各自的回执。网关受理只表示收到任务。按同一提交 ID 重试时更新原记录。项目调用日志不保存问题、回复、召回正文、附件和凭证。升级时从已有的关联提交回执恢复历史写入记录，原始调用时间缺失时显示「历史回执」。旧检索没有可恢复的调用记录。

### 项目记忆的附件与分片

Codex 和 Claude Code 的关联读取会在脱敏前分离用户消息中的内嵌图片。文字保留图片占位符，PNG、JPEG、GIF 和 WebP 图片随用户消息的 `content` 数组以 `image_url.url` 数据 URL 传给 MemOS，由视觉模型异步处理。普通任务列表和云服务的原文回读只显示文本。上线时先更新支持数组的 Memmy 云服务，再更新客户端。

用户消息中的结构化文件和带路径的文件块只保留引用。优先使用路径，缺少路径时使用文件名或文件标识。客户端不会根据会话中的路径读取本地文件。没有文件标记的粘贴文本按用户正文处理。工具读取文件后返回的内容仍属于工具轨迹。

桌面 Backend 向网关发送项目记忆时，每次 Add 的文本预算为 38,000 token，给网关的 40,000 token 上限留出 2,000 token 余量。关联任务、普通实时写入、手动添加和历史导入共用这一预算。客户端计算消息、工具参数、结果和请求字段（包括 `domains`）的开销，按 `o200k_base` 与 `cl100k_base` 两者中较大的计数分组。图片的 Base64 从文本计数中排除，仍占 HTTP 请求字节。预算内的轮次只提交一次。

超限时按原顺序分别提交用户提问、连续的工具调用和结果、助手回复。工具按预算动态分组，尽量保留调用和结果的配对。单条超长正文、参数或结果按字符边界继续拆分，保留原调用 ID。每片沿用同一会话 ID，有独立且稳定的提交 ID。MemOS 可将这些 Add 记为多个 Turn。

普通实时写入和手动添加会先将全部分片保存到本机队列，再依次发送。接口按项目和分片返回回执。前一片等待回执确认或限流重试时，后续分片保持 `queued`，后台从等待的分片继续。历史导入先按时间排序和分批，单条消息本身超过预算时返回 `invalid_argument`。

Backend 到云服务的 Add 请求超时为 20 秒。超时或丢失响应后先查回执，只有 `not_accepted` 允许重发原请求。收到 429 时退避重试，明确的参数错误或冲突保留失败记录，后续轮次可以继续。升级时迁移 0036 会释放旧版滞留的失败队首，并重新检查凭证和空间可用性。

上游输入 Token 超限时，网关返回 HTTP 413 和业务码 `40305`。桌面端记为 `failed`，错误为 `input_token_limit_exceeded`，停止原样重发。需要缩短输入或重新分批。普通 HTTP 413 仍按请求体过大处理。

先更新网关，再更新保存原会话的桌面客户端。迁移 0037 一次性标记已丢弃请求体、没有任务号且明确被拒的关联批次，包括旧网关拒绝的图文请求。即使会话时间戳没变，扫描也会在授权及关联仍有效时从本地重建这些批次。原提交 ID 和内容摘要都匹配后，客户端先查云端回执，只有项目和提交 ID 均匹配且状态为 `not_accepted` 才会补传。再次被拒的参数错误不会在下一轮扫描中重复补传。

成功分片、已有任务号的批次（包括整理失败或记忆 ID 为空的情况）、冲突和待核查记录都跳过。原文变化导致无法匹配的批次保留为 `requires_review`。本地已无来源会话时，客户端无法恢复原请求。

如果网关明确返回 `acceptance_unknown` 且 `in_flight=false`，客户端把该轮标为 `requires_review`，保留回执和摘要，停止自动重发并继续后续轮次。旧网关省略 `in_flight` 时，需要三次有效的未知回执查询。网络错误不计入次数。可按日志中的项目和提交 ID 与云端回执核对，避免重复整理。

## CLI 评测双写

评测可在 Memory 服务的 `config.yaml` 中启用以下配置。`projectId` 填云端网关里的项目 ID，凭证账号需要拥有该项目的写权限。

```yaml
memmyMemory:
  projectMemory:
    evaluationDualWrite: true
    gatewayUrl: https://your-memmy-cloud.example
    projectId: your-evaluation-project-id
```

启动 Memory 服务的进程需要设置 `MEMMY_PROJECT_MEMORY_GATEWAY_TOKEN` 为云端网关的 Bearer token。`gatewayUrl` 也可以由 `MEMMY_PROJECT_MEMORY_GATEWAY_URL` 提供。这个开关默认关闭，开启时需要启用本地 SQLite 和 `algorithm.enableMemoryAdd`。

开启后，`/api/v1/turns/:turnId/complete` 和原生 Hook 的完成接口将已保存的用户消息、助手回复及工具记录提交到指定项目。`/api/v1/memory/add` 写入 L1 时将 `content` 作为一条用户消息提交。同一会话的写入可以使用 `sessionId` 关联。这个模式直接调用云端网关的 `/api/memmy/project-memory/add`，无需桌面 Backend 或目录绑定，写入目标固定为配置中的项目。

响应中的 `projectMemory.submissions[].task_id` 表示云端已受理。网关未确认时本地写入保留，接口返回错误。输入 Token 超限会返回 HTTP 413，提示缩短或拆分内容。丢失回执时评测脚本可以重试同一请求。重试轮次时保持 `sessionId` 和 `turnId`，重试单条写入时保持 `adapterId`、`requestId` 和请求内容。主题、决策等项目记忆由云端后台整理。

## 宿主与轮次事件

已接入 Memory 的宿主继续使用现有的 `/api/v1/sessions/open`、`/api/v1/turns/start` 和完成事件。打开会话时用 `meta.launchFolder` 传启动目录，只有工作区目录列表时传 `meta.workspaceRoots`。部分宿主要到首条提问时才能读到启动目录，可以在该轮的 `contextHints.workspaceDir` 中补传。首轮检索后，会话位置固定。

直接接 Backend 的调用方可使用下表。以下接口均为 POST，公共参数是 `source, conversation_id`。同一轮的检索和写入使用相同的 `turn_id`。原生宿主的完成事件 ID 与检索 ID 不同时，钩子另传 `recallTurnId`。

| 路径 | 专用参数 | 响应 |
| --- | --- | --- |
| `/sessions/open` | `cwd?` 为宿主报告的启动绝对路径，`workspace_id?` 为 Memmy 工作区 ID。只有工作区根目录列表时可传 `workspace_roots[]` | 固定会话归属，返回 `ok` |
| `/index` | `size?`，每个项目默认 8 | `projects[], degraded[]` |
| `/validate` | `turn_ids`，单批最多 128 轮 | `scopes[]` 只返回仍可访问的轮次摘要。复查原绑定和云端成员权限，不重新搜索或排序 |
| `/search` | `turn_id, query, limit?, include_index?`。每组默认 10 条，最多 30 条 | `project_mem` 按类型返回候选，并附 `degraded[]`。自动检索在首轮和压缩后的检索中附最近主题索引 |
| `/add` | `turn_id, submission_id, messages[], domains?`。目标取本轮开始时确定且仍有效的绑定 | `submissions[]`，含 `project_id, submission_id, status`，受理后含 `task_id`。受理状态未知时 HTTP 202 |
| `/import` | 用户确认后传 `confirmed=true, submission_id, project_ids[], messages[], domains?`。按同一来源会话提交 | 仅导入指定且仍绑定的项目，按消息时间排序，每批最多 38,000 token。返回逐项目、逐批受理结果 |
| `/sessions/compacted` | 公共参数 | 下一次自动检索重新取索引 |
| `/read` | `turn_id, memory_id, source_read?` | 根据本轮授权范围与检索引用定位项目。旧调用方也可传 `project_id` |

消息支持 `user`、`assistant`、`tool` 和 `system`。`assistant.tool_calls` 保存名称和输入，`tool.tool_call_id` 关联调用，`tool.content` 保存输出。新轮次缺少 `chat_time` 或消息 ID 时服务会补齐，重试沿用首次记录，提交到网关时使用字段 `id`。历史导入逐条传原始时间和稳定 ID。

Memmy 的 `memmy_memory_search` 返回混排结果。主题、决策、经验和时间线保留网关原始 ID，例如 `topic_xxx` 和 `decision_xxx`。这些 ID 可直接传给 `memmy_memory_get`，由 Backend 定位当前轮次的项目并通过网关访问 MemOS 的 `GET /get/memory/{memory_id}`。消息也保留原始 ID，来源会话由本轮引用解析。窗口和消息可用 `source_read` 读取原始字段。相同 ID 指向多个来源时，Backend 返回冲突。

### 实时写入图片

本机 `POST /api/project-memory/add` 接受 JSON，请求体上限为 10 MiB（含 Base64 和其他字段）。先调用 `/search` 确定本轮项目范围，再使用相同的 `source`、`conversation_id` 和 `turn_id` 提交。以下示例包含一张 1×1 的 PNG 图片。

```json
{
  "source": "codex",
  "conversation_id": "session-1",
  "turn_id": "turn-1",
  "submission_id": "submission-1",
  "messages": [
    {
      "role": "user",
      "content": [
        { "type": "text", "text": "请看这张图片" },
        { "type": "image_url", "image_url": { "url": "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=" } }
      ]
    }
  ]
}
```

仅 `user` 可传非空的 `content` 数组，支持纯图片和多张图片。手动写入同一路径时，传 `source`、`cwd`、`memory_id`、`chat_time` 和顶层 `content`，也可选传 `conversation_id`。图片须使用 PNG、JPEG、GIF 或 WebP 的 Base64 数据 URL。接口不读取文件路径、不下载外部链接，也不接收 multipart 表单。重试时应保留原内容和提交 ID，包括每张图片。

会话自动同步和实时写入都会从用户提问中提取图片。支持完整的 `data:image/…;base64,…` 和带有上述四种图片文件头的连续裸 Base64。所有语言都使用英文占位符，例如 `请比较 [image 1] 和 [image 2]`。每条用户消息从 1 开始编号，对应消息中 `image_url` 的顺序。重复引用同一张图片沿用原编号，图片数据只附带一次。分片时保留原编号和完整占位符。图片字节计入请求大小，客户端计算文本 Token 时只计占位符和消息结构。

内置 Agent 在 `/api/v1/turns/start` 返回 `projectImagesEnabled=true` 时，才会把当前用户消息内嵌的图片放入完成事件的 `projectImages` 数组。检索和普通轮次记忆使用文字占位符。图片超过请求或后台队列预算时，Agent 保留文本。向云服务提交前仍会检查本轮绑定和任务分享设置。`/api/v1/memory/add` 和 `/api/project-memory/import` 仍接收文本，写入项目记忆时也会提取用户文本中的图片。

Codex 个人记忆 Hook 同样按本轮的 `projectImagesEnabled` 决定是否提交图片。Memory 安装的 Hook 在 Stop 时只把会话、轮次、记录路径和本轮授权等元数据交给本地队列。队列读到 `task_complete` 后，先保存带占位符的本地记忆，再把图片交给项目写入流程。需要重试时，队列保留原有图片顺序，完成或过期后清空载荷。Backend 安装的 Hook 仍通过 `/api/v1/source-turns/complete` 直接提交。两种方式都在脱敏前提取用户图片，超出请求大小限制时只提交文本。

## 混排与评测

自动召回和工具检索共用同一套混排。宿主可以传 `limit` 作为本轮 Top K，未传则采用本地检索默认值。项目混排的 Top K 上限为 30。

两路并行检索。项目侧把 Top K 传给网关，再从返回的各类项目记忆合计取最多 Top K 项。最近主题索引可补足项目候选。本地侧最多提供 `ceil(Top K × 1.5)` 个实际注入段落。两路候选交给同一个 LLM 判断相关性并统一排序，保留模型认可的前 Top K 项。模型只认可少量候选时，按实际数量返回。

混排正文合计最多 3,000 token。本地段落放不下时会跳过，项目段落会尝试缩短。模型不可用时会采用精确匹配与召回名次排序。没有项目候选时使用本地检索流程，本地检索暂时不可用时仍可对项目候选排序。

`/api/v1/turns/start` 的 `injectedContext.markdown` 是宿主本轮收到的文本。混排时 `projectMemory.selectedIds` 和 `blocks` 采用 LLM 排序，`header` 是开头的历史证据使用说明，`followUp` 保存取详情和补搜提示，`tokenEstimate` 包含正文和两处提示。`sourceMemoryIds` 记录本地记忆。统一评测可以按轮次将这些字段与宿主的实际提示、回答和用量关联。

内置 Agent 每个新用户轮次检索一次。本地与项目候选按统一排序组成一个 Markdown 块，工具提示位于末尾。普通查询中的历史工具消息在初选时按 0.25 加权，正文预览最多 64 token，ID 仍可用于取原文。明确查日志、排错或查历史原文时保留完整候选。当前工具的真实输出继续使用 Agent 原有的工具结果压缩机制。

同一轮工具续调不重新混排、不追加同一段召回，也不改短已注入的工具记忆。历史记忆随所属用户消息保留，历史裁剪或摘要移除该消息时一起移除。新轮次重新召回相同证据时，历史段落仍归原轮次，只有当前 `active_turn_id` 对应的记忆可作为当轮依据。

混排正文只保存在当前会话的进程内，持久化消息只含不透明标记。发模型前通过本地 `/api/v1/project-memory/validate` 批量校验旧快照和续调快照。校验包含账号、原轮次项目绑定、成员权限以及本地记忆可见性。后台为普通记忆补充元数据不影响原文，用户记忆和导入技能还核对内容版本。权限失效、校验失败或进程重启时不恢复旧混排正文。纯本地记忆沿用主分支的持久化方式。

## 网关联调

Backend 使用当前账号的 Bearer 凭证访问 `/api/memmy/project-memory`。云端返回 `{code: 0, data: ...}`。读写错误使用 HTTP 状态码。云端负责项目成员权限、项目到 MemOS 空间的映射和主题整理。

- `POST /search` 和 `POST /index` 使用非空 `project_ids[]`，超过 20 个项目分批。检索另传 `conversation_id, query, domains?, limit`。主题、窗口和索引项均需带 `project_id`。
- `POST /add` 每次只提交一个项目，带 `project_ids, submission_id, source, conversation_id, messages, domains?`。每个项目有独立、稳定的提交 ID。已受理的结果需返回 `task_id, status`。
- 响应丢失时，Backend 用 `GET /submissions/{submission_id}?project_id=…` 复查。返回任务 ID 表示已受理，只有明确返回 `status="not_accepted"` 才重发。这是待与真实网关确认的接口。待确认的提交保存在本机，后台复查前再次检查账号和绑定。
- 主题列表走 `POST /topics`，分页参数放在 JSON 中。详情、整理状态和按 ID 读取沿用本机 GET 路径。详情使用当前账号在线获取。

在仓库根目录运行 `node scripts/mock-project-memory-gateway.mjs`，再用 `MEMMY_PROJECT_MEMORY_GATEWAY_URL=http://127.0.0.1:4198` 启动桌面 Backend，即可单独替换项目记忆网关。模拟网关在进程内保存数据，将一轮提问和回复映射为一个主题，支持写入、检索、主题详情和状态回查。客户端与模拟网关的端到端用例可用 `npx vitest run tests/smoke/project-memory.test.ts` 运行，无需真实账号。
