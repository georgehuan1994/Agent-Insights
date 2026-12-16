# Codex 会话数据与解析

## 第一章　Codex 概述

### 编程代理

Codex 是 OpenAI 的编程代理。开发者可以把一项工作交给它，例如「检查库存统计，修复空列表的合计值并运行测试」。Codex 能在获得权限的工作环境里查找代码、读取文件、修改程序和运行测试，再根据执行结果决定下一步工作。

这项任务涉及三个可以分别观察的对象。**模型**根据收到的内容生成回复或提出工具调用。**代理运行时**负责准备模型输入、安排工具运行、收集结果和保存进度。**客户端**提供输入框、对话列表、审批界面和执行过程的展示。在终端里，客户端可以是一个交互式文字界面。在编辑器里，客户端还可以提供当前文件和选区。

假设库存统计的测试报告显示，空列表没有得到预期的合计值 0。模型先提出读取统计函数，运行时执行读取，把源码送回模型。模型接着提出修改，运行时应用修改，再运行测试。测试结果返回后，模型才有依据写出总结。最开始的一句话和最后的一段答复之间，已经发生了几次独立的数据交换。

```mermaid
sequenceDiagram
    participant U as 开发者
    participant R as 代理运行时
    participant M as 模型
    participant T as 工具
    U->>R: 提交库存统计任务
    R->>M: 发送任务和项目上下文
    M-->>R: 请求读取统计函数
    R->>T: 读取 inventory.js
    T-->>R: 返回源码
    R->>M: 交回读取结果
    M-->>R: 请求为合计函数添加初值
    R->>T: 应用补丁
    T-->>R: 返回修改结果
    R->>M: 交回修改结果
    M-->>R: 请求运行测试
    R->>T: 运行库存测试
    T-->>R: 返回测试报告
    R->>M: 交回测试报告
    M-->>R: 总结修改和验证结果
    R-->>U: 展示答复
```

这类反复生成、执行和反馈的过程称为**代理循环（Agent Loop）**。保存循环中的记录有两个直接用途。开发者关闭窗口以后，可以重新查看测试过程。开发者再提出「给负库存补一条测试」时，运行时可以利用此前的工作继续处理。前者要求读出可展示的历史，后者要求准备适合下一次模型调用的内容。两条读取路径会用到同一份历史中的不同部分。

### 产品沿革

Codex 这个名称曾经指向不同层次的技术。早期资料中，Codex 的输入和输出常常是自然语言与代码。今天的一次 Codex 任务还涉及执行环境、文件、进程和多次模型调用。理解这段变化，有助于确定一份历史资料究竟在描述哪种数据。

