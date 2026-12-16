# Codex 研究笔记

## 为什么 Codex 的数据库叫做 `state_5`？

`state_5.sqlite` 里的 `5` 原本是 **Codex 状态库的文件版本号**。它现在是固定文件名的一部分，不是 SQLite 的版本，也不代表数据库只执行到了第 5 次迁移。

- **为什么有编号？** 早期 Codex 用 `STATE_DB_VERSION` 拼出 `state_<版本>.sqlite`。SQLite 功能还在开发时，提高编号可以让 Codex 换一个库，从会话日志重新回填，而不用为每次变化维护旧库兼容性。见 [PR #10623](https://github.com/openai/codex/pull/10623)。
- **为什么恰好是 5？** 2026 年 2 月，[PR #11581](https://github.com/openai/codex/pull/11581) 把 `STATE_DB_VERSION` 从 `4` 改成了 `5`，但没有公开说明这次递增的具体原因。
- **为什么后来没继续递增？** 2026 年 5 月，[PR #21847](https://github.com/openai/codex/pull/21847) 移除了靠换文件名重建数据库的机制，将 `state_5.sqlite` 固定为状态库文件名，后续通过原地迁移更新数据库结构。

Agent Insights 的 [`STATE_DB_NAME`](../../src/codex/catalog.ts#L37) 沿用了 Codex 上游的文件名，不是本项目定义的版本号。[本机文件布局](../stage-0/codex.md#L9) 记录了状态库、会话名称索引和 rollout 日志各自的用途。

## 如何理解 Codex 的线程的概念？

**Codex 的线程（Thread）是一条有独立 ID、可以接着聊的对话。** 它不是操作系统线程，也不是一次模型调用。今天让 Codex「解释目录代码」，明天恢复同一条对话让它「补个测试」，这是同一个线程里的两个轮次。

按 [Codex App Server 的定义](https://learn.chatgpt.com/docs/app-server#core-primitives)，可以分成三层：

| 层级 | 回答的问题 | 例子 |
| --- | --- | --- |
| Thread（线程） | 这是哪条对话？ | 维护 Agent Insights 的 Codex 目录 |
| Turn（轮次） | 这次请求做了什么？ | 「补个测试」及 Codex 为此完成的工作 |
| Item（条目） | 这轮里具体发生了什么？ | 用户消息、命令执行、文件修改、助手回复 |

**判断是不是同一线程，看 `threadId` 有没有变。** `thread/resume` 按原 ID 继续；`thread/fork` 从已有历史另开一条线程，使用新 ID，之后独立发展。子代理也有自己的线程 ID，可以继承父线程的部分历史，也可以先后参与父线程的多个轮次。派生关系回答「谁启动了谁」，fork 来源回答「继承了谁的历史」，两者不等同。

日常可以把主线程叫作「会话」，但 [App Server 协议](https://learn.chatgpt.com/docs/app-server#threads)里的 `thread.sessionId` 标识当前运行的会话树根，和标识具体线程的 `thread.id` 不是一回事。

**线程也不等于磁盘上的 rollout 文件。** Agent Insights 的 [目录实现](../../src/codex/catalog.ts#L243) 按逻辑线程 ID 汇总状态库、名称索引和本地 rollout 文件。状态库的 `threads.id` 回答「是哪条线程」，`rollout_path` 提供「优先打开哪份记录」的线索。在[本仓库的回退样本](../stage-1/threads.md#L64)中，同一个线程 ID 有过多份 rollout 文件。因此，`thread/fork` 的「新线程」有新 ID，而回放界面的「物理分支」可能只是同一条线程的不同记录。

## Codex 数据目录的结构是怎么样的？

Codex 的本地数据根目录由 `CODEX_HOME` 指定。未设置时，Windows 通常使用 `%USERPROFILE%\.codex`，macOS 和 Linux 通常使用 `~/.codex`。这里说的是用户级数据目录，不是项目中用于放置项目级配置的 `.codex/`。

以下是 2026-12-16 在 Windows 上仅按文件名核对的主要条目，不是所有版本和配置都通用的固定清单：

```text
.codex/
|-- config.toml                       # 用户级配置：模型、权限、MCP 等
|-- auth.json                         # 文件模式下的登录凭据，不要分享
|-- sessions/
|   `-- YYYY/MM/DD/
|       `-- rollout-*.jsonl[.zst]     # 按日期保存的会话事件日志
|-- archived_sessions/
|   `-- rollout-*.jsonl[.zst]         # 已归档的会话日志
|-- session_index.jsonl               # 线程 ID、显示名称、名称更新时间
|-- state_5.sqlite                    # 线程元数据、归档状态、父子关系等
|-- thread_history_1.sqlite           # 用于分页读取的线程历史
|-- logs_2.sqlite                     # 运行诊断日志，不是对话正文
|-- goals_1.sqlite                    # 持久化的线程目标
|-- memories_1.sqlite                 # 记忆功能相关数据
|-- queue_1.sqlite                    # 等待处理的用户输入队列
|-- skills/                           # 技能相关文件
|-- rules/                            # 命令规则
`-- plugins/                          # 插件相关文件
```

SQLite 文件不一定都在根目录，Codex 支持用 [`sqlite_home`](https://learn.chatgpt.com/docs/config-file/config-reference#configtoml) 指定状态库位置。数据库旁的 `-wal` 和 `-shm` 是 SQLite 配套文件，不是另一份会话记录。`auth.json` 是否存在取决于凭据存储方式。

- **查有哪些对话、叫什么、谁派生了谁：** 看 `state_5.sqlite` 和 `session_index.jsonl`。前者的 `threads.id` 标识逻辑线程，`thread_spawn_edges` 记录父子关系；后者主要补充显示名称。
- **查某一轮实际发生了什么：** 看 `sessions/` 或 `archived_sessions/` 下的 rollout。JSONL 一行一条记录，`.zst` 是 Zstandard 压缩版本。用首条 `session_meta.payload.id` 对照 `threads.id`。同一线程可能对应多份 rollout，不要把文件数当成线程数。

更多实测信息见[本机文件布局与字段对照](../stage-0/codex.md#L9)。

## Codex 官方逻辑是怎么加载历史会话的？

以本地 Codex App Server 为例，「找会话」「回看历史」「接着聊」是三条不同的读取路径。以下行为以 [App Server 接口文档](https://learn.chatgpt.com/docs/app-server#threads)和上游实现为准，旧版本可能不同。

| 目的 | 接口 | 读取方式 |
| --- | --- | --- |
| 找到旧会话 | `thread/list` | 主要查状态库中的线程元数据；默认路径可扫描 rollout 来补齐或修复目录信息 |
| 回看旧会话 | `thread/read`、`thread/turns/list`、`thread/items/list` | `thread/read` 可只取摘要，不恢复线程；分页模式从 `thread_history_1.sqlite` 中由 rollout 生成的视图读取轮次和条目，该视图可以重建 |
| 接着聊 | `thread/resume` | 按原 `threadId` 恢复，从选定的 rollout 重建模型上下文并准备追加新记录；`excludeTurns: true` 只省略响应里的历史轮次，不会清空模型上下文 |

恢复时，[上游路径解析](https://github.com/openai/codex/blob/main/codex-rs/thread-store/src/local/thread_rollout_resolver.rs)优先考虑正在写入的 rollout，再看状态库记录的路径。旧式线程或缺少索引记录时，可以按条件扫描会话目录，并在允许时查归档目录。对状态库已识别的分页线程，选定文件不可用时不能随便回退到同 ID 的旧文件：`thread/revert` 可以保留 `threadId`，但换一份 rollout。

找到文件后，[上下文加载器](https://github.com/openai/codex/blob/main/codex-rs/thread-store/src/local/model_context.rs)会核对首条元数据里的线程 ID。旧式线程走全量读取路径；分页线程会沿 rollout 的继承边界从末尾反向读。若最新压缩记录具备可用的替代历史和窗口编号，就能以它为检查点，再[重放后续记录](https://github.com/openai/codex/blob/main/codex-rs/core/src/session/rollout_reconstruction.rs)；否则继续向前读取。比如界面仍能翻到第 1 轮，但下一轮模型看到的可能是前 20 轮压缩后的历史，加上第 21 轮及之后的记录。

### Agent Insights 的逻辑和官方有什么不同？

**Codex 既能回看历史，也能恢复线程继续执行；Agent Insights 只做只读回放。** 因此，两者对目录、分支和历史内容的取舍不同。

| 环节 | Codex 官方 | Agent Insights |
| --- | --- | --- |
| 列出会话 | `thread/list` 主要查状态库，默认路径可扫描 rollout 补齐或修复元数据 | [目录读取](../../src/codex/catalog.ts#L243)合并状态库、名称索引和文件扫描结果，不回写 Codex 数据。缺文件的线程仍可列出，但不能打开回放 |
| 选择分支 | 优先用正在写入的 rollout，再查状态库记录的路径。已知分页线程的选定文件不可用时，不会扫描并换成同 ID 的旧分支 | [首选分支](../../src/codex/catalog.ts#L209)只有一个文件候选时直接选它；有多个时，用状态库 `rollout_path` 的文件名匹配。匹配不了就[让用户选](../../src/web/server/codex.ts#L64)，不按修改时间猜 |
| 加载历史 | 界面可通过分页接口回看；`thread/resume` 从选定 rollout 重建模型上下文，必要时以压缩检查点为起点 | 不调用 `thread/resume`，也不查 `thread_history_1.sqlite`。[来源加载](../../src/codex/source.ts#L192)沿 `history_base` 核对并拼接历史前缀，再将所选主分支和可核验的直属子代理记录生成[回放快照](../../src/codex/replay.ts#L135)。压缩只是时间线事件，不是回放的起点 |

**例子：** 回退后状态库指向新 rollout，但磁盘上只剩旧 rollout。对已知的分页线程，官方不会用旧文件冒充当前历史继续执行；Agent Insights 仍可能打开那份唯一可读的旧记录。能回看这份记录，不等于 Codex 会从这里继续。

还有一个目录兼容性差异：[项目当前只读打开](../../src/codex/catalog.ts#L110) `CODEX_HOME` 根目录下的 `state_5.sqlite`，不解析 Codex 的 `sqlite_home`。如果状态库移到了别处且根目录没有可用状态库，官方仍可能正常读取，项目则降级到名称索引和文件扫描。

## 如何从 rollout 文件名读懂 `readCatalog` 的分支？

### 文件名和两个 ID

本项目的[文件名匹配规则](../../src/codex/rollout.ts#L14)是 `rollout-YYYY-MM-DDTHH-mm-ss-<逻辑线程UUID>[_<物理文件UUID>].jsonl[.zst]`。方括号表示可选，不是文件名的一部分；`rollout` 后是连字符，两个 UUID 之间才用下划线。`.zst` 表示 JSONL 的 Zstandard 压缩版本，不是 ID 的一部分。

假设同一条对话回退后保留了旧、新两份日志。下面用 `T` 和 `B` 简称两个合成 UUID：`T = 123e4567-e89b-12d3-a456-426614174000`，`B = 123e4567-e89b-12d3-a456-426614174001`。

```text
rollout-2026-01-02T03-04-05-123e4567-e89b-12d3-a456-426614174000.jsonl
rollout-2026-01-02T03-10-00-123e4567-e89b-12d3-a456-426614174000_123e4567-e89b-12d3-a456-426614174001.jsonl.zst
```

- **逻辑线程 ID** 回答「这是哪条对话」。目录扫描取第一个 UUID，所以两份文件都归入 `T`，只生成一条目录项。打开回放时，项目还会用文件内的线程元数据核对身份，不只相信文件名。
- **物理文件 ID** 回答「选的是哪份日志」。有第二个 UUID 时取第二个，否则复用第一个。所以旧文件的物理 ID 是 `T`，新文件是 `B`。这是从名字解析出的标识，不是文件路径，也不保证磁盘上没有同 ID 的副本。`history_base.thread_id` 虽然字段名含 `thread_id`，在项目的历史拼接逻辑里却用来定位提供前缀的物理文件。

### 候选路径、分支路径和首选分支

[目录扫描](../../src/codex/source.ts#L82)用同一批文件建立两份索引。`fileIndex.threads.get(T)` 从对话出发，找到归入 `T` 的所有**候选路径**，也就是 `readCatalog` 中的 `paths`。`fileIndex.physical.get(B)` 从文件标识出发，找到所有声称自己是 `B` 的路径。两份索引都保存从 `sessions/` 和 `archived_sessions/` 扫到的实际绝对路径。

只有物理 ID 在整个文件索引里恰好对应一条路径，候选路径才会进入 `branches`。这里的**分支路径**是 `IFileBranch.path`，指向用户选择该分支时开始读取的末端 rollout；`IFileBranch.id` 才是物理文件 ID。分支路径原样来自扫描结果，不从数据库里的 `rollout_path` 构造，也不代表整条历史都在这一个文件中。如果新文件通过 `history_base` 引用了旧文件，回放时再读取旧文件指定的前缀。

| 磁盘和状态库的情况 | 候选路径 `paths` | 可选分支 `branches` 和首选 `preferred` |
| --- | --- | --- |
| 旧、新文件各一份，库里的 `rollout_path` 指向新文件的旧位置，且不带 `.zst` | `T` 的旧路径和 `B` 的新路径 | 两条分支都可选。忽略目录、大小写和 `.zst` 后，库里的文件名仍匹配 `B`，因此 `preferred = B` |
| 同样有两份文件，但库里没有可匹配的路径 | 仍是两条 | 两条分支都可选，但没有首选，由用户选择；不按文件时间猜测 |
| 新文件又多了一份同 ID 的未压缩副本 | 三条，其中两条的物理 ID 都是 `B` | `B` 无法唯一定位，两条 `B` 路径都不成为分支；只剩 `T` 可选，首选为 `T` |
| 没扫到文件，但状态库或名称索引还记着 `T` | 空 | 仍可列出线程，但没有分支路径，也没有首选 |

因此，[`readCatalog`](../../src/codex/catalog.ts#L243)的关键顺序是：**先按逻辑线程 ID 收集候选路径，再按物理文件 ID 排除冲突，最后从可选分支中选默认项**。`preferred` 存的是分支 ID，不是路径；数据库里的 `rollout_path` 在这里是多分支时的线索，不是直接打开文件的指令。