| 时间 | 产品里程碑 | 会话数据的背景 |
| --- | --- | --- |
| 2021 年 8 月 10 日 | OpenAI 介绍最初的 [Codex 模型](https://openai.com/index/openai-codex/) | 模型把自然语言转化为代码。这个阶段的模型说明不定义今天的本机会话格式 |
| 2025 年 4 月 16 日 | 发布开源的 [Codex CLI](https://openai.com/index/introducing-o3-and-o4-mini/) | 终端里的代理直接在用户计算机上工作，工作目录和本地工具成为理解一次任务的重要背景 |
| 2025 年 5 月 16 日 | [云端软件工程代理](https://openai.com/index/introducing-codex/)进入研究预览 | 多项工作可以在彼此隔离的云端环境里执行。任务的发起设备和执行设备可以不同 |
| 2025 年 8 月至 10 月 | 推出 [IDE 扩展并整合本地与云端工作流](https://openai.com/index/introducing-upgrades-to-codex/)，10 月 6 日[正式发布并推出 SDK](https://openai.com/index/codex-now-generally-available/) | 终端、编辑器、自动化程序都可以成为任务入口，客户端界面不再足以说明记录来源 |
| 2026 年 2 月 2 日、3 月 4 日 | [Codex 桌面应用](https://openai.com/index/introducing-the-codex-app/)先后登陆 macOS 和 Windows | 多个任务可以并列管理，已有本地历史可以在另一种界面中继续，同一仓库可以有多个工作目录 |
| 2026 年 7 月 9 日 | [桌面应用 26.707](https://learn.chatgpt.com/docs/changelog) 将 Codex 并入 macOS 和 Windows 的 ChatGPT 桌面应用 | 旧资料中的 Codex app 和新版桌面界面可以指向同一批本地历史。普通聊天和编程任务仍需按实际入口与环境区分 |

### 本地存储的演进

本机曾经只有少量短会话时，逐个打开文件就能得到不少信息。随着文件增长，列出几百条对话、翻到某轮的执行条目、恢复一段很长的历史，分别有了不同的读取成本。Codex 逐步引入了名称索引、状态库、历史分页和跨文件的历史引用。

以下日期取自官方代码仓库的合入记录，按 UTC 记载。代码合入、客户端发布和某台设备开始写出新格式可能相隔一段时间。

| 合入时间 | 变化 | 阅读旧记录时的意义 |
| --- | --- | --- |
| 2025 年 9 月 9 日至 11 日 | 引入 [RolloutItem](https://github.com/openai/codex/pull/3380)，加入[上下文压缩与轮次上下文](https://github.com/openai/codex/pull/3444) | 一份日志可以交错包含会话身份、模型交互、运行事件和上下文状态 |
| 2026 年 1 月 28 日至 30 日 | 引入 [SQLite 元数据及回填](https://github.com/openai/codex/pull/10004)和[会话命名](https://github.com/openai/codex/pull/8991/files) | 可以先读目录资料再打开长日志，名称发生变化也有独立记录 |
| 2026 年 6 月 1 日、22 日 | 支持[读取压缩文件和追加前还原](https://github.com/openai/codex/pull/25087)，保存[恢复时需要的根会话标识](https://github.com/openai/codex/pull/29327) | 历史文件可以换一种容器保存，重新启动后也能维持多代理之间的会话归属 |
| 2026 年 7 月 10 日至 18 日 | 增设[分页历史库](https://github.com/openai/codex/pull/32234)、[可重建的轮次和条目表](https://github.com/openai/codex/pull/32923)及[继承历史的位置](https://github.com/openai/codex/pull/33930) | 展示一页记录可以直接查表，一条历史的开头也可能保存在另一份文件里 |
| 2026 年 8 月 13 日 | 实现[分页历史的持久化回退](https://github.com/openai/codex/pull/38292) | 同一条对话在回退前后可以对应不同的日志文件 |
| 2026 年 9 月 24 日 | [本地新线程默认采用分页历史](https://github.com/openai/codex/pull/47900) | 新旧模式可以在同一台设备上并存，读取旧记录时仍需检查模式和字段 |

本文着重解读持久化的本地会话。运行机制以 2026 年 12 月核对的官方文档和 OpenAI 公开实现的提交 `93fa3c4db59f` 为基准。实测材料来自 Windows 上不同版本留下的记录，案例中注明观察日期或写入版本。源码说明特定版本采用的办法，样本说明实际留下的结果。读到其他版本时，优先核对该文件的元数据和实际字段。

## 第二章　客户端与运行环境

### 命令行客户端

命令行界面（Command Line Interface，CLI）从一个工作目录启动。假设开发者在 Windows 终端中进入 `D:\demo\inventory`，运行 `codex`，然后输入库存统计任务。该路径提供了查找项目文件的起点。保存对话的用户数据目录通常在另一个位置。关闭终端窗口后，已经写入磁盘的对话仍可再次打开。

交互式客户端允许开发者选择已有对话继续工作。下面列出几种互相独立的入口。这里的标识是教学示例，实际使用时应取自当前设备上已有的对话。

| 命令 | 作用 |
| --- | --- |
| `codex resume` | 打开已有会话的选择界面 |
| `codex resume --last` | 继续当前工作目录范围内最近的会话 |
| `codex resume --last --all` | 把最近会话的选择范围扩展到其他工作目录 |
| `codex resume 019b6000-1111-7000-8000-000000000001` | 指定一条已保存的对话继续 |
| `codex fork 019b6000-1111-7000-8000-000000000001` | 从指定对话的历史开始另一条对话 |

非交互式入口 `codex exec` 适合由脚本发起任务。加上 `--json` 后，终端标准输出按行发出机器可读的事件。加上 `--ephemeral` 则可以运行一次不保存本机会话日志的任务。终端输出与磁盘文件都可能采用一行一个 JSON 对象的形式，但各有自己的事件种类和用途。判断数据格式的第一步是确定取得数据的渠道。运行参数的具体含义见 [CLI 命令参考](https://learn.chatgpt.com/docs/cli/reference)。

### 桌面客户端

桌面端围绕项目组织多条对话。已有的 CLI 和 IDE 扩展会话可以在桌面端继续。在支持的 macOS 和 Windows 环境中，CLI 内的 [`/app` 命令](https://learn.chatgpt.com/docs/developer-commands?surface=cli)可打开已安装并运行的桌面应用，接续当前会话。一次从终端到桌面的切换可以保留原对话的身份。

桌面中的项目还要区分实际工作位置。**本地目录（Local）**直接使用当前检出的文件。**工作树（Worktree）**借助 Git 在另一个目录检出一份工作副本，可以在不打扰原目录未提交修改的情况下尝试另一种修复方案。两者都可以在同一台电脑上运行。[运行环境说明](https://learn.chatgpt.com/docs/environments/modes)列出了本地、工作树与云端的选择。

以库存项目为例，`D:\demo\inventory` 和 `D:\worktrees\inventory-fix` 可以共享 Git 仓库的提交历史，同时拥有不同的未提交修改。第一条对话在原目录读到失败用例，另一条在工作树运行测试。解释测试是否覆盖某次修改，需同时核对当时的工作目录和文件状态。仅有相同仓库地址或相同的分支名，证据还不充分。

### IDE 扩展

集成开发环境（Integrated Development Environment，IDE）可以把编辑器中的信息交给 Codex。开发者选中 `inventory.js` 的一段函数，再输入「处理空列表」，运行时收到的上下文中就可能有选区、文件名及相关代码。输入框中简短的一行文字只代表开发者直接输入的部分。

[Codex IDE 扩展](https://learn.chatgpt.com/docs/codex/ide)支持在编辑器中工作，也可以把任务委派给云端。当桌面端与扩展打开同一个项目时，两端可以接续同一条活动对话。开发者还可以通过[桌面输入框的 IDE 上下文开关](https://learn.chatgpt.com/docs/developer-settings?surface=ide)决定是否让 Codex 使用编辑器里打开的文件。分析一次修改时，应分别记录对话从哪里打开、编辑器提供了哪些上下文、工具实际在哪个环境运行。切换编辑器标签或重新打开对话本身都不会证明工具又执行了一次。

### 云端任务

[Codex Cloud](https://learn.chatgpt.com/docs/cloud) 在云端环境中准备任务所需的代码和依赖。开发者可以从网页、移动端或桌面端查看进度、继续任务和检查变更。以库存项目为例，云端任务可能从远端仓库中的某次提交开始，本机尚未提交的测试文件需要通过明确的同步途径进入相应工作区，才能参与那次测试。

云端任务的任务记录、云端工作文件和后来应用到本机的补丁应分别看待。把一份补丁应用到本机，可以让本地工作区出现对应修改。仅凭这份补丁无法确定云端执行了几轮对话、调用了几次工具，或者云端使用了哪种日志容器。公开接口未给出可供本地直接枚举的云端内部存储布局。下文出现的日期目录、SQLite 表和字节位置均限定于经核实的本地实现。

### 远程连接与移交

远程控制保留了原有执行主机。例如，开发者从手机查看办公室电脑上仍在运行的库存测试，测试进程和工作文件仍在办公室电脑。通过安全外壳协议（SSH）打开远程项目时，Codex 可以在远端启动应用服务（App Server）。这个服务负责接收客户端请求、管理对话并把执行进度传回客户端。此时远端用户的数据目录才是寻找相关本地日志的起点。

**移交（Handoff）**会在本地计算机和已连接的远程主机之间转移对话与 Git 状态。目标主机需要有匹配的项目，接收时可以创建或复用工作树。正在运行的答复会先中断。核对版本的[远程连接说明](https://learn.chatgpt.com/docs/remote-connections)将这种移交限定在支持的主机之间，未承诺目标机器沿用原目录、物理文件名或全部本地索引。这条路径也不同于把任务提交给 Codex Cloud。

因此，收到一份对话资料后，先确定任务的执行位置，再确定存储位置。用同一个账号登录两台设备，只能说明账号关系。要确认两台机器上各自保存的记录范围，仍需检查每台主机的会话身份、存储路径和可读历史。

## 第三章　会话与线程

### 会话（Session）

在 Codex 中，会话（Session）通常指围绕一项工作展开、可以接续的交流。例如，开发者先让 Codex 修复库存统计，关掉窗口，稍后重新打开原有对话补充测试，两段交流仍可属于同一会话。它可以跨越多次程序启动，也可以在不同界面中继续。

讨论具体字段时，产品给这个词加上了更精确的含义。例如，一条对话把检查测试的工作委派给一个子代理。子代理拥有自己的对话和执行记录，两者又共同参加一项工作。为了同时表达各自的身份和共同的来源，Codex 使用线程标识与根会话标识。

### 线程（Thread）

在 [App Server 协议](https://learn.chatgpt.com/docs/app-server) 中，线程是一条可以拥有多轮交互的对话。最初的对话称为根线程。每条线程有独立的 `thread.id`，当前会话树的根由 `thread.sessionId` 标识。根线程的两种标识相同。由它分叉出的线程可以持有新的线程标识，同时沿用原树的会话标识。

下图的字母用于代称完整标识。T 是库存任务的主线程，S 是被委派去检查测试的子线程，F 是开发者从先前对话分叉出来、用于尝试另一种修复的线程。图中的两条边表达不同的关系。

```text
T  库存统计                 thread.id = T    thread.sessionId = T
├── 派发给 S  检查测试       thread.id = S    thread.sessionId = T
└── 分叉为 F  尝试另一种修复  thread.id = F    thread.sessionId = T
```

通用唯一标识符（UUID）常写成由连字符分隔的五组十六进制数字，各组依次包含 8、4、4、4、12 位。当前 Codex 为新线程生成第 7 版 UUID（UUIDv7）。本文用下面一组匿名值贯穿库存示例。它们是为排版和核对设计的替代值，不用其中的数字推算时间。

| 代号 | 完整标识 | 所指对象 |
| --- | --- | --- |
| T | `019b6000-1111-7000-8000-000000000001` | 主线程，同时是这棵树的根 |
| B | `019b6000-1111-7000-8000-000000000002` | 主线程回退后新建的一份日志 |
| S | `019b6000-1111-7000-8000-000000000003` | 检查测试的子线程 |
| F | `019b6000-1111-7000-8000-000000000004` | 独立尝试另一种修复的分叉线程 |

B 没有出现在上面的会话树里。它代表存储层的一份文件，T 在更换日志后仍然是同一条线程。相反，S 和 F 各自拥有线程身份。后续要找出是谁委派了 S，还要看明确记录派生关系的字段。所有成员拥有相同的根会话标识，只能把它们归到同一棵树里。

### 轮次（Turn）

轮次表示线程中一次输入所引起的一段工作。开发者先输入「检查库存统计，修复空列表的合计值并运行测试」，收到总结后又输入「给负库存补一条测试」。在这条顺序交互的主线程中，第一段工作构成第一轮，补充测试构成第二轮。当前 Codex 生成的轮次标识也采用 UUIDv7。这里用 `turn_inventory_1` 等短字符串代指轮次标识，核对实际记录时使用完整原值。

第一轮可能包含一次读文件、一次修改和几次测试。模型可以在轮内生成多次响应，运行时也可以在同一轮仍然进行时接收补充指令。因而，按模型返回次数计数，或仅仅遇到一段用户角色文本就开始新的一轮，都会改变上述划分。确定实际边界时，要回到轮次开始与结束事件，核对各自的轮次标识。

### 条目（Item）

条目是轮次中能够单独描述的一项输入或输出。一条用户消息、一次命令执行、一批文件变更、一段助手答复都可以成为条目。假设开发者在输入后看到一条「正在读取文件」的提示，随后看到几十行输出，最后命令以退出码 0 结束。界面可能在同一个条目上持续更新进度。

条目和事件（Event）的区别在于观察角度。条目可以保存命令、状态和输出。事件说明在某个时刻发生了某种变化，例如命令开始、产生一段输出、命令完成。许多运行时事件共同描述一个条目的变化过程，最终写入磁盘的可能只有完成后的条目。

| 层次 | 库存任务中的对象 | 常见定位字段 |
| --- | --- | --- |
| 线程 | 修复库存统计的整条对话 | 接口的 `thread.id`，日志首条元数据中的 `payload.id` |
| 轮次 | 第一次修复和随后补充测试各有一个轮次 | `turn.id` 或 `turn_id` |
| 条目 | 运行一条测试命令 | 条目对象中的 `id`，与所在的线程、轮次一同保留 |
| 模型响应 | 根据读取结果决定下一步动作的一次生成 | 可用时查看 `response_id` |
| 工具调用 | 请求工具读取指定文件 | 调用及其返回中的 `call_id` |
| 物理记录 | 磁盘文件里的某一行 | 文件身份、从 1 开始的行号、可用时再记 `ordinal` |

这里只列出常用的定位方法。字段名 `id` 反复出现，需要连同它归属的对象阅读。`payload.id` 只有在外层记录声明为会话元数据时才有表中所述的线程含义。

### 客户端的数据结构

在客户端与 App Server 之间，线程可以包含轮次列表，一个轮次又可以包含条目列表。以下代码分别摘自 [`Thread`](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/app-server-protocol/src/protocol/v2/thread_data.rs#L202-L305) 和 [`Turn`](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/app-server-protocol/src/protocol/v2/thread_data.rs#L398-L424) 的 Rust 定义，只保留与身份和层级有关的字段。`struct` 声明一种结构，冒号右边写字段的类型。`Vec` 表示有序列表，`Option` 表示该位置可以没有值。

```rust
pub struct Thread {
    pub id: String,
    pub session_id: String,
    pub forked_from_id: Option<String>,
    pub parent_thread_id: Option<String>,
    pub turns: Vec<Turn>,
}

pub struct Turn<Item = ThreadItem> {
    pub id: String,
    pub root_turn_id: Option<String>,
    pub items: Vec<Item>,
    pub status: TurnStatus,
}
```

第二个声明中的 `Item = ThreadItem` 给出了列表元素的默认类型。线程里的 `id` 和轮次里的 `id` 分属两个层次。`root_turn_id` 还可以把子代理的工作连回最初发起任务的轮次。二者的完整声明都有 `#[serde(rename_all = "camelCase")]`，表示转换成接口 JSON 时，`session_id` 写成 `sessionId`，`parent_thread_id` 写成 `parentThreadId`。

以库存任务为例，下面是已加载第一轮的线程对象节选。这里只选取两个条目的类型和标识，它们之间还有其他执行条目。

```json
{
  "id": "019b6000-1111-7000-8000-000000000001",
  "sessionId": "019b6000-1111-7000-8000-000000000001",
  "turns": [
    {
      "id": "turn_inventory_1",
      "rootTurnId": "turn_inventory_1",
      "status": "completed",
      "items": [
        { "id": "u1", "type": "userMessage" },
        { "id": "cmd2", "type": "commandExecution" }
      ]
    }
  ]
}
```

数组下标从 0 开始。在这段节选中，`turns[0].items[1].id` 取得 `cmd2`。换成完整响应后，其他条目可能让 `cmd2` 出现在不同下标。标识用于认出同一个条目，下标仅标出它在某个数组中的位置。只请求线程摘要时，`turns` 还可能是空数组，完整轮次要另行读取。

### 上下文（Context）

上下文是模型在一次生成时能够利用的信息。它可以包含基础指令、项目说明、当前任务、此前的消息、可用工具和工具返回的内容。模型一次能够处理的规模有限，这个限制称为上下文窗口（Context Window）。规模常以 Token 计量。Token 是模型切分文本等输入时使用的单位，无法按固定的汉字数或字节数换算。

在库存任务结束时，开发者可以翻到最早的测试输出。长时间工作后，运行时可能已经把这段输出压缩为「空列表测试曾失败，修复后通过」这样的摘要。显示历史和下次模型输入由此出现差异。读到磁盘上的原始输出，能够证实它曾被记录。要进一步判断后来一次模型调用能够利用的内容，还需要检查压缩边界、保留内容和后续追加记录。

### 三种观察位置

**客户端协议**传递请求、结果和实时通知。App Server 可以把线程、轮次和条目提供给不同客户端。**持久化记录**由运行时选择保存，用于在进程退出后重新读出历史。**模型交互**则描述模型收到和返回的内容。下面以一次命令结束为例，把三个位置放在一起。

| 观察位置 | 可见信息 | 可以得出的结论 |
| --- | --- | --- |
| 客户端 | 命令条目完成，界面显示退出码 | 客户端收到了这次状态更新 |
| 持久化记录 | 一条完成事件，内含命令条目和计时字段 | 文件留下了这次命令完成时的状态 |
| 模型交互 | 一次工具调用返回，含调用标识和返回内容 | 这份结果与相应的工具调用有关，内容范围还受工具和运行时处理方式影响 |

三个位置可能共享部分标识，也可能使用不同的名称和粒度。[App Server 架构回顾](https://openai.com/index/unlocking-the-codex-harness/)介绍了客户端、协议和代理核心之间的分工。下面从持久化一侧进入，把对话对象逐一对应到实际文件。

## 第四章　本地数据目录

### 用户数据根目录

在本地运行时，Codex 通常把用户级数据放在 `~/.codex`。这里的 `~` 代表运行 Codex 的用户的主目录。Windows 上可能是 `C:\Users\demo\.codex`，macOS 上可能是 `/Users/demo/.codex`，Linux 上可能是 `/home/demo/.codex`。设置环境变量 `CODEX_HOME` 可以改变这一位置。终端、桌面进程和远程主机的环境变量可能不同。

项目目录里也可以出现 `.codex`。例如 `D:\demo\inventory\.codex\config.toml` 保存项目级设置，而 `C:\Users\demo\.codex\config.toml` 属于用户级设置。项目配置的加载还受项目是否受信任等条件影响。查找用户历史时以实际生效的用户数据根为起点。[高级配置说明](https://learn.chatgpt.com/docs/config-file/config-advanced)介绍了这两层目录的作用。

### 一台 Windows 主机的目录

下图依据 2026 年 12 月 17 日的本机目录制作。为便于跟踪同一对象，日期、用户目录和标识已替换，省去了其余日期分支、相同类别的重复文件以及与解析无关的条目。这棵树用库存任务串联实测到的同日双文件、子线程、普通压缩文件和归档文件。目录展示的是主线程委派检查工作的情形。为了逐行演算，另有一份只保留主线程独立修复过程的短例，两种情形各自计时。

```text
C:\Users\demo\.codex
├── config.toml
├── auth.json
├── session_index.jsonl
├── sessions
│   └── 2026
│       └── 12
│           ├── 09
│           │   └── rollout-2026-12-09T16-22-08-019b6000-1111-7000-8000-000000000005.jsonl.zst
│           └── 10
│               ├── rollout-2026-12-10T09-15-00-019b6000-1111-7000-8000-000000000001.jsonl
│               ├── rollout-2026-12-10T09-15-03-019b6000-1111-7000-8000-000000000003.jsonl
│               ├── rollout-2026-12-10T09-40-00-019b6000-1111-7000-8000-000000000001_019b6000-1111-7000-8000-000000000002.jsonl
│               └── rollout-2026-12-10T10-03-21-019b6000-1111-7000-8000-000000000004.jsonl
├── archived_sessions
│   └── rollout-2026-11-23T13-08-19-019b6000-1111-7000-8000-000000000006.jsonl.zst
├── state_5.sqlite
├── state_5.sqlite-wal
├── state_5.sqlite-shm
├── thread_history_1.sqlite
├── thread_history_1.sqlite-wal
├── thread_history_1.sqlite-shm
├── turn_metadata_1.sqlite
├── queue_1.sqlite
├── goals_1.sqlite
├── logs_2.sqlite
├── memories_1.sqlite
├── memories
├── plugins
├── rules
└── skills
```

先读 `10` 这一层的四个名字。上午 9 时 15 分的文件属于 T，紧接着的 `0003` 属于 S。9 时 40 分的文件仍然含有 T，后面多出一个下划线和 B。10 时 3 分的文件只带 F。按第一段 UUID 收集，四份文件分属三条线程。文件名本身还没有证明 S 的父线程和 F 的分叉来源，这两项关系需要查元数据。

**Rollout** 是 Codex 记录一次对话演进过程所用的日志。普通文件以 `.jsonl` 结尾，经过 Zstandard 文件压缩后以 `.jsonl.zst` 结尾。通常可以在 `sessions` 下按创建时的本地年月日找到它。观察上图的另外两份文件，9 日的压缩文件仍在活动目录中，11 月的文件位于归档目录的直属层。压缩描述文件怎样编码，归档描述线程处于哪一种管理状态。

### 归档与恢复

假设开发者在 12 月 10 日整理列表，将 11 月 23 日创建的那条对话归档。依据[本地归档过程](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/archive_thread.rs#L76-L127)，目标文件名保留原有时间和标识，位置从 `sessions\2026\11\23\` 变为 `archived_sessions\`。因此，即使已经知道归档发生在 12 月，也不能只在名称中查找 `2026-12`。

[取消归档](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/unarchive_thread.rs#L113-L159)时，运行时从文件名提取年月日，重新准备对应的日期目录。多个文件属于同一线程时，搬移过程还要区分当前选用的文件和其他关联文件。把对话移回活动目录只改变其管理状态，继续执行还需加载历史并接收新的输入。

### 同一线程的两份日志

实测的一组同日样本中，原日志有 507 行，后来的日志有 169 行。原文件名只有一个 UUID，新文件名在相同的 UUID 后追加第二个 UUID。两份文件的首条元数据都认领同一个线程。状态库中的 `rollout_path` 指向新的文件。

新文件还记录了一个由三项数据组成的历史位置。来源指向原文件，结束序号为 500，结束字节位置为 1,672,686。逐行核对原文件后，前 500 行恰好占用这些字节，第 500 行的序号为 499，新文件第 1 行的序号为 500。这里的序号从 0 开始，行号从 1 开始。

```text
原文件     第 1 至 500 行             第 501 至 507 行
          ├─────────────────────────┼───────────────┤
          │ 两条历史共用的部分         │ 仅在旧历史中    │
          └─────────────────────────┐
新文件                               └── 第 1 至 169 行
```

沿着新文件回看，读到的是 500 行旧记录和 169 行新记录，共 669 行。直接把两份文件接起来会得到 676 行，多出旧历史末尾的 7 行。只打开较新的文件又会漏掉前 500 行。对普通短对话而言，找到文件和找到整段历史常常是同一件事。这组样本给出了两者分离时可以复查的依据。

### 跨日保存的会话

同日样本展示了一条线程有两份日志的情形。再看一组跨日的 Windows 记录，以下称为 T2。2026 年 12 月 17 日复查时，原文件所在的日期目录有 25 份 Rollout，全部已经压缩。后继文件所在的日期目录有 29 份，其中 27 份已经压缩。按主线程身份和子文件里的 `parent_thread_id` 筛选，两个目录里分别有 4 份和 24 份与这组父子线程对应。

下图只截取这 28 份中的 9 份。为便于阅读，两个日期目录映射为 12 月 1 日和 2 日，时分秒与 UUID 均已替换。文件所在层级、命名形式、压缩状态、两个目录内各自的先后顺序和行数均按同一次观察保留。行数按解压之后的 JSONL 计算。

```text
sessions
└── 2026
    └── 12
        ├── 01
        │   ├── rollout-2026-12-01T10-00-00-019b7000-2222-7000-8000-000000000001.jsonl.zst  2,157 行
        │   ├── rollout-2026-12-01T10-01-00-019b7000-2222-7000-8000-000000000011.jsonl.zst  1,776 行
        │   ├── rollout-2026-12-01T10-01-10-019b7000-2222-7000-8000-000000000012.jsonl.zst  1,533 行
        │   └── rollout-2026-12-01T10-01-20-019b7000-2222-7000-8000-000000000013.jsonl.zst  1,117 行
        └── 02
            ├── rollout-2026-12-02T08-30-00-019b7000-2222-7000-8000-000000000001_019b7000-2222-7000-8000-000000000002.jsonl  9,121 行
            ├── rollout-2026-12-02T08-31-00-019b7000-2222-7000-8000-000000000021.jsonl.zst     76 行
            ├── rollout-2026-12-02T08-32-00-019b7000-2222-7000-8000-000000000022.jsonl.zst    283 行
            ├── rollout-2026-12-02T08-33-00-019b7000-2222-7000-8000-000000000023.jsonl.zst    202 行
            └── rollout-2026-12-02T18-00-00-019b7000-2222-7000-8000-000000000024.jsonl.zst    224 行
```

第一天的主文件有 2,157 行，另三份各有自己的线程标识。三个子文件的 `parent_thread_id` 和 `forked_from_id` 均指向末尾为 `0001` 的主线程。子文件的起始版本和原主文件一致，都是 `0.173.0-alpha.4.1`。第二天主文件多出第二个 UUID，创建版本变为 `0.174.0-alpha.17`。两个版本的文件共同构成一段可接续的历史。

第二天列出的四个子文件仍然以相同的主线程为父级。前三份没有声明分叉来源，最后一份同时声明了分叉来源。把子文件与主文件关联起来的依据就在这些字段中。只在最近的日期目录查找，会漏掉主线程的原文件和第一天的子线程。反过来，把某天的所有文件都作为一条对话的附件，又会纳入同一天的其他任务。这里也能直接看到，子线程日志与主线程日志并排存放，目录层级只表达日期。

### 数据库与辅助文件

SQLite 是一种把关系表存放在本地文件中的数据库。每张表有固定的列，每一行记录一个对象或一种关系。Codex 把几类读写目的不同的数据放进了不同数据库。以下表名取自同次检查中只读打开的数据库主文件。表结构可随迁移变化。

| 文件 | 样本中的表或内容 | 主要用途 |
| --- | --- | --- |
| `state_5.sqlite` | `threads`、`thread_spawn_edges`、`projects`、`project_roots` | 按线程查找工作目录、选中的日志、归档状态、项目与派生关系 |
| `thread_history_1.sqlite` | `thread_turns`、`thread_items`、`thread_history_projection_state` | 按页读取已经组织好的轮次和条目，记录处理日志的进度 |
| `turn_metadata_1.sqlite` | `turns`、`facts` | 样本按日志和轮次保存位置，并用序号、条目标识等定位相关事实 |
| `queue_1.sqlite` | `queued_items`、`queued_thread_revisions` | 保存排队中的条目和队列修订信息，排队与实际执行有时间差 |
| `goals_1.sqlite` | `thread_goals` | 保存线程目标、状态和预算等信息 |
| `logs_2.sqlite` | `logs` | 存放运行诊断记录 |
| `memories_1.sqlite` | `stage1_outputs`、`jobs`、`consolidation_progress` | 跟踪记忆生成与整理工作 |

[配置项 `sqlite_home`](https://learn.chatgpt.com/docs/config-file/config-reference) 可以把 SQLite 状态目录放到别处。存在会话日志却找不到上述数据库时，应检查实际配置和版本。数据库旁的 `-wal` 文件可以包含尚未合并回主文件的已提交变更，`-shm` 用于协调访问。只读取主文件得到的视图可能较旧。本章的表结构与历史样本可以相互核对，不能将该视图的行数视作实时总数。

`config.toml` 保存用户配置。凭据使用文件存储时可能出现 `auth.json`，解析会话无需读取其中的内容。`skills`、`plugins`、`rules` 保存会影响运行能力和行为的资源。今天安装的工具和规则可能与任务发生时不同。需要确定当时使用了哪些能力时，先找对应轮次里留下的配置、工具声明和执行事件。

以上目录也说明了三个常见的观察起点。按名称找到对话，可以先看名称索引和状态库。按某一轮翻阅已整理的消息，可查看分页历史。核对一次工具调用究竟留下了哪些原始字段，需要定位具体 Rollout 和记录位置。

## 第五章　会话索引

### 名称索引

在本地对话列表中，开发者通常记得的是「库存空列表修复」这样的名字，程序却需要一个稳定标识去定位对话。`session_index.jsonl` 将名称与线程 ID 联系起来。JSON 是用键值对表达对象的一种文本格式，JSON Lines（JSONL）约定每个物理行保存一个独立的 JSON 值。Codex 在这个索引中每行写一个对象。

下面是官方[名称索引实现](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/session_index.rs#L23-L69)中的条目定义。Rust 的 `pub` 表示公开。`String` 保存字符串，`ThreadId` 是带有线程身份语义的类型。

```rust
pub struct SessionIndexEntry {
    pub id: ThreadId,
    pub thread_name: String,
    pub updated_at: String,
}
```

下面三行模拟两条对话的命名过程。为突出追加顺序，保留了同一对话的前后两次名称。

```jsonl
{"id":"019b6000-1111-7000-8000-000000000001","thread_name":"库存统计","updated_at":"2026-12-10T01:15:08.100Z"}
{"id":"019b6000-1111-7000-8000-000000000004","thread_name":"库存统计","updated_at":"2026-12-10T02:03:24.200Z"}
{"id":"019b6000-1111-7000-8000-000000000001","thread_name":"库存空列表修复","updated_at":"2026-12-10T02:06:30.300Z"}
```

第一行给 T 命名。第二行给 F 取了相同的名字。第三行再次出现 T，记录的是一次改名。写入器在索引末尾追加名称更新。按 ID 找最近名称时，从末尾向前找有效的对应项，T 得到「库存空列表修复」，F 仍为「库存统计」。名称可以重复，名称记录也可以重复，仅凭三行文本无法推导出三条不同的对话。

`updated_at` 是这次名称更新的时间，末尾的 `Z` 表明这里使用协调世界时（UTC）。换算到中国标准时间需加八小时。第三行在当地时间 10 时 06 分 30 秒更新名称，无法据此把它解释成一次新提问。2026 年 12 月 17 日核对的一份索引中，164 行共有 152 个不同的 `id`。这两个数字分别描述索引的长度和它覆盖的线程数。没有命名记录的线程仍可存在于状态库和日志目录中。

### 消息历史

部分环境还会出现另一个文件 `history.jsonl`。它使用独立的[消息历史结构](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/message-history/src/lib.rs#L61-L73)。例如，同一句库存任务在消息历史中可以写成如下形式。

```jsonl
{"session_id":"019b6000-1111-7000-8000-000000000001","ts":1796865301,"text":"检查库存统计，修复空列表的合计值并运行测试"}
```

`ts` 表示从 1970 年 1 月 1 日 UTC 零点起经过的整秒数，称为 Unix 时间戳。`text` 是历史消息的文本。单凭这行消息无法恢复其后的模型调用和测试执行。配置项 `history.persistence` 控制这份消息历史的保存策略，检查完整执行过程还需查看 `sessions` 中的日志。同样以 `.jsonl` 结尾的文件，可以通过行内的字段组合区别开来。

### 状态库

`state_5.sqlite` 文件名中的 `5` 有一段具体的演变过程。2026 年 2 月 4 日引入[带版本号的文件名](https://github.com/openai/codex/pull/10623)，开发阶段可借助更换文件名重建数据库。2 月 12 日的一次[版本递增](https://github.com/openai/codex/pull/11581/files)把 `STATE_DB_VERSION` 从 4 改为 5。5 月 9 日，[数据库迁移机制调整](https://github.com/openai/codex/pull/21847)固定了状态库文件名，后续通过迁移逐步更新表结构。由此，同名的两个状态库可以拥有不同的列。

表结构描述了数据库能保存的字段。只读核对时可以先查询表结构，再根据现场存在的列选择要读取的字段。以下语句用于已经以只读方式打开的状态库。

```sql
PRAGMA table_info(threads);
PRAGMA table_info(thread_spawn_edges);
```

结果中，`name` 是列名，`type` 是声明的数据类型，`pk` 表明该列在主键中的位置。主键用于唯一定位表中的一行。实测 `threads` 的主键为 `id`，说明它围绕线程组织数据。一条线程可以对应多份日志，但这里只需一行就能指出当前选用的那一份。

### 线程表

在核对版本中，`threads` 包含身份、发现、执行环境和管理状态等字段。下表按用途安排阅读顺序。字段含义可以和官方的[线程元数据类型](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/state/src/model/thread_metadata.rs#L130-L199)对照。

| 字段 | 含义与读取方法 |
| --- | --- |
| `id`、`rollout_path` | 前者为稳定的线程标识，后者指示这条线程当前使用的日志路径。路径可以随回退或归档变化 |
| `history_mode` | 表示历史组织方式，例如 `legacy` 或 `paginated`。它影响文件解析和历史读取策略 |
| `cwd`、`project_id` | 记录工作目录和项目关联。工作树使同一项目有机会出现在不同目录 |
| `source`、`originator`、`thread_source` | 分别提供会话来源、发起方标记及线程用途分类。字段缺失时保留未知 |
| `cli_version`、`model_provider`、`model` | 描述记录版本和模型配置。需要定位某轮的实际模型时，还要看轮次上下文和响应用量 |
| `name`、`title`、`preview`、`first_user_message` | 显式名称、可用标题、列表预览和首条用户消息，各有独立用途，可能恰好拥有相同文字 |
| `created_at`、`updated_at`、`recency_at` | 创建、更新与用于近期排序的时间。样本中这组列采用 Unix 秒，对应的 `_ms` 列采用毫秒 |
| `archived`、`archived_at` | 表示归档标记和归档时间。归档时间描述管理操作，无法代替末轮结束时间 |
| `git_sha`、`git_branch`、`git_origin_url` | 保存可用的 Git 信息。未提交的文件状态还需要其他证据 |
| `agent_nickname`、`agent_role`、`agent_path` | 标识代理的昵称、角色和层级路径。核对父子身份时仍以线程标识为准 |

下面的查询针对库存主线程。只投影需要核对的列，可以避免把整个数据库中的私人文本带到结果里。这里的投影是指从一行的许多列中选择一部分。

```sql
SELECT id, name, history_mode, cwd, rollout_path,
       created_at, updated_at_ms, archived
FROM threads
WHERE id = '019b6000-1111-7000-8000-000000000001';
```

下面将教学数据的一行查询结果转成纵向排列，便于阅读长路径。

```text
id             019b6000-1111-7000-8000-000000000001
name           库存空列表修复
history_mode   paginated
cwd            D:\demo\inventory
rollout_path   C:\Users\demo\.codex\sessions\2026\12\10\rollout-2026-12-10T09-40-00-019b6000-1111-7000-8000-000000000001_019b6000-1111-7000-8000-000000000002.jsonl
created_at     1796865300
updated_at_ms  1796868390300
archived       0
```

`created_at` 在 UTC+8 下是 09:15:00，与初次创建对话的时间一致。当前目标文件名里的 09:40:00 对应后来的回退，文件名中仍有最初的 T。`updated_at_ms` 有十三位，除以 1,000 后对应 10:06:30.300。这里特意把对话创建、换用文件、最近更新三个时刻分开。实际数据中还会有复制、压缩等文件系统操作，不能用文件修改时间统一代替这三个时刻。

在这份示例里，`name` 与名称索引最后一次更新相符。现实中还可能发现两处读数暂时不同。对分页线程，[名称更新过程](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/update_thread_metadata.rs#L160-L177)在保存元数据后仍尝试追加索引，追加失败可以只留下警告。[从状态库列出线程](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/list_threads.rs#L91-L107)时，旧式线程可以借助索引补充名称，分页线程则使用状态库中的名称。单看一个文件无法覆盖所有命名情况。

### 线程派生表

`thread_spawn_edges` 将一次父子关系存成一行。样本中 `child_thread_id` 是主键，`parent_thread_id` 可以在多行中重复。因此一位父代理可以派发多个子代理。列 `status` 记录这条关系的状态，子代理在某轮中执行的测试是否通过，仍需要子线程自己的工具结果。

```sql
SELECT e.parent_thread_id, e.child_thread_id, e.status,
       t.agent_role, t.rollout_path
FROM thread_spawn_edges AS e
LEFT JOIN threads AS t ON t.id = e.child_thread_id
WHERE e.parent_thread_id = '019b6000-1111-7000-8000-000000000001';
```

`LEFT JOIN` 先保留符合条件的派生关系，再尝试补上子线程行中的角色和路径。这样即使子线程资料暂时缺失，已经存在的关系也能出现在结果中。库存示例中 T 和 S 之间有这样一行，返回的子线程 ID 以 `0003` 结尾。F 只是从 T 复制了一段对话历史，这个动作本身不会使 F 成为 T 派发的子代理。

### 从名称定位文件

现在把几种资料连起来。开发者要找「库存空列表修复」，名称索引给出 T。用 T 查询 `threads`，得到的是携带 T 和 B 的文件路径。打开该文件并核对首条元数据时，应当再次见到 T。B 则用来标识这份具体的文件。继续查看 S 的记录时，需要单独查 S 的路径，不能把主线程文件名里的 T 替换成 S 并沿用其余部分。

遇到分歧时先保留每一项事实。例如，索引仍有名字，状态库也有行，但路径上的文件已经找不到。此时可以确认有这条目录记录，尚未确认当前历史可读。在允许归档、压缩或多份日志共存的环境中，查找同名的压缩容器、查找旧分支和恢复当前线程各有不同的含义。

## 第六章　Rollout 文件

### 文件名与物理身份

从右向左拆开一个文件名，先确定存储容器，再分离文件身份，最后读取创建时间。下面是库存示例中的两份文件。名称很长，两个 UUID 之间的下划线尤其重要。

```text
rollout-2026-12-10T09-15-00-019b6000-1111-7000-8000-000000000001.jsonl
rollout-2026-12-10T09-40-00-019b6000-1111-7000-8000-000000000001_019b6000-1111-7000-8000-000000000002.jsonl
```

[官方文件名解析器](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/rollout_file_name.rs#L39-L60)去除容器后缀，检查 `rollout-` 前缀和时间段之后，把剩余标识部分保存在 `ids` 中。区分两种文件名的关键是一行 Rust 代码。

```rust
let (thread_id, rollout_id) = ids.split_once('_').unwrap_or((ids, ids));
```

`split_once` 在第一个下划线处分开两段。若没有下划线，`unwrap_or` 提供一对相同的原值。于是第一份文件的 `thread_id` 和 `rollout_id` 都是 T，第二份的 `thread_id` 是 T，`rollout_id` 是 B。后续处理还要把两段字符串解析成合法标识。沿着文件名中的连字符直接切分会同时切开时间和 UUID，丢失这些边界。

线程标识用来汇集同一条对话的不同记录。Rollout 标识用来选定历史引用所指的具体文件。绝对路径则决定此刻需要打开的文件系统位置。把原文件压缩成 `.jsonl.zst` 会改变路径的后缀，文件名中承载的两个身份仍按相同方法取得。

### 日期与时间

[新文件路径的构造](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/recorder.rs#L1682-L1704)取运行主机当时的本地时间。年份、两位月份、两位日期分别成为一级目录，文件名里的时间精确到秒。为了使名称可用于 Windows 等文件系统，时、分、秒之间用连字符分隔。日期和时间之间的 `T` 是分隔符。

同一时刻写入[会话元数据](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/recorder.rs#L951-L983)时会转换到 UTC。用库存示例的第一份文件，可以把三个时刻放在一起读。

| 位置 | 示例 | 含义 |
| --- | --- | --- |
| 文件名 | `2026-12-10T09-15-00` | 主机本地时间，名称中没有写出时区。本例按 UTC+8 解释 |
| 首行 `payload.timestamp` | `2026-12-10T01:15:00.000Z` | 准备这份会话元数据时记录的起始时间 |
| 首行外层 `timestamp` | `2026-12-10T01:15:00.125Z` | 写入该行时生成的 UTC 时间 |

这三个值允许存在差异。如果同一台主机在 12 月 10 日 00:15 开始工作，对应 UTC 时间仍在 12 月 9 日。按 UTC 日期进入 `09` 子目录便可能找错文件。反过来，若只收到一份脱离原主机的日志，光凭文件名也无法确定原主机使用的时区。

### JSONL 与字节位置

用文本编辑器打开明文 Rollout 时，一行可能很长。屏幕上的自动折行只影响显示。物理行由文件中的换行字节分隔。JSON 字符串内的 `\n` 在文件中是反斜杠和字母 n，解析后才表示文本里的换行。Windows 路径中的一个反斜杠写成 JSON 字符串时也要转义为两个反斜杠。

下面是一个独立的两行练习。两行只保留定位所需字段，用于演算字节位置。实际原文件含有更多字段，其偏移量必须按原字节重新计算。

```jsonl
{"timestamp":"2026-12-10T01:15:00.125Z","ordinal":0,"type":"session_meta","payload":{"id":"019b6000-1111-7000-8000-000000000001","cwd":"D:\\demo\\inventory"}}
{"timestamp":"2026-12-10T01:15:01.025Z","ordinal":1,"type":"event_msg","payload":{"type":"task_started","turn_id":"turn_inventory_1"}}
```

以 UTF-8 编码保存这两行，不加文件头，在**每行末尾**各写一个 LF 字节。第一行的对象占 158 字节，加换行后为 159 字节。第二行的对象占 134 字节，加换行后为 135 字节。文件共 294 字节。偏移量从 0 开始，位置区间通常包含起点、排除终点。

| 物理行 | `ordinal` | 起始偏移 | 末尾 LF 的偏移 | 下一行起点 |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 0 | 0 | 158 | 159 |
| 2 | 1 | 159 | 293 | 294 |

读取区间 `[0, 159)` 正好取得第一行及其换行。取到 `[0, 158)` 虽然能解析出 JSON 对象，却少了记录末尾的换行。后续历史引用需要准确区分这两个位置。把文件交给格式化器缩进、把 LF 换成 CRLF、把中文改为 Unicode 转义，都会改变位置。UTF-8 中「库存」两个字共占六个字节，即使屏幕只显示两个汉字，也必须按六个字节累计。

### 行号与序号

行号是读者在一份具体文件中从头数出来的位置。`ordinal` 是由写入器分配的记录序号。没有继承前缀、没有缺行的普通分页文件，首行序号是 0，第 27 行序号是 26。若新文件沿用前面 500 条历史，第 1 行就可以是 500，第 27 行则是 526。

[序号分配器](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/ordinal.rs#L22-L52)对旧式历史不分配这类序号。对分页历史，新建时有前缀就从前缀结束位置开始，否则从 0 开始。恢复追加时会从文件尾部寻找最后一条可解析记录，核对已写入的历史是否完整到足以继续，再推算下一序号。

2026 年 12 月 14 日复核的 115 份明文文件中，112 份从 0 起始，3 份从非零序号起始。其中两条线程各有两个文件，旧尾段与新文件开头重用了相同序号。保留记录时除了线程和序号，还要保留物理文件身份。对没有序号的历史，可以继续用文件和物理行定位，无需给原记录补造序号。

### 文件压缩

Zstandard 是一种无损压缩算法。对磁盘上的 `.jsonl.zst` 文件，先解压才能得到原有的 JSONL 字节流。历史边界里的字节位置针对这份解压后的内容。假设一个文件压缩后占 36,114 字节，解压后占 127,676 字节，那么原文 100,000 字节处的记录需要在解压后的数据里定位。这里的数字来自一份实际含 73 行的旧版样本。

在核对的[压缩文件读取实现](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/compression.rs#L46-L115)中，较少使用的日志可以由后台任务压缩。按行读取时可以直接处理压缩容器，重新追加记录前则可以还原为明文。枚举时如果目录里同时有同名的 `.jsonl` 和 `.jsonl.zst`，[文件发现逻辑](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/compression.rs#L209-L249)优先保留明文路径。这个规则对于同目录、同名的两种容器有效，两个不同 Rollout 标识代表的分支要另行处理。

文件压缩只改变存储形式。**上下文压缩**则会改变后续模型可以使用的历史内容，在日志里留下新的记录。一个未经过文件压缩的 `.jsonl` 文件可以包含多次上下文压缩。反过来，一份 `.jsonl.zst` 也可能从未发生过上下文压缩。

## 第七章　持久化协议

### 外层记录

持久化是把运行中的数据转换成可以在进程退出后再次读取的形式。对 Codex 的本地日志，理解一行记录的关键是把内存里的 Rust 类型与磁盘上的 JSON 层次对应起来。下列 [`RolloutLine` 定义](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/history/src/lib.rs#L696-L707)描述了这个外层。

```rust
pub struct RolloutLine {
    pub timestamp: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ordinal: Option<u64>,
    #[serde(flatten)]
    pub item: RolloutItem,
}
```

`Option<u64>` 表示这里可以有一个非负的 64 位整数，也可以没有值。`serde` 是 Rust 中负责序列化和反序列化的框架。`skip_serializing_if` 在值为空时省去这个字段。`flatten` 表示把成员展开到当前层。于是读者打开一行日志，能在顶层找到 `timestamp`，可能找到 `ordinal`，却往往找不到名为 `item` 的外层对象。

`RolloutItem` 是枚举，即一组可以择一出现的类型。枚举在保存时经过一层专门的转换。下面摘录 [`RolloutItemWire` 的开头](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/history/src/rollout_payload.rs#L48-L95)，只保留需要对照的三个分支，省略其他分支。`'a` 和 `Cow` 与 Rust 对数据的借用和持有方式有关，磁盘上不需要为它们设置同名字段。

```rust
#[serde(tag = "type", rename_all = "snake_case")]
pub(super) enum RolloutItemWire<'a> {
    SessionMeta {
        payload: Cow<'a, SessionMetaLine>,
    },
    DynamicToolsUpdated {
        payload: DynamicToolsUpdatedPayload<'a>,
    },
    ResponseItem {
        payload: ItemPayload<'a, ResponseItem>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        metadata: Option<Cow<'a, CodexHarnessMetadata>>,
    },
}
```

`tag = "type"` 让枚举的分支名称写到 `type` 中，`snake_case` 将单词间的边界转成下划线。这样，`SessionMeta` 写成 `session_meta`，`ResponseItem` 写成 `response_item`。结合上一段的 `flatten`，`type` 和 `payload` 与 `timestamp` 并列。`response_item` 在有额外运行时信息时还可带有同层的 `metadata`。固定读取四个键再丢弃其余内容，会损失这部分信息。

反向读取时，[官方解码器](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/lib.rs#L52-L92)先将整行解析成 JSON 值，要求它是个对象，取出时间与可选序号，再把剩余字段交给条目解码。这个顺序还解决了浮点数嵌套在展开字段或带类型标签的对象中时的解码问题。格式上能被 JSON 解析，只是读出有效记录的第一步。

### 会话元数据

`session_meta` 是理解一份文件身份的起点。下面把库存任务第一行的主要字段按层次排开，以便逐个阅读。实际文件中它们位于同一行。示例只保留理解文件身份所需的字段，替换了标识、路径和来源，省去账户资料和基础指令等内容。

```json
{
  "timestamp": "2026-12-10T01:15:00.125Z",
  "ordinal": 0,
  "type": "session_meta",
  "payload": {
    "session_id": "019b6000-1111-7000-8000-000000000001",
    "id": "019b6000-1111-7000-8000-000000000001",
    "timestamp": "2026-12-10T01:15:00.000Z",
    "cwd": "D:\\demo\\inventory",
    "runtime_workspace_roots": ["D:\\demo\\inventory"],
    "originator": "codex_cli_rs",
    "cli_version": "0.174.0-alpha.17",
    "source": "cli",
    "thread_source": "user",
    "model_provider": "openai",
    "history_mode": "paginated",
    "git": {
      "branch": "main"
    }
  }
}
```

先用第一层的 `type` 选择结构，再进入 `payload`。`payload.id` 与文件名的第一个 UUID 一致，因而该文件声明自己属于 T。`payload.session_id` 同样为 T，符合根线程的身份。其次读取 `cwd` 和 `git.branch`，就能知道创建记录时的工作目录和可用的分支信息。最后读取历史模式，为解释序号和后续事件做准备。

[`SessionMeta` 的声明](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L3624-L3705)包含几类经常混淆的可选字段。

| 字段 | 读取含义 |
| --- | --- |
| `parent_thread_id` | 派发当前代理的父线程。可与状态库中的派生关系交叉核对 |
| `forked_from_id`、`forked_from_ordinal_exclusive` | 逻辑上从哪条线程分叉、继承到它的哪个排他序号。排他表示不包括该序号本身 |
| `history_base` | 要从另一个物理日志取得的前缀，包含来源标识、结束序号和字节位置 |
| `subagent_history_start_ordinal` | 子代理自身可展示历史开始的序号。更早的继承记录仍可参与准备模型上下文 |
| `runtime_workspace_roots` | 运行环境提供的工作区根目录。字段缺失意味着信息未知，空数组则明确表示这组根为空 |
| `originator`、`source`、`thread_source` | 发起方标记、会话来源和线程用途。本例中 `cli` 表示终端入口，`user` 表示面向用户的线程 |
| `base_instructions`、`dynamic_tools` | 创建时使用的基础指令和动态工具资料。后续更新还可能改变当时可用的工具 |
| `context_window` | 初始上下文窗口的身份信息。其 `window_id` 用于标识窗口，与窗口能容纳的 Token 数不同 |

`session_meta` 的内容还经过一次展开。[`SessionMetaLine`](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L3744-L3778) 把 `meta` 中的字段放到 `git` 旁边。因此访问 `payload.cwd` 即可，无需寻找 `payload.meta.cwd`。读取缺少 `session_id` 的旧文件时，该版本会用 `id` 补足这个字段。兼容处理得到的值与旧文件里明确写出的根标识，在证据强度上有区别。

一份文件还可能有后续的 `session_meta`。2026 年 12 月 14 日检查的 115 份明文文件里，有 79 份的第 2 行也是元数据。这 79 行中的标识都与首行的 `parent_thread_id` 和 `forked_from_id` 相符。首行给出文件本身的归属，后续元数据可以描述继承进来的历史。一路覆盖并只保留最后一条元数据，会把这些子文件归给父线程。

### 记录类别

下面将[持久化条目枚举](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/history/src/lib.rs#L451-L478)中的分支按阅读用途排列。某个版本具备一种记录能力，单次对话未必触发这种记录。

| 外层 `type` | 内容 | 常用阅读位置 |
| --- | --- | --- |
| `session_meta` | 会话身份与创建环境 | `payload.id`、`payload.history_mode` |
| `turn_context` | 轮次使用的模型与运行条件 | `payload.turn_id`、`payload.cwd`、`payload.model` |
| `response_item` | 模型历史中的消息、工具声明、工具输出等 | 先看 `payload.type`，再看角色、内容块或调用键 |
| `event_msg` | 轮次、完成条目、状态与用量快照等运行事件 | 先看 `payload.type`，若为 `item_completed` 再读 `payload.item.type` |
| `compacted` | 压缩产生的历史替换信息 | `payload.replacement_history` 及相关窗口字段 |
| `token_usage_record` | 一次模型响应的用量及相关累计值 | `payload.response_id`、`payload.usage` |
| `dynamic_tools_updated` | 更新后供模型后续步骤使用的动态工具集合 | `payload.thread_id`、`payload.tools`，空集合也有更新意义 |
| `inter_agent_communication`、`inter_agent_communication_metadata` | 代理之间的信息传递和附加的处理标记 | 区分通信内容和触发后续处理的控制信息 |
| `world_state`、`retained_context` | 环境状态及保留上下文的变化 | 例如 `world_state` 的 `full` 表示本次是否建立完整基线 |
| `realtime_item`、`security_risk_score` | 实时交互的展示资料、风险评分记录 | 分别按相应类别读取，不能按普通对话消息累加 |

以命令执行结束为例，连续三层 `type` 各做了一次选择。读者可以把实际记录中的字段放到下面的位置。

```text
type = event_msg                         运行事件
└── payload
    ├── type = item_completed            条目已完成
    ├── thread_id                        条目所在的线程
    ├── turn_id                          条目所在的轮次
    └── item
        ├── type = CommandExecution      命令执行条目
        ├── id                           这次执行的条目标识
        └── exit_code                    可用时记录进程退出码
```

`item_completed` 是外层生命周期状态。命令即使以非零退出码结束，也已经完成了运行。因此要判定执行是否成功，还需进入 `item` 读取状态和退出码。要判定测试是否验证了库存修复，又要继续查看命令实际运行了哪些测试。

### 写入与筛选

运行时会产生比持久化记录更多的事件。[写入筛选策略](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/policy.rs#L30-L64)首先按条目类别选择要保存的内容。会话元数据、轮次上下文与压缩记录等可以直接保留。模型交互和运行事件还要继续按内部类型判断。界面显示的逐段文字、进度增量与部分开始通知可能在这里结束其生命周期。

旧式历史（`legacy`）与分页历史（`paginated`）在此处分流。一条用户消息在旧式历史中可以写成独立的用户消息事件，分页历史则保留含用户消息的完成条目。某些旧式条目仍然会以完成事件保存。判断模式宜先读首条元数据，再按事件的实际类别解释，避免把单个事件名称当成划分所有版本的标志。公开实现对缺少 `history_mode` 的旧输入采用 [`Legacy` 缺省值](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L6778-L6799)，而创建新的本地持久线程默认使用分页模式。这里分别处理兼容旧记录与创建新记录两件事。

[写入器](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/recorder.rs#L1915-L1956)可以先准备目标路径和元数据，等到需要持久化时打开文件，优先写会话元数据，再按顺序处理等待写入的内容。每条记录的序列化过程包括生成 UTC 写入时间、加入可选序号、将条目展开和追加换行。下面是[写入单行的核心步骤](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/recorder.rs#L2146-L2151)。

```rust
let mut json = serde_json::to_string(item)?;
json.push('\n');
self.file.write_all(json.as_bytes()).await?;
self.file.flush().await?;
```

读取仍在增长的文件时，最后一条记录可能尚未完整出现。先保留前面已有换行符的记录，待下一次读取再核对尾部。文件中段已经换行却无法解析的行应单独记录位置，避免丢掉一行以后重排所有行号。对于语法正确而类型尚不认识的行，可保留原始类型和位置，继续分析后续记录。

## 第八章　轮次与消息

### 从新对话到第一次输入

客户端连接 App Server 后，先通过 `initialize` 和 `initialized` 完成初始化，再发出带方法名的请求。请求最外层的 `id` 用于把一次请求和它的响应配成一对。运行时主动发送的进度通知可以只有方法名和参数。[App Server 通信示例](https://learn.chatgpt.com/docs/app-server)展示了这三类消息的格式。

下面按通信顺序选取四条消息，省略初始化过程和无关的返回字段。第一、三行由客户端发出，第二、四行由服务端返回。

```jsonl
{"id":1,"method":"thread/start","params":{"cwd":"D:\\demo\\inventory"}}
{"id":1,"result":{"thread":{"id":"019b6000-1111-7000-8000-000000000001","sessionId":"019b6000-1111-7000-8000-000000000001","turns":[]}}}
{"id":2,"method":"turn/start","params":{"threadId":"019b6000-1111-7000-8000-000000000001","input":[{"type":"text","text":"检查库存统计，修复空列表的合计值并运行测试"}]}}
{"id":2,"result":{"turn":{"id":"turn_inventory_1","status":"inProgress","items":[]}}}
```

前两行建立线程 T。第二行最外层的 `id` 是请求编号 1，内层 `result.thread.id` 才是以后继续对话所需的标识。第三行把它作为 `params.threadId` 发回，连同真正的任务输入开始新一轮。第四行的 `inProgress` 表示服务端确认这一轮已在进行中。工具调用和执行结果将在此后陆续产生。上述四行描述的是通信过程，下面再回到磁盘文件观察同一轮工作。

### 轮次的开始

在由主线程独立完成的库存任务中，Codex 读入源码，生成补丁，运行测试，最后报告结果。这段过程可以跨越多次模型响应，保留同一个轮次 ID。

客户端通过 `turn/start` 发送输入。App Server 返回初始轮次，随后通过 `turn/started`、`item/started`、`item/completed` 等通知报告进展。处理中用户又补充「也检查单元素列表」，客户端可通过 `turn/steer` 将它追加到正在进行的轮次。一轮中由此可以有两条用户消息。等这一轮结束后再提交相同补充要求，就会有新的轮次 ID。[App Server 的轮次接口](https://learn.chatgpt.com/docs/app-server#turns)分别规定了启动和追加输入的行为。

写入本地文件时，事件名称沿用早期协议的拼写。下面摘出 [`EventMsg` 中的两个变体](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L1591-L1603)，省略中间的线程设置事件。

```rust
#[serde(rename = "task_started", alias = "turn_started")]
TurnStarted(TurnStartedEvent),

#[serde(rename = "task_complete", alias = "turn_complete")]
TurnComplete(TurnCompleteEvent),
```

`rename` 指定写出的名称，`alias` 增加反序列化时接受的名称。因而从网络通知跟到磁盘记录时，`turn/started` 对应的典型磁盘拼写是 `event_msg` 下的 `task_started`。斜杠分隔的名称属于接口，嵌在 JSONL 里的 `type` 属于持久化协议。

以下库存示例选取记录中的部分字段，使用主线程独立完成修复的精简时序。`turn_inventory_1`、`u1`、`msg_result` 等是便于辨认的合成标识，实际标识应按原值保存。轮次开始事件的 `payload` 如下。

```json
{
  "type": "task_started",
  "turn_id": "turn_inventory_1",
  "root_turn_id": "turn_inventory_1",
  "started_at": 1796865301
}
```

`turn_id` 指向本轮。顶层轮次在带有 `root_turn_id` 时，两者的值相同。子代理可以拥有自己的轮次 ID，同时保留顶层任务的 ID。另一个可选字段 `client_turn_id` 来自调用方，便于客户端将本地提交与服务端的轮次对应起来。

`started_at` 以 Unix 秒表示起点，示例对应北京时间 2026 年 12 月 10 日 09:15:01。条目字段 `started_at_ms` 则以毫秒为单位。最外层 `timestamp` 由写入器生成。三个值即使都指向开始附近，也分别描述轮次、条目和写入动作。

### 轮次上下文

`turn_context` 记录构造模型上下文所需的运行条件。工作目录、模型、权限配置、审批策略都可能出现在这里。同一条线程换过工作目录时，首行 `session_meta.cwd` 保留创建时的路径，具体一次执行还应核对当轮的 `turn_context.cwd` 和命令自身的工作目录。

[`TurnContextItem` 的定义](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L3804-L3844)把 `turn_id` 和 `root_turn_id` 都声明为可选值。上下文压缩时还可能重新写入参考上下文，供后续恢复时判断哪些运行条件发生了变化。因此，按 `turn_context` 的行数统计用户请求会把一些轮次算上两次。轮次的主要边界仍取自开始和终态事件。

### 用户输入

用户提交的文字进入两种结构。一种用来组织模型输入，另一种描述客户端可展示的用户条目。下面两段分别取自 `response_item` 和 `event_msg` 的 `payload`。

```json
{
  "type": "message",
  "role": "user",
  "content": [
    {
      "type": "input_text",
      "text": "检查库存统计，修复空列表的合计值并运行测试"
    }
  ],
  "internal_chat_message_metadata_passthrough": {
    "turn_id": "turn_inventory_1",
    "content_item_kinds": [
      "user.text"
    ]
  }
}
```

```json
{
  "type": "item_completed",
  "thread_id": "019b6000-1111-7000-8000-000000000001",
  "turn_id": "turn_inventory_1",
  "item": {
    "type": "UserMessage",
    "id": "u1",
    "content": [
      {
        "type": "text",
        "text": "检查库存统计，修复空列表的合计值并运行测试",
        "text_elements": []
      }
    ]
  }
}
```

第一段的 `content` 是模型消息的内容数组。`input_text` 说明这段内容以文本形式进入模型，`user.text` 进一步指出文本来源。来源数组与内容数组按下标对齐。环境说明也可能放在 `role = "user"` 的消息中，来源标记却可能是 `environments.environment_context`。统计人实际提交的文字时，应把角色和内容来源一起读。

第二段的 `item.type` 为 `UserMessage`，内容段类型是小写的 `text`。`text_elements` 存放原始文字中带特殊显示含义的区间，例如图片占位符。它采用 UTF-8 字节位置，在纯中文文本「库存」中，第一个字占前三个字节。把字节边界当成字符下标，会将标记移动到错误的位置。两种内容数组各有自己的类型定义，分别见 [`ContentItem` 和消息来源](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/models.rs#L961-L990)、[`InternalChatMessageMetadataPassthrough`](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/models.rs#L1081-L1110)和 [`UserInput`](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/user_input.rs#L13-L42)。

两段中只有第二段带有 `u1`。本例能将它们对应起来，依据是同一轮、相邻的物理行、逐段相同的文本和明确的用户来源。若一条消息含有文件引用、图像或多个片段，先保留每段类型与顺序，再比较可对应的部分。两次输入即使逐字相同，仍可分别拥有独立条目 ID。

### 助手消息

助手生成文字时，客户端可以先收到一系列 `item/agentMessage/delta` 通知。每个增量只包含当前的一小段，完成条目提供该条目的结果。当前[持久化筛选规则](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/policy.rs#L141-L255)不保存这些文字增量。一次在屏幕上逐字出现的答复，回到日志中常见的是如下两种完整表示。

| 字段 | 模型消息 | 助手条目 |
| --- | --- | --- |
| 记录层次 | `response_item` 的 `payload` | `event_msg` 的 `payload.item` |
| 类型 | `message`，`role = "assistant"` | `AgentMessage` |
| 消息 ID | `id = "msg_result"` | `id = "msg_result"` |
| 首段文本类型 | `output_text` | `Text` |
| 生成阶段 | `phase = "final_answer"` | `phase = "final_answer"` |

本例两边的 `id` 在本轮中各出现一次，文本也相符，因此可以展示为一条答复并保留两处出处。两行中间即便穿插用量记录，关联仍然成立。若 ID 缺失或重复，宜保留各条原文及其位置。仅凭正文相同就合并，会丢掉重复发送的短答复。

[`MessagePhase`](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/models.rs#L1059-L1075)区分过程说明 `commentary`、可能还有后续动作的阶段性答复 `partial_answer` 和模型声明的最终答复 `final_answer`。旧记录可能没有 `phase`。即使读到了最终答复，后续仍可能有用量快照、结束事件或迟到的执行条目。

### 轮次的结束

分页历史将带有 `turn_id` 的结束事件转换为相应的轮次状态。[逐行投影函数](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/app-server-protocol/src/protocol/thread_history_projection.rs#L21-L89)对三种结果作了区分。

| 原始事件 | 分页状态 | 可以确认的事实 |
| --- | --- | --- |
| `task_complete`，无终止错误 | `completed` | 本轮处理已完成 |
| `task_complete`，带 `error` | `failed` | 本轮以错误结束，具体原因取自错误对象 |
| `turn_aborted`，能确定轮次 | `interrupted` | 本轮中止，`reason` 可能为 `interrupted`、`replaced` 等 |

轮次完成和业务目标达成是两项独立判断。Codex 可能完整报告「测试仍然失败」，随后正常结束本轮。验收库存修复还需要读取测试命令、退出码和测试报告。`last_agent_message` 若重述了最终答复，应保留它在结束事件中的作用，避免另算一次回答。

开始与完成的秒级时间相差 8 秒时，`duration_ms` 仍可能是 8,250。两个整秒时间已经丢失了毫秒部分，精确耗时优先取[结束事件的时长字段](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L2513-L2574)。`time_to_first_token_ms` 衡量从轮次开始到第一个模型 Token 的时间，与整轮耗时也应分开。

文件还在写入、采集提前结束或只保留了部分历史时，可能只见开始。离线记录只能说明截至该位置尚未观察到终态。反过来，一条明确带有本线程和本轮 ID 的命令完成事件也可能晚于终态落盘。2026 年 12 月 14 日对一批 Windows 历史文件的复核中，902 份通过结构校验的文件里共有 119 条可按标识归回已结束轮次的事件，其中 77 条为命令，42 条为子代理完成通知。保留终态之后的原行，才能同时表达执行归属与写入顺序。

## 第九章　工具与执行事件

### 调用与返回

工具调用（Tool Call）是模型提出的一项操作请求。库存示例中，模型先请求读取 `inventory.js`。执行环境把文件内容交回模型，模型据此生成修改方案。写入历史时，请求与返回分别成为 `response_item`，两者之间可以插入其他调用、命令完成事件和用量记录。

```json
{
  "type": "function_call",
  "name": "exec_command",
  "arguments": "{\"cmd\":\"Get-Content .\\\\inventory.js\"}",
  "call_id": "call_read"
}
```

```json
{
  "type": "function_call_output",
  "call_id": "call_read",
  "output": "return values.reduce((a, b) => a + b);"
}
```

`arguments` 是一个字符串。对原始行做一次 JSON 解析后，得到的字符串内容是 `{"cmd":"Get-Content .\\inventory.js"}`。再对该字符串做一次 JSON 解析，`cmd` 才成为 `Get-Content .\inventory.js`。两层转义各有用途。全局替换反斜杠会损坏路径中的字面字符，还会让引号和换行失去原有边界。

函数工具用 `function_call` 与 `function_call_output`。自定义工具用 `custom_tool_call` 与 `custom_tool_call_output`，请求中的 `input` 可以直接是一段补丁或其他文本。读取自定义输入时要根据工具的输入格式解释，不能一律按 JSON 解码。

两类工具的返回都允许纯文本和结构化内容数组。下面是 [`FunctionCallOutputBody` 的完整枚举体](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/models.rs#L2376-L2390)。

```rust
#[serde(untagged)]
pub enum FunctionCallOutputBody {
    Text(String),
    ContentItems(Vec<FunctionCallOutputContentItem>),
}
```

`untagged` 表示两种表示直接由 JSON 值的形状区分。读取 `output` 时，字符串可以作为一个整体，数组则保留分段顺序与类型。调用是否获得返回要查看 `call_id`，命令是否执行成功还需核对执行条目。

### 并行调用的配对

先在同一份有效历史片段中登记声明，再按协议类型和 `call_id` 查找后续返回。例如下表中，读实现与读测试可以并行，后发出的测试读取先返回。

| 相对顺序 | `payload.type` | `call_id` | 内容 |
| ---: | --- | --- | --- |
| 1 | `function_call` | `call_read` | 读取实现 |
| 2 | `function_call` | `call_spec` | 读取测试 |
| 3 | `function_call_output` | `call_spec` | 测试内容 |
| 4 | `function_call_output` | `call_read` | 实现内容 |

两组对应关系分别为 1 与 4、2 与 3。文件顺序保留了返回的先后，ID 给出返回的归属。分析时还要核对两端是否处于相同的线程和轮次。如果记录本身没有明确轮次，只有一轮正在进行时才有条件根据区间推定。多个轮次重叠、同一协议出现重复声明、返回出现在声明之前，都会削弱配对依据。

[函数工具的返回结构](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/models.rs#L1273-L1336)允许 `call_id` 缺失。独立提交的工具结果也能成为启动轮次的输入。碰到缺 ID 的行，保留其内容类型和物理位置即可，不能用前一个未闭合的调用替它填写 ID。

多条同键返回也有实际样本。2026 年 12 月 14 日复核的 787 份有效压缩文件中，有两份文件共出现 24 个多返回调用。其中一份共 3,333 行，序号 866 的声明在序号 868 和 881 至 887 处共找到 8 条同键返回。能确定的是磁盘留下了八处结果，实际网络重试次数或进程启动次数仍需其他来源证明。

### 命令执行

模型可以通过工具发起系统命令。Codex 会把一次具体执行记录成 `CommandExecution` 条目，给它分配条目 ID。下例选取库存测试命令的完成事件。命令数组保留可执行程序及其各个参数，最后一个元素是交给 PowerShell 解释的文本。

```json
{
  "type": "item_completed",
  "thread_id": "019b6000-1111-7000-8000-000000000001",
  "turn_id": "turn_inventory_1",
  "item": {
    "type": "CommandExecution",
    "id": "cmd2",
    "command": [
      "pwsh",
      "-Command",
      "node --test inventory.test.js"
    ],
    "status": "completed",
    "exit_code": 0,
    "aggregated_output": "# tests 2\n# pass 2\n# fail 0\n"
  },
  "started_at_ms": 1796865306120,
  "completed_at_ms": 1796865306520
}
```

条目用 `cmd2` 标识这次执行，模型请求和返回共用的是 `call_test`。`completed_at_ms - started_at_ms` 得到 400 毫秒。`status` 是执行状态，`exit_code` 是所记录的退出码。`aggregated_output` 表明测试程序报告两个测试通过、零个失败。仅凭这段汇总还无法确认其中恰好有一项覆盖空列表，需要继续查测试名称或测试源码。

[`CommandExecutionItem`](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/items.rs#L282-L324)还可以携带进程标识、工作目录、命令解析结果和 `duration`。较早的文件可能只保留完成时刻及 `duration.secs`、`duration.nanos`。例如 1 秒加 250,000,000 纳秒是 1,250 毫秒。用完成时刻减去这个数得到的是估计起点。2026 年 12 月 14 日按月份和存放目录选出的九份压缩样本中，214 个命令条目有 37 个只具备这种计时条件。

持久化前还可能缩短结果。在此版本的[写入策略](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/policy.rs#L259-L310)中，分页模式下命令汇总输出超过 64 KiB 时会截去中间部分并加入标记。因而即使某个测试名称在保存的头尾两段都未出现，也不能仅据此判定它没有运行。

### 文件变更

`FileChange` 描述补丁作用于哪些路径。库存示例中，合计函数直接调用 `reduce`，空数组没有初始值可用。修改给归约函数增加初值 `0`，使空数组也能返回合计值。

```json
{
  "type": "FileChange",
  "id": "edit1",
  "status": "completed",
  "changes": {
    "D:\\demo\\inventory\\inventory.js": {
      "type": "update",
      "unified_diff": "@@ -2 +2 @@\n-return values.reduce((a, b) => a + b);\n+return values.reduce((a, b) => a + b, 0);\n",
      "move_path": null
    }
  }
}
```

[`FileChangeItem`](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/items.rs#L454-L469)中的 `changes` 是以路径为键的映射。每个值再由[变更类型](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L4772-L4786)决定含义。`add` 和 `delete` 保存对应内容，`update` 保存统一差异 `unified_diff`，移动时还可以给出 `move_path`。补丁中的 `@@ -2 +2 @@` 表示这一段修改覆盖旧文件第 2 行和新文件第 2 行。减号行是原先的文本，加号行是替换后的文本。

同一次补丁可以涉及多个路径，一个路径下也可以有多段差异。统计时要区分补丁条目数、路径数和差异段数。`status = "completed"` 描述当时的补丁处理结果，后续编辑仍可能改写相同位置。要确认当前工作树内容，还要对照当前文件。

### 其他执行条目

`McpToolCall` 记录通过模型上下文协议（Model Context Protocol，MCP）访问外部工具的过程。`server` 和 `tool` 共同指明工具来源，`arguments` 可以直接是 JSON 值，`result` 与 `error` 分别承载结果和错误。读取时需要保留服务名，同名工具可能来自不同服务。[MCP 条目定义](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/items.rs#L493-L555)还区分了调用状态和结果正文。

`CollabAgentToolCall` 描述协作工具的调用，可列出发起线程与多个接收线程。`SubAgentActivity` 描述涉及某个代理的活动。网页检索、图像查看、计划和扩展也有各自的条目类型。读到未知类型时先保留外层的线程、轮次、时刻和原始类型名，避免把所有带 `id` 的对象都解释为命令。

### 实测的并行区间

2026 年 12 月 14 日复核的 Windows 明文样本中，有一份 124 行的记录，以下称为 C1。它只有一轮，轮次耗时 90,220 毫秒，共有 12 个模型工具声明、18 个命令执行条目、2 个文件变更条目和 14 条响应用量明细。下面取其中一组，以第 2 行外层写入时间为零点，所有时间均为相对毫秒。

| 物理行 | 记录 | 执行开始 | 执行完成 | 写入 |
| ---: | --- | ---: | ---: | ---: |
| 24 | 自定义调用声明 | — | — | 7,982 |
| 26 | 命令 A，退出码 0 | 8,324 | 9,813 | 9,813 |
| 27 | 命令 B，退出码 0 | 8,185 | 9,865 | 9,865 |
| 28 | 命令 C，退出码 0 | 8,277 | 9,895 | 9,896 |
| 30 | 第 24 行声明的同键返回 | — | — | 9,997 |

按开始时刻排序为 B、C、A，按完成时刻排序为 A、B、C。最晚开始的 A 在 8,324 毫秒进入执行，最早结束的也是 A，在 9,813 毫秒退出，因此三条命令共同运行了 `9,813 − 8,324 = 1,489` 毫秒。三条命令各自耗时之和为 `1,489 + 1,680 + 1,618 = 4,787` 毫秒，从首条启动到末条结束却只经过 `9,895 − 8,185 = 1,710` 毫秒。

第 24 行和第 30 行由调用键直接连接。三条命令恰好处在二者之间，这一位置关系能证明它们的记录落在同一段时间内。若没有额外的引用字段，无法据此把每条命令都归因于第 24 行。同批 115 份明文文件中，7,834 个命令条目与 795 个文件变更条目的 `item.id` 均未命中同文件的 `call_id`，101 个协作工具条目却全部命中。不同工具类别需要各自核对关联依据。

## 第十章　会话读取与恢复

### 历史列表与线程摘要

使用 Codex 打开库存项目时，侧栏先列出近期对话。此时客户端只需要标题、工作目录、活动时间和线程 ID。选中一条对话后，它才需要相应的轮次与条目。用户继续提交任务时，运行中的 Codex 还要准备模型可以接续的历史。三个动作读取的数据范围不同。

以本地 App Server 为例，`thread/list` 返回线程列表。[本地线程存储](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/list_threads.rs#L53-L132)能够从状态库取得一页线程，也能通过 rollout 列表路径得到线程信息。对旧式线程，名称索引还可补充显示名称。列表中的一行证明目录能定位这条线程的元数据，正文是否完整仍待读取。

`thread/read` 默认读取摘要。下面是三次独立的接口请求，第一条取摘要，第二条取最近两轮的概要，第三条按顺序取库存修复这一轮的条目。每一行都是接口消息，磁盘文件中不会由此多出三个 `event_msg`。

```jsonl
{"id":11,"method":"thread/read","params":{"threadId":"019b6000-1111-7000-8000-000000000001"}}
{"id":12,"method":"thread/turns/list","params":{"threadId":"019b6000-1111-7000-8000-000000000001","limit":2,"sortDirection":"desc","itemsView":"summary"}}
{"id":13,"method":"thread/items/list","params":{"threadId":"019b6000-1111-7000-8000-000000000001","turnId":"turn_inventory_1","sortDirection":"asc"}}
```

摘要里的 `turns: []` 可能只表示此次没有加载轮次。`status.type = "notLoaded"` 描述线程尚未装入运行时。两者可以同时出现在有数百轮历史的线程上。单独的 `thread/read` 不会恢复线程执行，也不会因此发出 `thread/started`。

### 分页历史

分页把一次大读取拆成多次较小的读取。`thread/turns/list` 默认从最新轮次向过去读取，`thread/items/list` 默认从较早条目向后读取。客户端可以指定 `sortDirection` 固定方向。轮次请求里的 `itemsView` 还可以选择省略条目、返回概要或取完整条目。把轮次列表和条目列表拼成时间线时，先统一顺序与范围。

游标（Cursor）是服务端提供的继续读取位置。沿用原方向时传入 `nextCursor`。换向读取时可用 `backwardsCursor` 配合反向排序，返回页会再次包含作为定位基准的那一轮，以便刷新它的状态。例如上一页最靠近边界的一轮还在执行，反向读取时同一轮可能已经完成。客户端应按该轮身份更新状态，避免再次增加一轮。接口游标由服务端解释，不能当作 JSONL 的行号或字节偏移。[历史分页接口](https://learn.chatgpt.com/docs/app-server#list-thread-turns)给出了游标方向和条目详略的约定。

### 历史投影

本地分页历史把顺序写入的 JSONL 转换成便于查询的轮次与条目，这个转换过程称为投影。`thread_history_1.sqlite` 中的三类表分工明确。

| 表 | 主要记录 | 库存示例中的用途 |
| --- | --- | --- |
| `thread_turns` | 轮次开始与结束的序号、字节位置、状态及时间 | 定位修复轮次的开始和终点 |
| `thread_items` | 条目 ID、所属轮次、类型、内容与时间 | 查找 `cmd2` 的测试结果 |
| `thread_history_projection_state` | 下一条待处理记录的序号和字节位置 | 在新增日志到达后继续处理 |

[分页投影器](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/app-server-protocol/src/protocol/thread_history_projection.rs#L17-L104)把 `task_started` 转为进行中的轮次，把终态事件转为轮次更新，把 `item_completed` 转为客户端条目。一个 `response_item` 即使含有完整的助手消息，单独读到它也不会在这一条投影路径上增加一条对话气泡。这解释了同一答复在原始文件中有两种表示，在界面上却只出现一次。

[写入历史表时](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/thread_history.rs#L419-L598)，轮次保留创建它的那条记录的位置，终态另写结束位置。重复出现同一条目的完成快照时，可以保留最初的创建位置并更新条目内容。表内一行由此可能综合了多个观察时点。查询物理写入次数仍须核对原始文件。

[读取增量的代码](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/thread_history_materialization.rs#L209-L321)按字节读到换行符，再处理完整记录。文件末尾只写了一半时，投影停在前一条完整记录之后。遇到已换行但无法解析的记录，这个版本可记录异常并越过该行。可翻页的界面与有缺口的原始日志因而能够并存。做逐行核验时，保留缺口的位置，避免把两侧相隔的记录误判为紧邻。

### 当前文件的选择

恢复已有线程需要先找出它现在使用的 rollout。[本地路径解析器](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/thread_rollout_resolver.rs#L101-L193)优先查看仍在写入的文件，其次查看状态库为该线程选择的路径。状态库缺行或记录为旧式线程时，才有按 ID 搜索文件的机会。允许纳入归档时，搜索范围还可扩展到归档目录。

库存线程可能同时保留 09:15 创建的文件和 09:40 回退后创建的文件。两份首行都写着相同的逻辑线程 ID。若状态库已将它识别为分页线程并指向 09:40 的记录，而这一文件又无法定位，解析器会停止这条查找路径。直接打开 09:15 的旧文件将重新引入已被排除的历史。文件名中的时间和文件最后修改时间都无法代替当前选择。

### 模型上下文的恢复

`thread/resume` 恢复原线程以便继续运行。请求中的 `excludeTurns: true` 可以减少返回给客户端的历史数据，客户端随后再分页读取。这个选项不会清空模型历史。[恢复接口](https://learn.chatgpt.com/docs/app-server#threads)还允许返回轮次和条目的反向游标。

[本地上下文加载器](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/model_context.rs#L27-L95)先核对首条元数据中的 `id` 与请求线程 ID。旧式文件沿完整历史读取路径处理。分页线程先确定当前文件及其引用的历史片段，再从后往前寻找足以恢复上下文的起点。找到可用的压缩检查点时，较早的模型历史已经有了替代表示。

设一次对话已有 24 轮，第 20 轮结束前发生了压缩。浏览第 3 轮时，客户端仍可请求当轮的原始展示条目。继续第 25 轮时，运行时可以利用压缩留下的替代历史，再按顺序处理后续记录。两种读取结果即使在长度和文本上相差很大，也可能同时正确。

[模型上下文读取路径](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/model_context.rs#L69-L107)还会省去部分只供展示的内容，例如命令条目中的汇总输出。模型所需的工具请求与结果另有 `response_item` 保存。要查一条完整的测试报告，应回到原始命令事件或完整历史条目，不能期待恢复模型用的中间数据保存所有展示细节。

## 第十一章　分叉与回退

库存线程 T 在 09:40 回退到修复完成的状态，10:03 又从保留的第一轮创建了线程 F。两次操作都要确定保留哪一段历史。分叉指定保留范围的末轮，回退指定排除范围的首轮。下面分别观察这两个边界。

### 历史的分叉

分叉（Fork）从已有历史创建另一条可以独立继续的线程。库存修复完成后，希望另试一种写法，例如先检查空数组再执行归约。此时可以从已完成的修复轮次建立分叉，原线程仍保留原先的实现讨论。

```json
{
  "id": 21,
  "method": "thread/fork",
  "params": {
    "threadId": "019b6000-1111-7000-8000-000000000001",
    "lastTurnId": "turn_inventory_1",
    "excludeTurns": true
  }
}
```

`lastTurnId` 指定保留到哪一轮，包含该轮。指定的轮次必须已经结束。假设返回的新线程 ID 是 `019b6000-1111-7000-8000-000000000004`，它在源线程之后独立接受新输入。接口里的 `forkedFromId` 和文件元数据中的 `forked_from_id` 表示这次分叉的逻辑来源。根会话仍可以是 `019b6000-1111-7000-8000-000000000001`。新线程有自己的身份，即使刚创建时界面中的对话内容和来源完全相同。

省略 `lastTurnId` 时需要额外关注源线程是否仍在运行。根据 [App Server 的分叉约定](https://learn.chatgpt.com/docs/app-server#threads)，若此时从进行中的历史分叉，新分支会给未完成的片段留下中断标记。后续在源线程看到同一轮正常完成，与分叉时保留的片段并不矛盾。

### 线程的回退

回退（Revert）调整同一条线程所采用的历史。假设修复之后又开始第二轮 `turn_inventory_2`，提出「给负库存补一条测试」。用户决定撤回这段讨论，回到修复完成的状态。分页线程的请求如下。

```json
{
  "id": 22,
  "method": "thread/revert",
  "params": {
    "threadId": "019b6000-1111-7000-8000-000000000001",
    "beforeTurnId": "turn_inventory_2"
  }
}
```

`beforeTurnId` 指向第一个要排除的轮次，示例中是 `turn_inventory_2`。第二轮连同后续轮次一并退出当前视图。分叉参数 `lastTurnId` 指向保留范围的最后一轮，二者的边界方向正好相反。回退只处理对话历史，已经写入 `D:\demo\inventory` 的文件不会因此复原。

这一接口用于持久化的分页线程。如果线程还没有加载，应先恢复线程。App Server 返回更新后的元数据与历史游标，并发出 `thread/reverted`。返回的 `thread.turns` 为空时，客户端可从游标读取保留的历史。[回退接口](https://learn.chatgpt.com/docs/app-server#revert-thread-history)与早期 `thread/rollback` 的兼容范围也有区别。新请求已不再支持旧方法，历史日志里的 `thread_rolled_back` 标记仍有含义，其中 `num_turns` 记录需要从上下文末端移去的用户轮次数。

### 文件的切换

[本地回退实现](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/revert_thread.rs#L80-L155)为同一个线程分配新的 rollout ID，将需要保留的历史位置写入新文件，然后尝试切换状态库里的当前路径。若切换时数据库路径已经与操作开始时不同，本次替换就会报冲突。这项检查防止使用较早读到的状态覆盖后来发生的选择。

库存示例中的两个文件位于 `sessions\2026\12\10\`，下列文件名时间均为本地时间。

```text
rollout-2026-12-10T09-15-00-019b6000-1111-7000-8000-000000000001.jsonl
rollout-2026-12-10T09-40-00-019b6000-1111-7000-8000-000000000001_019b6000-1111-7000-8000-000000000002.jsonl
```

前者的线程 ID 与 rollout ID 相同，后者的线程 ID 仍以 `0001` 结尾，rollout ID 则以 `0002` 结尾。如果今后再从第二份文件中间截取一段历史，引用将需要这个以 `0002` 结尾的物理标识。按线程 ID 查找只能得到候选集合。

### 历史前缀

前缀是从文件开头连续保留的一段记录。分页历史通过 `session_meta.payload.history_base` 指明从哪一份 rollout 保留到哪个位置。下面是 [`HistoryPosition` 的字段声明](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L3603-L3617)，省略注释。

```rust
pub struct HistoryPosition {
    pub thread_id: ThreadId,
    pub end_ordinal_exclusive: u64,
    pub end_byte_offset: u64,
}
```

`thread_id` 这个旧字段名沿用至今，在这里存放的是提供前缀的 rollout ID。`end_ordinal_exclusive` 是第一个不纳入前缀的序号。`end_byte_offset` 是最后一条保留记录之后的字节位置，计算范围从这份源文件的第一个字节开始，包含行末换行符。对 `.jsonl.zst` 文件，计量单位是解压后的 JSONL 字节。

[分叉位置的计算](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/paginated_fork.rs#L117-L210)直接体现了两种接口的差别。保留到某轮结束时，取结束记录的序号加一和该行结束后的字节位置。回退到某轮开始之前时，取开始记录的序号和该行起始字节位置。两种切点之间可能还夹有迟到事件或设置记录，即使保留下来的完整轮次相同，前缀的字节数也未必相同。

新文件按[分页序号分配规则](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/ordinal.rs#L22-L51)让自己的首条元数据从排他边界开始编号。若一份源文件首条序号为 500，保留到 517 之前，且中间无缺号，那么该文件实际贡献的记录数是 `517 − 500 = 17`。它自身还可能引用更早的前缀。逐级向前定位时，序号可以跨文件延续，字节偏移却在每个文件里重新从零起算。

`forked_from_ordinal_exclusive` 另存从逻辑分叉来源继承的边界。一个分叉线程自己也可以回退，当前 `history_base` 可能转为指向该线程自己的旧文件。此时分叉来源仍是最初那条线程。若退到继承历史内部，保留自原线程的范围还会缩小。[`SessionMeta` 中的两个位置字段](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L3635-L3648)由此可以描述不同的历史关系。

### 跨日期的文件实例

再看跨日保存的匿名实测案例 T2，即两份主文件分属两个日期目录、子文件与主文件并排存放的那组记录。两次观察沿用同一逻辑线程和两份物理文件，分别用 A、B 表示原文件与后继文件。它们存放在不同日期的目录中。为了避免将仍在增长的文件当作固定样本，表中分别列出两次读取的结果。

| Windows 本地观察日期 | A 的完整行数 | B 的完整行数 | B 引用的 A 前缀 | 沿 B 读取的物理记录总数 |
| --- | ---: | ---: | ---: | ---: |
| 2026-12-14 | 2,157 | 6,223 | 2,148 行 | 8,371 |
| 2026-12-17 | 2,157 | 9,121 | 2,148 行 | 11,269 |

第一次观察时 A 是明文。第二次观察时 A 已成为 `.jsonl.zst`，解压后仍有 2,157 行。B 的 `history_base` 指向 A，`end_ordinal_exclusive` 为 2,148，`end_byte_offset` 为 7,938,515。解压 A 后，从第一个字节累计到第 2,148 行末尾的换行符，正好是 7,938,515 字节。最后保留的序号为 2,147，B 的首行序号为 2,148。第二次读取时，状态库中的当前路径仍指向 B。

```text
A   序号 0 … 2147  │ 2148 … 2156
    共同保留的前缀  │ 原文件独有的 9 行
B                   2148 …  新文件独有的后续记录
```

A 中第 2,149 至 2,157 行包含一次启动和中止。B 的开头重用了相同的九个序号，但写入了另一组内容。按「线程 ID、序号」合并会把九对不同记录压成九行。这个做法在第二次观察中恰好也能得到 11,269 行，数量正确却可能混入 A 的尾段。区分原始记录时，至少要带上物理文件身份和位置。

若要保存第二次观察时的全部物理证据，两个文件合计 `2,157 + 9,121 = 11,278` 行。若要沿当前路径 B 浏览，取 A 的有效前缀再接 B，共 `2,148 + 9,121 = 11,269` 行。这里计算的是原始记录数量，包含元数据，不等于分页界面中的条目数。

### 旧格式中的历史副本

较早的分叉可能将历史直接写入新文件。2026 年 12 月 14 日复核的一组 9 月样本中，来源文件有 1,014 行，分叉文件有 2,336 行。分叉文件没有 `history_base`。只比较外层类别、内层类型、调用键和轮次键时，前 976 行都相符，第 977 行首次出现差异，第 978 行开始新的轮次。

其中 8 个轮次键、148 个调用键和 157 个响应键重合。分叉文件中有 86 条完成事件已经改写为新线程 ID，157 条用量明细却仍指向来源线程。单凭条目中的执行线程无法还原全部复制关系。观察到 `forked_from_id` 可以确定逻辑来源，只有明确的物理前缀引用才能支持按字节拼接。已经复制到新文件中的历史若再接一遍来源文件，就会重复计算。

## 第十二章　子代理

### 派生与交互

子代理（Sub-agent）在自己的线程中接收任务并执行。库存修复还可以采用另一种分工。主线程负责修改 `inventory.js`，派生一个子代理审查空数组、单元素数组和普通数组的测试覆盖。主线程与子线程可以同时推进，各自记录轮次、调用与结果。

下面的父线程活动和子文件首行元数据取自这一分工的合成示例。第一段仅展示父线程的 `item_completed` 载荷，第二段展示子文件首条 `session_meta` 的部分载荷。

```json
{
  "type": "item_completed",
  "thread_id": "019b6000-1111-7000-8000-000000000001",
  "turn_id": "turn_inventory_1",
  "item": {
    "type": "SubAgentActivity",
    "id": "activity_review",
    "kind": "started",
    "agent_thread_id": "019b6000-1111-7000-8000-000000000003",
    "agent_path": "/root/review"
  }
}
```

```json
{
  "id": "019b6000-1111-7000-8000-000000000003",
  "session_id": "019b6000-1111-7000-8000-000000000001",
  "parent_thread_id": "019b6000-1111-7000-8000-000000000001",
  "forked_from_id": "019b6000-1111-7000-8000-000000000001",
  "agent_path": "/root/review",
  "subagent_history_start_ordinal": 22
}
```

第一段的 `thread_id` 表示记录活动的线程，`agent_thread_id` 指向活动涉及的代理。第二段的 `id` 与该代理相符，`parent_thread_id` 又回指第一段，因此能确定直属父子关系。`agent_path` 是代理的层级路径，与工作目录 `D:\demo\inventory` 无关。

这里的 `forked_from_id` 表示子代理还从父级取得了部分历史。Codex 也能[为新代理准备独立的初始历史](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/agent/control/spawn.rs#L882-L915)。在 2026 年 12 月 14 日复核的 115 份明文记录中，共有 94 个不同的子线程，其中 79 个同时声明父级和分叉来源，另有 15 个只声明父级。只看分叉来源会漏掉后一组，也会把用户主动创建的独立分叉误归为子代理。

[`SubAgentActivityKind`](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L4943-L4966)包括 `started`、`interacted`、`interrupted` 和 `completed`。其中 `interacted` 只说明发生了交互。同批样本中 1,189 次交互有 777 次指向直接父级，346 次指向直接子级，66 次指向兄弟线程。根据交互方向画派生树，会把兄弟间的协作误画成父子关系。

### 继承的上下文

子代理需要理解父线程提出的约束，例如空列表应返回零且不能改动输入数组。Codex 可以在启动子线程时把相关历史交给它。为模型准备的历史中可能含有父级的用户消息、已经完成的工具结果和截取时仍在进行的轮次。子代理读取这些历史时，并没有重新执行其中的操作。

[子代理历史准备过程](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/agent/history.rs#L47-L123)会按继承方式和内容的保留标记选择记录。分页历史在这一路径上可以省去父级已经完成的展示条目和用量快照，压缩记录中嵌入的最近用量明细也会被清除。复制后的历史可能比来源短，外层写入时间也会改变。用子文件行号或时间戳逐条对齐父文件，通常得不到正确结果。

元数据中的 `subagent_history_start_ordinal` 表示进入子线程自身展示历史的第一条序号。示例的边界为 22，序号 0 至 21 在边界之前。第一行即使落在这段区间内，也要先读它以确认子线程身份。对于首序号为 0 且逐行递增的文件，序号 22 在第 23 行。若文件从其他序号起步，就需要按记录本身的 `ordinal` 定位。

[分页历史写入过程](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/thread-store/src/local/thread_history_materialization.rs#L314-L328)在越过这些继承行时仍推进读取位置，同时不为它们生成子线程的轮次或条目。于是「子代理获得的背景」和「子代理自己完成的工作」各自有了明确的读取范围。

### 父子轮次实例

一对来自 2026 年 12 月 7 日目录的匿名样本，首行 `cli_version` 均为 `0.173.0-alpha.4.1`。父文件 P 共 163 行，子文件 S 共 162 行。P 中有两轮，分别记为 A、B。S 中的本地轮次记为 X、Y。表中行号均从各自文件的第 1 行起算。

| 文件与行号 | 观察结果 |
| --- | --- |
| P 第 2、28、30、31 行 | A 开始，父级调用 `spawn_agent`，随后出现 S 的启动活动和同键返回 |
| S 第 1、2 行 | 第一条元数据声明 S 和边界 22，第二条元数据保留 P 的身份 |
| S 第 3、19、20 行 | A 的开始、父级派发调用和 A 的中止标记再次出现，序号都小于 22 |
| S 第 23、24、75 行 | 先应用线程设置，再开始并完成 X，X 的 `root_turn_id` 为 A |
| P 第 63、64 行 | A 正常完成，下一行才写入 S 的完成活动 |
| P 第 66、87、146、163 行 | B 开始，与同一个 S 交互，再次收到完成活动，B 结束 |
| S 第 76、162 行 | Y 开始并结束，Y 的 `root_turn_id` 改为 B |

这里有两个顶层轮次、两个子轮次和一个子线程。S 中第 20 行的中止属于继承片段，不能覆盖 P 中第 63 行的终态。S 中第 2 行的父级元数据也不能覆盖第 1 行确立的文件身份。父级收到两次完成活动时，子线程数量仍为一个。

`root_turn_id` 将工作归到最初触发它的顶层轮次。继续派生孙代理时，`parent_thread_id` 只向上一级，`root_turn_id` 却可以直接指回顶层任务。把根轮次固定在线程上，会误判案例中 S 在第二次工作时的归属。

### 版本差异

一份 2026 年 9 月的压缩子文件共 103 行，首行版本为 `0.154.0-alpha.6.2`。九条轮次开始事件都缺少 `root_turn_id`，每轮却有一条 `token_usage_record`。按 `thread_id` 和 `turn_id` 将明细归回本轮，再读取明细的 `root_turn_id`，就能从同一子线程中分出两组工作。

| 子文件范围 | 用量明细所在行 | 父文件中相应轮次的起止行 |
| --- | --- | --- |
| 第 1 至 6 轮 | 12、24、35、46、57、68 | 1,207 至 2,277 |
| 第 7 至 9 轮 | 79、90、101 | 2,279 至 2,335 |

父文件中的两个轮次 ID 分别命中两组根轮次，时间范围也相容。若只知道时间重叠，尚不足以确认对应关系。该例说明同一个关联标识能在不同记录中保存，不能凭某个版本的单一字段缺失认定关系不存在。

旧记录中的边界也可能与实测内容矛盾。12 月 14 日核对的压缩样本中，有 12 份 9 月文件仅有一条元数据，声明了父级且没有分叉来源，边界恰为文件末序号加一。其中 11 份已有明确指向自身的执行条目，涉及 48 轮。按边界直接排除全部内容就会遗漏这些本地执行。遇到此类矛盾，保留原始边界和带有执行线程 ID 的证据，单独标明冲突。另一份只有三行，缺少可核实的执行，不能据此补出轮次。

## 第十三章　上下文压缩

### 上下文窗口

上下文窗口（Context Window）是一次模型处理能够容纳的上下文范围。线程可以持续数月，模型在某次请求中能同时处理的内容却有上限。库存项目经过多轮调试后，历史里可能已有长篇源码、重复的测试输出和多次尝试。继续工作需要保留目标、已作出的决定和必要的近期细节，同时为下一次输入和输出留出空间。

上下文压缩（Compaction）改变模型接下来使用的历史表示。文件层的 Zstandard 压缩则保留原始 JSONL 的全部字节。两者能够独立出现，一份明文文件可以包含多次上下文压缩，一份 `.jsonl.zst` 也可以完全没有压缩事件。

[自动压缩的调度逻辑](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/session/turn.rs#L1933-L1958)会检查当前上下文的占用、配置的限制和已准备好的后台结果。压缩可能发生在新一轮开始执行前、当前轮次处理过程中或轮次尾部。也可以通过 [`thread/compact/start`](https://learn.chatgpt.com/docs/app-server#trigger-thread-compaction)主动发起。这一请求会立即返回空对象，实际进度由轮次和条目通知报告。收到请求回执时，新的历史还未必就绪。

### 替代历史

Codex 可以请求模型产生精简内容，并将它与仍需保留的输入组合成新的历史。以库存任务为例，旧历史可能保存了四份不同版本的测试输出。精简后的模型上下文只需保留空列表返回零的约束、已修改的文件、最近一次失败及接下来要验证的情况。早先的输出依然可以从原有历史中查看。

不同压缩路径组织新历史的方式有所区别。[本地组织摘要的路径](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/compact.rs#L93-L125)把前缀和当前环境信息插入适当位置。[远程压缩的一条路径](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/compact_remote_v2.rs#L587-L634)选择需要保留的条目，并将压缩输出插入新序列。启用特定的 [Token 预算模式](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/compact_token_budget.rs#L16-L68)后，也可以直接建立新窗口，整个过程不发起远程摘要请求。观察到一次压缩活动，因而不能直接增加一次模型请求计数。

`compacted` 是记录这次替换结果的顶层类型。[`CompactedItem`](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/history/src/lib.rs#L621-L642)中与历史和窗口直接相关的字段如下，省略其他字段和说明。

```rust
pub struct CompactedItem {
    pub message: String,
    pub replacement_history: Option<Vec<ResponseItemEnvelope>>,
    pub window_number: Option<u64>,
    pub first_window_id: Option<codex_protocol::ContextWindowId>,
    pub previous_window_id: Option<codex_protocol::ContextWindowId>,
    pub window_id: Option<codex_protocol::ContextWindowId>,
    pub compaction_response_id: Option<String>,
    pub latest_token_usage_record: Option<TokenUsageRecord>,
}
```

`message` 可保存摘要文本，某些路径上它为空。真正供后续重建使用的 `replacement_history` 是有顺序的条目集合。把它展开后能再次看到一些早先的消息，读取这些副本时不能把它们当作新发送的消息。

磁盘上的数组与内存对象还有一处差别。内存中的 `ResponseItemEnvelope` 将条目与附加信息放在一起。[序列化代码](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/history/src/rollout_payload.rs#L505-L614)可以把它们分别放入 `replacement_history` 和 `replacement_history_metadata` 两个平行数组。两者都存在时，按相同下标还原一个条目。长度不相等意味着对应关系已损坏，将两列分别过滤空值再拼接会破坏原有顺序。

### 检查点

检查点（Checkpoint）是足以恢复某阶段状态的一组持久化数据。一次替代历史安装完毕后，Codex 还需要记住这段历史对应的环境、轮次和设置。[会话写入逻辑](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/session/mod.rs#L5680-L5720)将几类记录一起保存。

| 写入顺序 | 记录 | 恢复时的作用 |
| ---: | --- | --- |
| 1 | `compacted` | 给出替代历史、窗口身份以及可能存在的最近用量明细 |
| 2 | `world_state` | 记录当时的环境状态基线，供后续识别变化 |
| 3 | `turn_context` | 保留生成这一历史时采用的轮次上下文 |
| 4 | `event_msg` 中的 `thread_settings_applied` | 记录线程当时生效的设置 |

较新的检查点还可能带有 `resume_metadata`。[恢复元数据](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/history/src/compaction_resume_metadata.rs#L15-L44)可以保存动态工具快照、上一轮设置、最近启动的轮次 ID 等。这样，运行时即使省略大量旧行，仍能恢复仅从一段文字摘要无法取得的信息。

[反向扫描器](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/rollout/src/model_context.rs#L26-L67)从最新记录开始查找。遇到的最新一次 `compacted` 同时含有替代历史和窗口编号时，就可以停在这里，再把收集到的记录恢复为正序。若最新一次压缩缺少这两项中的任一项，扫描器会一直读取到开头。即使更早有一份完整检查点，后来的不完整压缩也已影响现存历史，不能径直跳过它。

[重建阶段](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/session/rollout_reconstruction.rs#L563-L647)先安装仍然有效的替代历史，再依次处理后续模型消息、工具结果和代理通信等记录。较早格式若只保留压缩文本，重建时可以用当时已有的历史与文本重新构造精简内容。由此得到的是可供接续的上下文。精确还原某次网络请求的所有字段仍需相应请求本身的记录。

### 窗口之间的关系

`first_window_id` 表示这一系列窗口的起点，`previous_window_id` 指向直接前窗，`window_id` 指向当前窗口，`window_number` 描述演进到第几步。下图用 W0 等代号表示实际窗口 ID。

```text
W0
└─ W1   window_number = 1
   ├─ W2   window_number = 2   主线程继续
   └─ W3   window_number = 2   继承 W1 的分支继续
```

W2 与 W3 都可以记录 `first_window_id = W0` 和 `previous_window_id = W1`，窗口编号也相同。要分清这两条历史，仍需保留它们各自的窗口 ID 与来源线程。当前[窗口标识类型](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/context_window_id.rs#L1-L43)既能表示 UUIDv7 字符串，也支持带生成信息的结构。另有[旧格式兼容逻辑](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/history/src/rollout_payload.rs#L616-L624)会把数字型 `window_id` 解释为旧窗口编号，不能直接将这个数字和新格式的唯一标识比较。

2026 年 12 月 14 日的 115 份明文样本共含 62 条 `compacted`。其中 25 条可以核实为所在文件的本线程压缩，其余 37 条出现在子文件继承历史中。将 25 个窗口按前窗引用连接，有 15 个能找到前一次压缩，其中 7 个连接到父线程。余下 10 个均为编号 1，前窗指向初始窗口。仅按「起点、窗口编号」分组，样本中最多有四个不同窗口落入同一组。

## 第十四章　Token 用量

### 单次响应

Token 是模型分词后处理的基本单位。一段中文、一条路径或一段程序都可能分成多个 Token。同一份源码在不同请求中反复作为输入出现，每次请求都可能有自己的输入量和缓存命中量。文件字节数、可见字符数和 Token 数不能直接互换。

模型的一次处理结果称为响应（Response），用 `response_id` 标识。一轮库存修复可以先产生读取文件的调用，再根据结果提出补丁、请求测试、撰写答复。每次模型响应可以贡献一条用量明细，单次响应也可以提出多项工具调用。统计响应时应从响应记录出发。

[`TokenUsage` 的持久化字段](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L2651-L2687)通常按下表理解。

| 字段 | 含义 |
| --- | --- |
| `input_tokens` | 本次报告的输入量 |
| `cached_input_tokens` | 输入中命中缓存的部分 |
| `cache_write_input_tokens` | 提供方报告的缓存写入相关输入量，较早记录可能缺少此字段 |
| `output_tokens` | 本次报告的输出量 |
| `reasoning_output_tokens` | 输出中归为推理的部分 |
| `total_tokens` | 这一组计数所报告的总量 |

例如一次响应的输入为 1,400，其中缓存命中 900，输出为 100，其中推理 30。按输入与输出合计，得到 1,500。把 900 和 30 再加一次会重复计算。若专门分析未命中缓存的输入，可按[协议中的计算方式](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/protocol/src/protocol.rs#L2850-L2865)得出 `1,400 − 900 = 500`。这组计数本身不提供货币金额。

### 单次、轮次与线程累计

下面是一条合成的 `token_usage_record` 载荷选摘。为突出三个层次，两个累计对象只保留总数。

```json
{
  "thread_id": "019b6000-1111-7000-8000-000000000001",
  "turn_id": "turn_inventory_1",
  "session_id": "019b6000-1111-7000-8000-000000000001",
  "root_turn_id": "turn_inventory_1",
  "response_id": "resp_result",
  "usage": {
    "input_tokens": 1400,
    "output_tokens": 100,
    "total_tokens": 1500
  },
  "turn_token_usage": {
    "total_tokens": 4750
  },
  "thread_token_usage": {
    "total_tokens": 4750
  }
}
```

`usage` 是本次响应的增量。`turn_token_usage` 表示到本次响应为止的轮次累计。`thread_token_usage` 则沿当前线程历史继续累计。在首轮中，轮次和线程恰好同时从零开始。下一轮第一条响应若为 600，连续历史下的新轮次累计为 600，线程累计为 5,350。

[会话状态中的累加逻辑](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/state/session.rs#L265-L305)从最近一条已保存的明细出发。最近明细的轮次与当前相同时，沿用它的轮次累计，否则重新从零起算。线程累计则接着最近明细的线程累计递增。恢复时，[最近明细的查找](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/session/mod.rs#L2356-L2369)也会遇到压缩检查点内保存的 `latest_token_usage_record`。这使恢复后的第一条新记录有可能带着很大的起始累计值。

例如同一轮连续出现四条明细，总量分别为 900、1,100、1,250、1,500。四条轮次累计依次为 900、2,000、3,250、4,750。把四个增量相加或读取最后一个累计都得到 4,750，四个累计相加则得到 10,900，第一笔用量在其中出现了四次。

读取从中途开始的片段时，可将首条可见累计减去首笔可见增量，得到这段记录开始前已经带入的基数。若只保留示例中的最后一条，前序基数为 `4,750 − 1,500 = 3,250`。单凭这一条明细无法再把基数拆成若干次历史响应。

### 用量快照

`event_msg` 中的 `token_count` 提供某一时点的用量状态。`info.last_token_usage` 是最近读数，`info.total_token_usage` 是这个状态维护的累计值，`info.model_context_window` 可以给出上下文窗口大小。`info` 本身也可能为空。限额和用量由不同字段承载，只有限额更新时，未提供的用量应保留为空。

快照没有与明细相同的响应 ID。同一读数可能因状态刷新出现两次。若希望核对二者，可以先在同一份文件里找到快照之前最近的明细，再比较分项、轮次和附近是否发生压缩。没有新的响应证据时，重复快照不会增加已观察到的用量。

还有一种重要情况。Codex 可以在[重新估算上下文](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/session/mod.rs#L6671-L6714)时，把新的估计值写进 `last_token_usage.total_tokens`，并把输入、输出等其他五项置零。这里总数表示当前上下文的估计规模。这种读数与模型返回的单次响应具有相同的字段外观，含义要结合前后的事件辨认。

### 压缩前后的对账

匿名样本 K1 来自 2026 年 10 月 29 日的目录，首行版本为 `0.165.0-alpha.1.2`，全文件 2,988 行。以下选取第一次压缩附近的记录，明细的两列取 `usage.total_tokens` 和 `thread_token_usage.total_tokens`，快照的两列取 `info.last_token_usage.total_tokens` 和 `info.total_token_usage.total_tokens`。

| 物理行 | 内容 | 本次或最近读数 | 相应累计 |
| ---: | --- | ---: | ---: |
| 184 | 普通响应明细 | 244,321 | 2,887,125 |
| 188 | 压缩前快照 | 244,321 | 2,887,125 |
| 189 | 压缩响应明细 | 255,976 | 3,143,101 |
| 190 | `compacted`，窗口编号 1，嵌有第 189 行的用量副本 | — | — |
| 191 至 193 | 环境状态、轮次上下文和线程设置 | — | — |
| 194 | 压缩后快照 | 45,063 | 2,887,125 |
| 195 | `ContextCompaction` 完成条目 | — | — |
| 197 | 下一次普通响应明细 | 40,902 | 3,184,003 |
| 200 | 下一次快照 | 40,902 | 2,928,027 |

第 189 行记录输入 249,517、输出 6,459，合计 255,976。第 190 行的 `compaction_response_id` 命中这条明细的 `response_id`，嵌入的明细内容也完全一致。因而这两行合计只贡献一次响应。其他样本中的 `latest_token_usage_record` 只保证是写检查点时最近可达的明细，必须核对响应 ID 后才能认定它属于压缩本身。

第 194 行除总数 45,063 外其余五项全为零。第 197 行实际报告的下一次输入是 40,809，输出 93，总量 40,902。压缩前后依次出现的 255,976、45,063、40,809，分别衡量生成新历史的响应量、压缩后上下文估计量和下一次请求的实际输入量。

再比较两条累计曲线。第 197 行的 3,184,003 减去第 200 行的 2,928,027，差额为 255,976，恰好等于第一次压缩响应的用量。第二次压缩又产生 253,267，随后两条累计曲线的差额变成 `255,976 + 253,267 = 509,243`。

2026 年 12 月 14 日复核的 115 份明文文件中，共有 8,480 条响应用量明细和 8,499 条快照。8,461 条明细各对应一份快照，另外 19 条各对应两份。在这批文件中，逐列比较六项计数，线程明细累计减去快照累计，均等于本文件截至当时能确认的本线程压缩响应增量之和。该等式描述这批数据的观察结果，不能用它改写其他版本中不相等的数字。

### 旧记录与缺失数据

12 月 14 日按月份和目录选取的九份压缩样本中，4 月与 8 月的活动目录、5 月的归档目录各有一份记录只含快照，没有独立的响应用量明细。三份合计 22 条快照，其中两条没有有效 `info`。这时只能描述保存下来的状态读数，无法补造逐次响应及其 ID。

同样，记录了用量也无法保证某次响应完整成功。[未完成响应的处理路径](https://github.com/openai/codex/blob/93fa3c4db59f6e85703253ce68cd54c8fac4f958/codex-rs/core/src/session/mod.rs#L6447-L6476)在能取得响应 ID 和用量时仍可记下已发生的消耗。统计完成次数应核对轮次与响应状态，统计用量则保留这些已报告的数字。遇到继承副本、同键冲突或缺失片段时，先说明统计的历史范围，再报告能核实的总量。

## 第十五章　综合解析实例

### 两份文件

本例用一组可以逐行演算的合成数据，重建库存线程在回退之后保留的对话。为缩短样本，只演示主线程直接完成修复的情形，省去子代理、环境正文和与演算无关的字段。这里的时间、序号和字节数都按这份独立样本重新安排。所有行都是合法 JSON，字段经过选摘，不能作为完整的 Codex 导入文件。

工作目录为 `D:\demo\inventory`。状态库中线程名称为「库存空列表修复」，`threads.id` 为 `019b6000-1111-7000-8000-000000000001`，当前路径的文件名包含第二个 UUID `019b6000-1111-7000-8000-000000000002`。两份日志在同一天的目录中。

```text
sessions\2026\12\10\
├── rollout-2026-12-10T09-15-00-019b6000-1111-7000-8000-000000000001.jsonl
└── rollout-2026-12-10T09-40-00-019b6000-1111-7000-8000-000000000001_019b6000-1111-7000-8000-000000000002.jsonl
```

先读当前文件。这里取刚完成回退、尚未追加新任务的时刻，保留一条新的元数据记录。

```jsonl
{"timestamp":"2026-12-10T01:40:00.125Z","ordinal":22,"type":"session_meta","payload":{"id":"019b6000-1111-7000-8000-000000000001","session_id":"019b6000-1111-7000-8000-000000000001","cwd":"D:\\demo\\inventory","cli_version":"0.174.0-alpha.17","history_mode":"paginated","history_base":{"thread_id":"019b6000-1111-7000-8000-000000000001","end_ordinal_exclusive":22,"end_byte_offset":6631}}}
```

首行声明的 `id` 仍是原线程。`history_base.thread_id` 指向 09:15 文件的物理 ID，排他序号是 22，字节位置是 6,631。当前文件只含一行，仍可引用完整的一轮对话。

### 原文件

下列 24 行就是 09:15 文件的精简内容。每个对象占一个物理行，字符串中的 `\n` 是两个可见字符组成的 JSON 转义。字节计算采用无 BOM 的 UTF-8，每行末尾含一个 LF，最后一行也含 LF。

```jsonl
{"timestamp":"2026-12-10T01:15:00.125Z","ordinal":0,"type":"session_meta","payload":{"id":"019b6000-1111-7000-8000-000000000001","session_id":"019b6000-1111-7000-8000-000000000001","cwd":"D:\\demo\\inventory","cli_version":"0.174.0-alpha.17","history_mode":"paginated"}}
{"timestamp":"2026-12-10T01:15:01.000Z","ordinal":1,"type":"event_msg","payload":{"type":"task_started","turn_id":"turn_inventory_1","root_turn_id":"turn_inventory_1","started_at":1796865301}}
{"timestamp":"2026-12-10T01:15:01.025Z","ordinal":2,"type":"turn_context","payload":{"turn_id":"turn_inventory_1","root_turn_id":"turn_inventory_1","cwd":"D:\\demo\\inventory"}}
{"timestamp":"2026-12-10T01:15:01.050Z","ordinal":3,"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"检查库存统计，修复空列表的合计值并运行测试"}],"internal_chat_message_metadata_passthrough":{"turn_id":"turn_inventory_1","content_item_kinds":["user.text"]}}}
{"timestamp":"2026-12-10T01:15:01.060Z","ordinal":4,"type":"event_msg","payload":{"type":"item_completed","thread_id":"019b6000-1111-7000-8000-000000000001","turn_id":"turn_inventory_1","item":{"type":"UserMessage","id":"u1","content":[{"type":"text","text":"检查库存统计，修复空列表的合计值并运行测试","text_elements":[]}]}}}
{"timestamp":"2026-12-10T01:15:02.500Z","ordinal":5,"type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"Get-Content .\\\\inventory.js\"}","call_id":"call_read"}}
{"timestamp":"2026-12-10T01:15:02.510Z","ordinal":6,"type":"token_usage_record","payload":{"thread_id":"019b6000-1111-7000-8000-000000000001","turn_id":"turn_inventory_1","session_id":"019b6000-1111-7000-8000-000000000001","root_turn_id":"turn_inventory_1","response_id":"resp_read","usage":{"input_tokens":840,"output_tokens":60,"total_tokens":900},"turn_token_usage":{"total_tokens":900},"thread_token_usage":{"total_tokens":900}}}
{"timestamp":"2026-12-10T01:15:02.950Z","ordinal":7,"type":"event_msg","payload":{"type":"item_completed","thread_id":"019b6000-1111-7000-8000-000000000001","turn_id":"turn_inventory_1","item":{"type":"CommandExecution","id":"cmd1","command":["pwsh","-Command","Get-Content .\\inventory.js"],"status":"completed","exit_code":0}}}
{"timestamp":"2026-12-10T01:15:02.970Z","ordinal":8,"type":"response_item","payload":{"type":"function_call_output","call_id":"call_read","output":"return values.reduce((a, b) => a + b);"}}
{"timestamp":"2026-12-10T01:15:04.000Z","ordinal":9,"type":"response_item","payload":{"type":"custom_tool_call","name":"apply_patch","call_id":"call_patch","input":"*** Begin Patch\n*** Update File: inventory.js\n@@\n-return values.reduce((a, b) => a + b);\n+return values.reduce((a, b) => a + b, 0);\n*** End Patch"}}
{"timestamp":"2026-12-10T01:15:04.010Z","ordinal":10,"type":"token_usage_record","payload":{"thread_id":"019b6000-1111-7000-8000-000000000001","turn_id":"turn_inventory_1","session_id":"019b6000-1111-7000-8000-000000000001","root_turn_id":"turn_inventory_1","response_id":"resp_patch","usage":{"input_tokens":1020,"output_tokens":80,"total_tokens":1100},"turn_token_usage":{"total_tokens":2000},"thread_token_usage":{"total_tokens":2000}}}
{"timestamp":"2026-12-10T01:15:04.040Z","ordinal":11,"type":"event_msg","payload":{"type":"item_completed","thread_id":"019b6000-1111-7000-8000-000000000001","turn_id":"turn_inventory_1","item":{"type":"FileChange","id":"edit1","status":"completed","changes":{"D:\\demo\\inventory\\inventory.js":{"type":"update","unified_diff":"@@ -2 +2 @@\n-return values.reduce((a, b) => a + b);\n+return values.reduce((a, b) => a + b, 0);\n","move_path":null}}}}}
{"timestamp":"2026-12-10T01:15:04.060Z","ordinal":12,"type":"response_item","payload":{"type":"custom_tool_call_output","call_id":"call_patch","output":"已更新 inventory.js"}}
{"timestamp":"2026-12-10T01:15:06.000Z","ordinal":13,"type":"response_item","payload":{"type":"function_call","name":"exec_command","arguments":"{\"cmd\":\"node --test inventory.test.js\"}","call_id":"call_test"}}
{"timestamp":"2026-12-10T01:15:06.030Z","ordinal":14,"type":"token_usage_record","payload":{"thread_id":"019b6000-1111-7000-8000-000000000001","turn_id":"turn_inventory_1","session_id":"019b6000-1111-7000-8000-000000000001","root_turn_id":"turn_inventory_1","response_id":"resp_test","usage":{"input_tokens":1170,"output_tokens":80,"total_tokens":1250},"turn_token_usage":{"total_tokens":3250},"thread_token_usage":{"total_tokens":3250}}}
{"timestamp":"2026-12-10T01:15:06.530Z","ordinal":15,"type":"event_msg","payload":{"type":"item_completed","thread_id":"019b6000-1111-7000-8000-000000000001","turn_id":"turn_inventory_1","item":{"type":"CommandExecution","id":"cmd2","command":["pwsh","-Command","node --test inventory.test.js"],"status":"completed","exit_code":0,"aggregated_output":"# tests 2\n# pass 2\n# fail 0\n"},"started_at_ms":1796865306120,"completed_at_ms":1796865306520}}
{"timestamp":"2026-12-10T01:15:06.560Z","ordinal":16,"type":"response_item","payload":{"type":"function_call_output","call_id":"call_test","output":"# tests 2\n# pass 2\n# fail 0\n"}}
{"timestamp":"2026-12-10T01:15:09.100Z","ordinal":17,"type":"response_item","payload":{"type":"message","id":"msg_result","role":"assistant","content":[{"type":"output_text","text":"空列表合计现在为 0，两个测试均通过。"}],"phase":"final_answer"}}
{"timestamp":"2026-12-10T01:15:09.120Z","ordinal":18,"type":"event_msg","payload":{"type":"item_completed","thread_id":"019b6000-1111-7000-8000-000000000001","turn_id":"turn_inventory_1","item":{"type":"AgentMessage","id":"msg_result","content":[{"type":"Text","text":"空列表合计现在为 0，两个测试均通过。"}],"phase":"final_answer"}}}
{"timestamp":"2026-12-10T01:15:09.200Z","ordinal":19,"type":"token_usage_record","payload":{"thread_id":"019b6000-1111-7000-8000-000000000001","turn_id":"turn_inventory_1","session_id":"019b6000-1111-7000-8000-000000000001","root_turn_id":"turn_inventory_1","response_id":"resp_result","usage":{"input_tokens":1400,"output_tokens":100,"total_tokens":1500},"turn_token_usage":{"total_tokens":4750},"thread_token_usage":{"total_tokens":4750}}}
{"timestamp":"2026-12-10T01:15:09.210Z","ordinal":20,"type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"total_tokens":1500},"total_token_usage":{"total_tokens":4750}}}}
{"timestamp":"2026-12-10T01:15:09.250Z","ordinal":21,"type":"event_msg","payload":{"type":"task_complete","turn_id":"turn_inventory_1","started_at":1796865301,"completed_at":1796865309,"duration_ms":8250}}
{"timestamp":"2026-12-10T01:32:00.000Z","ordinal":22,"type":"event_msg","payload":{"type":"task_started","turn_id":"turn_inventory_2"}}
{"timestamp":"2026-12-10T01:32:05.000Z","ordinal":23,"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"turn_inventory_2","reason":"interrupted"}}
```

### 前缀复算

第 1 行确认来源线程和分页模式。第 22 行的序号为 21，第 23 行的序号为 22。因此前缀恰好止于第 22 行末尾。以下用 JavaScript 复算字节位置，`text` 表示上面 24 行的原始文本，不含 Markdown 围栏。这里专门把复制示例时可能引入的 CRLF 还原成约定的 LF。读取真实文件时应以原始字节为准，不改换行格式。

```js
const lines = text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n")
const encoder = new TextEncoder()
let offset = 0
for (const [index, line] of lines.entries()) {
    const row = JSON.parse(line)
    offset += encoder.encode(line + "\n").length
    if ([0, 4, 15, 21, 23].includes(row.ordinal)) {
        console.log(index + 1, row.ordinal, offset)
    }
}
```

| 行号 | 序号 | 含该行换行符的累计字节数 |
| ---: | ---: | ---: |
| 1 | 0 | 271 |
| 5 | 4 | 1,327 |
| 16 | 15 | 4,985 |
| 22 | 21 | 6,631 |
| 24 | 23 | 6,926 |

前缀末条序号加一等于 22，累计字节位置等于 6,631，新文件首条序号也等于 22。三处数值相符。按当前分支取旧文件前 22 行，再接新文件的 1 行，共 23 条物理记录。旧文件第 23 行的第二轮开始和第 24 行的中止仍保存在原处，均不属于这一视图。

### 轮次与执行过程

在保留范围内，第 2 行开始 `turn_inventory_1`，第 22 行结束它，耗时 8,250 毫秒。第 3 行记录工作目录。第 4 行是进入模型历史的请求，第 5 行是供展示的用户条目，两条记录共同描述一次输入。

| 工作 | 模型声明与返回 | 独立执行条目 | 从原始内容得到的结果 |
| --- | --- | --- | --- |
| 读取源码 | 第 6、9 行，`call_read` | 第 8 行，`cmd1` | 读取命令退出码为 0，返回的归约表达式未给初值 |
| 修改实现 | 第 10、13 行，`call_patch` | 第 12 行，`edit1` | `inventory.js` 的差异中增加了初值 0，补丁状态为完成 |
| 运行测试 | 第 14、17 行，`call_test` | 第 16 行，`cmd2` | 命令退出码为 0，测试报告列出两项通过 |

表中调用与返回使用相同协议和调用键。执行条目另有自己的 ID。将它们并列，是因为命令内容、变更路径、差异文本和测试输出彼此相符。若同一时间又执行了一次相同命令，缺少直接关联键时，不能仅靠内容断定各自对应哪次调用。

第 18、19 行共用 `msg_result`，阶段均为 `final_answer`。在这份分页示例中，用户消息、两条命令、一次文件变更和助手消息共形成五个完成条目。若按模型交互统计，则有三次工具声明和三条同键返回。两种统计针对不同对象，数量不必相等。

### 用量与结论

第 7、11、15、20 行分别记录四个不同响应。输入量合计 `840 + 1,020 + 1,170 + 1,400 = 4,430`，输出量合计 `60 + 80 + 80 + 100 = 320`，总量为 4,750。它与第 20 行的轮次累计和线程累计一致。第 21 行再次出现 1,500 和 4,750，分别对应最近一次读数和累计快照，均不再相加。

沿当前分支可以还原出一轮完整的库存修复。旧实现直接归约数组，补丁增加初值 0，随后测试程序报告两项通过，助手在同一轮给出总结。若还需要证明其中某一项专门测试空列表，现有输出缺少测试名称和断言，结论应止于已观察到的实现变化和测试结果。这样形成的会话记录既保留了人能够顺序阅读的经过，也能把每项判断落实到具体文件、行号和字段。
