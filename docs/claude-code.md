# Claude Code 会话数据与解析

## 第一章　Claude Code 概述

### 编程助手与执行过程

Claude Code 是 Anthropic 开发的编程助手。Claude 是一系列能理解和生成文本及代码的模型，Claude Code 则把模型连接到开发者的工作环境。开发者给出任务后，Claude Code 可以在获得授权的范围内查看项目、修改文件、运行命令，并把执行结果交给模型继续分析。围绕同一项工作保存下来、可以在以后接着进行的对话，称为会话（Session）。

以一项登录测试为例。开发者输入「检查登录超时的原因，修复后运行相关测试」。助手先搜索报错文字，读到超时判断和重试逻辑，再运行一组测试。测试失败时，助手会根据错误位置继续读代码，修改配置，重新运行测试，最后给出说明。开发者在屏幕上也许只关注首尾两段文字。要复原这项工作，还需要看中间读过的文件、每次测试的返回值，以及修改和复测的先后关系。

这个过程涉及三个参与者。**模型**根据当前可见的信息生成文本或请求执行某种操作。**工具**是有名称和参数的操作，例如读取文件的 `Read` 和运行命令的 `Bash`。**Claude Code** 负责组织提交给模型的信息，处理权限，调用工具，再把结果带入后续交互。以「搜索、阅读、验证」为例，一次搜索的结果可以决定下一次阅读的对象，新的运行结果又可能使模型修正先前的判断。[Claude Code 工作原理](https://code.claude.com/docs/en/how-claude-code-works)把这种反复观察和行动的过程称为代理循环（Agentic Loop）。

在本地保存的会话记录（Transcript）中，一次输入可能对应多次模型响应，一次响应又可能提出几次工具调用。后来到达的结果会引用原来的调用。记录中还有客户端添加的环境说明、标题和文件历史。解析会话的基本工作包括辨认这些记录的来源，把属于同一事件的数据连接起来，再选择适合阅读或统计的顺序。

### 发展历程

Claude Code 最初以终端工具的形式发布。此后，编辑器和桌面应用提供了新的交互入口，云端运行让任务可以离开发起操作的设备。与此同时，检查点扩展了会话能够恢复的内容，软件开发工具包（SDK）则提供了程序化访问会话的接口。理解这些变化有助于判断一份历史记录可能在哪里，以及其中保存了哪些信息。

| 日期 | 里程碑 | 与会话数据的联系 |
| --- | --- | --- |
| 2025 年 2 月 24 日 | [Claude Code 研究预览](https://www.anthropic.com/news/claude-3-7-sonnet) | 在终端里委派编程任务，读写文件和执行命令成为对话过程的一部分 |
| 2025 年 5 月 22 日 | [Claude Code 正式发布](https://www.anthropic.com/news/claude-4) | 引入 VS Code、JetBrains 集成和 GitHub Actions 后台任务，界面和执行位置开始多样化 |
| 2025 年 9 月 29 日 | [检查点、原生 VS Code 扩展与 Claude Agent SDK](https://www.anthropic.com/news/claude-sonnet-4-5) | 可以回到较早的工作状态，应用程序也可以通过开发工具包接收消息 |
| 2025 年 10 月 20 日 | [网页版研究预览](https://claude.com/resources/articles/claude-code-on-the-web) | 浏览器和移动设备可以发起在云端运行的工作 |
| 2025 年 11 月 24 日 | [Claude Code 进入桌面应用](https://www.anthropic.com/news/claude-opus-4-5) | 桌面端可以并行管理多份本地和远程会话 |
| 2026 年 9 月 23 日 | [云端会话正式发布](https://claude.com/resources/articles/claude-code-on-the-web) | 官方更新明确了云端会话的产品名称和可用范围 |

这些日期记录产品能力的发布。判定某个字段从哪个版本开始写入磁盘，还需要对比相应版本的记录或查阅具体的变更说明。例如，检查点功能的发布日期不能直接用作某种文件历史记录格式的启用日期。

### 阅读材料与版本

本书使用三类材料。产品文档说明用户操作的含义。公开的 Claude Agent SDK 源码提供可核对的类型和读取算法。磁盘样本则展示客户端实际写下的行、内容块及关联字段。[官方会话存储说明](https://code.claude.com/docs/en/sessions#where-transcripts-are-stored)明确指出，磁盘记录采用内部格式，版本更新可能改变它。公开的历史读取接口只返回经过选择和整理的内容。

文中引用的 Python SDK 固定在 [0.2.195 版源码](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/pyproject.toml#L7)。本地例子取自 Windows 上记录有 `version: "2.1.287"` 的 Claude Code 会话，两套版本号分别属于开发工具包和客户端。有关磁盘写入的说明以可以观察到的结构为限，不把读取程序的实现推定为客户端内部的写入代码。

贯穿全书的主例有 269 行，包含三次委派。其中一次委派产生了一份 304 行的独立记录。代码和目录示例已替换路径、标识、时间及业务内容，保留要讲解的字段和相互关系。标有 `L107` 的位置表示原文件从 1 开始计数的第 107 个物理行。节选省去无关字段或中间行，原行号保持不变。最后一章另给出一组从第 1 行开始连续编号的练习材料。

## 第二章　客户端与运行环境

### 命令行客户端（CLI）

命令行客户端在终端接收输入。开发者从某个目录执行 `claude`，通常就在这个目录开始交互。程序工作时所处的目录称为当前工作目录（Current Working Directory），在记录中常写作 `cwd`。同一个终端窗口今天可以进入多个目录，先后运行多次 Claude Code。定位历史时要保留每次运行所用的工作目录和用户环境。

在 Windows 的 PowerShell 中，下面的启动方式给出一个具体的起点。后面的路径示例沿用这个目录。

```powershell
Set-Location -LiteralPath 'D:\work\atlas'
claude
```

交互模式下，开发者可以连续发送指令。程序也可以用 `claude -p` 发起一次非交互任务，接收最终结果或持续输出的事件。终端输出的 JSON、运行时逐条发出的消息、本地保存的历史文件各有自己的用途。一次运行结束时，终端可能只打印一段结果，磁盘上已经留下许多工具记录。反过来，在非交互模式下使用 `--no-session-persistence` 可以关闭这次运行的会话持久化。[命令行参考](https://code.claude.com/docs/en/cli-reference)列出了对应参数和适用模式。

### 桌面客户端

Claude Desktop 的 Code 页签提供 Claude Code 的会话界面。一个窗口可以同时列出几个任务，每个任务有自己的对话历史。开发者还可以在同一会话旁查看文件、差异和终端。文件预览、差异视图以及会话列表里的一行摘要，都可能来自同一项工作。

桌面端的环境选择决定了工具在哪里执行。选择 Local 时，应从本机上实际选中的项目或工作树查找。选择 SSH 时，应从所连接的远程主机查找。选择 Cloud 时，需要先查云端会话及其仓库。把两个任务并排放在桌面上，并不意味着它们能访问相同的文件系统。[桌面端入门指南](https://code.claude.com/docs/en/desktop-quickstart)介绍了三种环境，[Code 页签参考](https://code.claude.com/docs/en/desktop)说明了并行会话和工作树的管理。

### 集成开发环境（IDE）

集成开发环境可以把当前选中的代码、打开的文件和诊断信息提供给助手。开发者只输入「检查选中的函数」时，记录中的相关信息可能分布在输入文本和编辑器传入的补充材料中。把文本单独取出，会失去「选中」所指向的位置。

[VS Code 扩展](https://code.claude.com/docs/en/vs-code)提供会话面板，能够与同一环境中的命令行客户端共享对话历史。[JetBrains 集成](https://code.claude.com/docs/en/jetbrains)可以在集成终端中启动已安装的 `claude`，也可以把外部终端中的会话连接到 IDE。判别同一份历史时，检查用户目录、配置根目录和会话标识比比较窗口标题可靠。编辑器连接远程工作区时，还要确认运行 Claude Code 的进程究竟在哪台主机上。

### 云端会话

云端会话（Cloud Session）把任务交给云端环境执行。以连接 GitHub 的一种常见方式为例，远程环境取得选定仓库的代码，在那份工作副本中运行工具，把提交推送到远程分支。开发者合上本地电脑后，任务仍可继续。浏览器可以显示测试的输出，本机工作目录却可能从未出现对应的测试文件。

在终端以 `claude --cloud` 加任务描述启动工作时，创建的是一个云端会话。仓库可按配置从远程克隆，也可能按支持的方式打包上传。分析代码差异时要先确认云端实际取得的版本。本地尚未推送的提交和未提交的修改能否出现在云端，取决于取得代码的方式。[云端会话文档](https://code.claude.com/docs/en/claude-code-on-the-web)分别说明了克隆、上传与继续工作的流程。

### SSH 与远程控制

SSH 是连接远程主机的协议。假设桌面应用在 Windows 上运行，开发者通过 SSH 连接一台 Linux 开发机，选中 `/srv/atlas`。如果 Claude Code 在开发机上运行，`~` 表示远程运行账户的主目录，工具访问的是远程文件。查找记录时，首先要确认该账户采用的配置路径。

Remote Control 让浏览器或手机连接到已经运行的 Claude Code 环境。假设开发者在 `D:\work\atlas` 启动会话，再用手机追加一条指令。只要原进程仍在本机运行，读文件和执行命令的地点仍是这台 Windows 计算机。手机提供了新的输入方式。连接中断和本地进程结束是两个不同事件。[远程控制说明](https://code.claude.com/docs/en/remote-control)给出了这种连接对原进程和主机的要求。

### 会话转移

会话转移改变了后续工作的执行位置。从终端运行 `claude --teleport` 可以选择一份云端会话，在本地的相应仓库中继续。终端获得一份可继续的对话副本，后续本地工作留在本地。取得会话历史和检出云端开发的代码分支是两个步骤。即使对话已经加载，也要核对目标分支是否已推送、能否在本地检出。

另一个方向上，桌面端提供 Continue in cloud 入口。命令行的 `--cloud` 加任务描述会另开云端工作，不能据此认定它复制了当前终端的对话。[云端与终端之间的转移说明](https://code.claude.com/docs/en/claude-code-on-the-web#move-tasks-between-terminal-and-cloud)区分了这些操作。复原一项跨环境任务时，可以先列出每一段对话的运行主机、仓库、分支和记录来源，再依据转移操作与共有历史建立联系。

## 第三章　项目与会话

### 项目（Project）

在本地会话存储中，项目指用来归集一组会话的目录范围。开发者可以在 `D:\work\atlas` 中先处理登录测试，再新建会话整理文档。两份历史共享工作目录，各有一条独立的对话。反过来，同一份代码库可以在另一个目录检出第二份工作副本，开发者在两处看到的文件名相似，写入记录时却可能使用不同的项目目录。

Git 的工作树（Worktree）是供开发者实际读写文件的一份工作副本。一个仓库可以有多棵工作树。假设 `D:\work\atlas` 使用 `main` 分支，`D:\work\atlas-fix` 使用 `fix/login` 分支，两棵工作树可以各自运行测试。仅在第一棵工作树内切换 Git 分支时，现有对话仍能继续。此后助手读到的文件内容可能已不同于先前的读取结果。解释一条工具记录，应以操作当时的工作目录、分支和实际返回为依据。

### 会话（Session）

在 Claude Code 中，会话保存围绕一项工作的对话历史。主会话通常用一个通用唯一标识符（UUID）命名。下面是一份匿名会话的三个属性。

| 属性 | 示例 | 用途 |
| --- | --- | --- |
| 会话标识 `sessionId` | `123e4567-e89b-42d3-a456-426614174000` | 在记录和文件之间核对同一会话 |
| 工作目录 `cwd` | `D:\work\atlas` | 确定相对路径的解释起点 |
| 会话标题 | 登录超时排查 | 供人阅读和检索，可被重新命名 |

UUID 常写成以短横线分隔的五组十六进制字符，各组依次为 8、4、4、4、12 个字符。标题可以相同，标识却不同。复制历史文件又可能产生多个带有相同标识的副本。处理从几台机器收集的资料时，应先保留来源环境和文件路径，即使会话标识相同也要核对内容关系。

会话和进程的寿命可以不同。开发者关闭终端，第二天再恢复历史，新进程仍能沿用同一会话标识。反过来，交互过程中执行 `/branch`，正在运行的进程可以转到另一份历史继续工作。仅从进程的启动与退出时间，无法划出所有会话的边界。

### 延续、分支与委派

延续（Resume）使后续消息接在原有历史上。会话分支（Branch）从已有历史的一处开始复制，在新的会话标识下继续。两份记录的前半部分因而可能高度相似。它们共享的那部分对话只能证明历史有重叠，不能算作两份独立完成的工作。[会话分支说明](https://code.claude.com/docs/en/sessions#branch-a-session)还区分了在当前进程中分支和开启新进程继续副本时的运行状态。

委派（Delegation）发生在助手把一部分任务交给子代理（Subagent）时。子代理可以维护自己的工作上下文、请求工具并返回结果。例如，主会话安排修复，子代理专门核对四个测试入口。主会话记录派发请求和调查结论。子代理自己的文件记录查阅的文件和运行的命令。在本书的样本里，子代理沿用了主会话的 `sessionId`，另有一个 `agentId` 用于区分不同执行者。

| 操作 | 对话历史 | 用户工作目录中的文件 |
| --- | --- | --- |
| 继续原会话 | 沿用原会话标识，追加后续消息 | 以继续时实际存在的内容为准 |
| 新建会话分支 | 复制分支点之前的历史，取得新的会话标识 | 单纯复制对话不会创建一棵 Git 工作树 |
| 切换 Git 分支 | 同一会话可继续 | 当前工作树中的文件可能变化 |
| 派发子代理 | 父会话保留派发和回执，子代理有自己的执行记录 | 取决于子任务使用的工作目录与隔离方式 |

### 历史、上下文与记忆

历史是保存下来的记录。上下文（Context）是一次模型处理可使用的信息，容量有上限。历史很长时，较早的对话可能已经被概括成摘要。即使某次读取工具返回的长文仍完整保存在本机，也无法仅凭该文件认定后续每次模型处理都接收了这段长文。

跨会话记忆的范围更广。开发者可以把项目规则放入 `CLAUDE.md`，Claude Code 也可以通过自动记忆保留以后要使用的项目知识。新会话可以据此知道测试命令，同时没有上一份会话的逐条执行历史。[项目记忆文档](https://code.claude.com/docs/en/memory)介绍了两类信息的来源。分析时分别记录规则、历史消息和当次可见内容，可以解释一个新会话从何处获得已有知识。

## 第四章　本地数据目录

### 配置根目录

本地用户数据默认位于运行账户主目录下的 `.claude`。Windows 中可写成 `%USERPROFILE%\.claude`，在 PowerShell 中可以从 `$HOME` 取得用户主目录。Linux 和 macOS 用户常写成 `~/.claude`。如果进程设置了 `CLAUDE_CONFIG_DIR`，查找会话时从该配置目录下的 `projects` 开始。项目源代码中的 `D:\work\atlas\.claude` 则适合存放项目设置、规则和代理定义，通常与用户的会话存储目录分开。

阅读下面两棵目录树时，先找到 `projects` 的直属子目录，再识别以会话标识命名的文件和目录。第一棵保留了主例对应的所有三个子代理、同名元数据文件和一份独立工具输出。项目目录中的其他会话暂时省略，旁注行数只指对应的 JSONL 文件。JSONL 是每个物理行各存一份 JSON 值的文本格式。

```text
C:\Users\reader\.claude\
└── projects\
    └── D--work-atlas\
        ├── 123e4567-e89b-42d3-a456-426614174000.jsonl                 269 行
        └── 123e4567-e89b-42d3-a456-426614174000\
            ├── subagents\
            │   ├── agent-a1111111111111111.jsonl                      199 行
            │   ├── agent-a1111111111111111.meta.json
            │   ├── agent-a2222222222222222.jsonl                      304 行
            │   ├── agent-a2222222222222222.meta.json
            │   ├── agent-a3333333333333333.jsonl                       24 行
            │   └── agent-a3333333333333333.meta.json
            └── tool-results\
                └── ab12c3def.txt
```

把 `.jsonl` 从主文件名末尾去掉，得到同级目录的名字。主文件和同名目录共同描述这份会话。主文件是主要对话，目录放关联文件。每次委派在主文件中都有自己的位置，第三个子代理虽然只有 24 行，也和第一个子代理一样占用一份独立文件。按文件名排序只能得到目录顺序，实际派发顺序要回到主文件确认。

### 项目目录名

对于普通短路径，Python SDK 的[项目路径处理代码](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L60-L159)会将规范化路径中不属于 ASCII 字母或数字的每个字符替换成 `-`。下面摘录了正则表达式和替换函数。

```python
_SANITIZE_RE = re.compile(r"[^a-zA-Z0-9]")
```

```python
def _full_sanitize(name: str) -> str:
    """The sanitized form of a path, before any truncation."""
    return _SANITIZE_RE.sub("-", name)
```

`D:\work\atlas` 中的冒号和第一个反斜线各产生一个短横线，所以结果以 `D--` 开头。`D:\work\atlas-fix` 与 `D:\work\atlas_fix` 都可以得到 `D--work-atlas-fix`。在 Linux 上，`/srv/atlas` 会得到 `-srv-atlas`。转换时丢掉了标点的原始种类，不能通过把短横线换回路径分隔符得到可靠的工作目录。

转换结果超过 200 个字符时，所引 SDK 取前 200 个字符，再接短横线和由原路径算出的散列后缀。支持自定义项目目录名的客户端还可以在启动环境中同时指定 `CLAUDE_CONFIG_DIR` 和 `CLAUDE_CODE_PROJECT_DIR_NAME`。例如配置根为 `D:\archive\profile-a`，项目名为 `atlas_local` 时，记录可写到 `D:\archive\profile-a\projects\atlas_local`。[自定义目录说明](https://code.claude.com/docs/en/sessions#name-the-project-directory-yourself)给出了名称限制及启用条件。实际查找时宜枚举已有目录，并用行内 `cwd`、启动配置和已知的会话标识交叉核对。

### 关联文件与备份

第二个例子仍在同一个匿名项目下。这份主文件有 484 行，三次委派分别产生 183、165、176 行记录。目录树保留了这些子文件和一份独立工具输出，只列出本章要用的两个备份文件。备份位于配置根目录下另一条路径中。

```text
C:\Users\reader\.claude\
├── projects\
│   └── D--work-atlas\
│       ├── 123e4567-e89b-42d3-a456-426614174001.jsonl                484 行
│       └── 123e4567-e89b-42d3-a456-426614174001\
│           ├── subagents\
│           │   ├── agent-a4444444444444444.jsonl                     183 行
│           │   ├── agent-a4444444444444444.meta.json
│           │   ├── agent-a5555555555555555.jsonl                     165 行
│           │   ├── agent-a5555555555555555.meta.json
│           │   ├── agent-a6666666666666666.jsonl                     176 行
│           │   └── agent-a6666666666666666.meta.json
│           └── tool-results\
│               └── abc4defg5.txt
└── file-history\
    └── 123e4567-e89b-42d3-a456-426614174001\
        ├── 012a3b4567c89def@v1
        └── 012345a6bcde7f8a@v1
```

`agent-a4444444444444444.jsonl` 保存子代理的逐条活动，同名的 `.meta.json` 保存一份描述该代理的 JSON 对象。把这两个文件当成两份会话，就会把一次委派多算一次。部分版本还允许在 `subagents` 内分层组织记录。Python SDK 的[子代理文件枚举](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L1458-L1502)会递归进入子目录，包括 `workflows/<运行标识>/` 一类的布局。这里两棵实测目录树的代理文件都直接位于 `subagents` 中。

`tool-results` 可以容纳较大的工具输出。需要把一份文本关联到具体调用时，要核对记录里出现的引用，单靠相近的修改时间不能决定归属。`file-history` 保存编辑前的文件副本，寻找备份应依照历史记录里的备份文件名。主例也有文件历史记录，却没有对应的备份目录。可见是否存在某个子目录和是否写过某类记录需要分别检查。

### 相邻目录与保留期限

在配置根目录中还有一些容易混淆的文件。下表依据[官方本地数据目录说明](https://code.claude.com/docs/en/claude-directory)整理。不同功能和版本会产生不同的文件组合。

| 相对位置 | 保存的内容 | 解析用途 |
| --- | --- | --- |
| `history.jsonl` | 输入历史，可用于终端的向上翻查和检索 | 辅助定位用户输入，缺少完整的助手响应和工具往返 |
| `sessions/` | 运行中会话的短期状态文件 | 判断运行状态，正常退出后相应文件可被移除 |
| `projects/<项目>/memory/` | 跨会话保留的项目记忆 | 查阅已积累的项目知识 |
| `projects/<项目>/<会话>/mcp-tasks/` | 与外部工具服务的任务续接和结果有关的数据 | 辅助了解尚在进行的外部任务 |
| `plans/` | 计划模式生成的计划文件 | 核对拟执行的步骤，执行结果仍需从工具记录取得 |
| `debug/` | 开启调试时产生的日志 | 辅助排查客户端行为，缺少它不影响普通会话的存在 |

普通本地记录默认采用 30 天的清理期限，`cleanupPeriodDays` 可以改变期限。桌面端启动或最近接续的会话、正在运行的状态文件、自动记忆有各自的保留规则。客户端还可能把旧版本的会话文件以含 `.orphaned-` 或 `.superseded-` 的名称另存。扫描时应当把标准主文件和这些历史副本分开登记。单凭当天目录里还剩多少个文件，算不出该账户过去一共启动过多少次任务。

会话文件可包含源代码、命令输出、输入的文本和环境信息，默认以明文保存。学习结构时可以只保留字段名、记录类别、数量和匿名标识的对应关系。需要展示工具结果时，用专门编写的短文替换正文，在父子文件里同步替换引用，既可保留解析所需的关联，也能避免抄出真实的业务数据。

## 第五章　会话记录

### 物理行与 JSON 对象

JSON 用花括号包围一个对象，对象里的每个字段由名称和值组成。值可以是字符串、数字、布尔值、空值 `null`，也可以是另一个对象或由方括号包围的数组。`message.content` 表示先取外层对象里的 `message`，再取其中的 `content`。如果内容是数组，`message.content[0]` 就表示首个元素。

JSONL 把许多独立的 JSON 值依次写入同一个文本文件，行与行之间用换行符分隔。会话文件中的一行通常是一份对象。下面按主例的前三行给出字段节选，第一行记录入队操作，第二行记录出队操作，第三行才是用户消息。时间已作示例化处理。

```jsonl
{"type":"queue-operation","operation":"enqueue","timestamp":"2026-01-15T01:00:00.000Z","sessionId":"123e4567-e89b-42d3-a456-426614174000"}
{"type":"queue-operation","operation":"dequeue","timestamp":"2026-01-15T01:00:00.003Z","sessionId":"123e4567-e89b-42d3-a456-426614174000"}
{"type":"user","uuid":"20000000-0000-4000-8000-000000000003","parentUuid":null,"isSidechain":false,"sessionId":"123e4567-e89b-42d3-a456-426614174000","cwd":"D:\\work\\atlas","version":"2.1.287","timestamp":"2026-01-15T01:00:00.010Z","origin":{"kind":"human"},"message":{"role":"user","content":[{"type":"text","text":"检查登录超时的原因，修复后运行相关测试。"}]}}
```

第三行虽然可能在屏幕上折成好几行，磁盘上仍只占一个物理行。JSON 字符串里的 `\\` 解码后是一个反斜线，因而 `cwd` 的值为 `D:\work\atlas`。工具输出中的换行如果写成转义序列 `\n`，也要等到解析这一整行以后才变成正文里的换行。按编辑器显示行数或按正文分行来定位记录都会使后面的行号偏移。

读取文件时先以字节方式找到换行边界，保留物理行号和该行首字节相对于文件开头的偏移，再按 UTF-8 解码、解析 JSON。行号从 1 开始，字节偏移从 0 开始。假设首行仅有 `{"text":"甲"}`，它占 14 个 UTF-8 字节。行尾是 LF 时，下一行从偏移 15 开始。换成 CRLF 时，下一行从偏移 16 开始。中文字符「甲」占 3 个 UTF-8 字节，按字符数相加会得到错误的文件位置。

对于正在写入的文件，末行没有换行符时先尝试正常解析。完整的 JSON 对象可以正常计入。若恰好截断在一个汉字或一个字符串中间，先保留位置，等文件稳定后重新读取。中间已有换行符却无法解析的行应另行登记。若直接移除这些行并重新编号，先前记下的 `L107` 就可能指向别的事件。需要稳定复核时，先比较读取前后的文件大小和修改时间，发生变化时重新取样。

### 记录类型

每行顶层的 `type` 给出这条记录的种类。主例中有 269 行，只有一部分属于对话消息。把每一种记录都计算一次，可得到下面的分布。

| 顶层 `type` | 行数 | 读取重点 |
| --- | ---: | --- |
| `user` | 89 | 输入、工具结果、元消息和中断标记等 |
| `assistant` | 87 | 模型生成的文字、工具调用和其他内容块 |
| `attachment` | 45 | 检查内部的 `attachment.type`，区分环境、提醒和补充输入 |
| `last-prompt` | 20 | 最近提示的摘要性信息 |
| `atis-latch` | 20 | 在样本中出现的内部记录，缺乏充分依据时保留原类型 |
| `queue-operation` | 4 | 排队、取出或移除操作 |
| `custom-title` | 1 | 会话标题 |
| `file-history-snapshot` | 1 | 文件历史的快照 |
| `file-history-delta` | 1 | 与快照有关的文件增量 |
| `cost-state` | 1 | 客户端保存的费用、用量等状态 |

304 行的子文件另有 `system`，其中 `subtype` 为 `compact_boundary` 的一行标记上下文压缩。本例的主文件里没有这种行。即使来自同一次委派，父子文件的事件种类也可能不同。遇到新类型时，保留它的位置和原始类型，先让已经认识的其他记录继续参与解析。

### 标识与引用

一条记录可能同时带有多种标识。标识的用途取决于它附着的对象。先把每个文件视为一条独立的执行记录流，再在流内建立以下对应关系。

| 字段 | 标识的对象 | 常用的查找方式 |
| --- | --- | --- |
| `sessionId` | 主会话 | 核对主文件名或子文件上层的会话目录 |
| `agentId` | 子代理 | 核对 `agent-<代理标识>.jsonl` 中的文件名部分 |
| `uuid` | 一条可被引用的记录 | 用来解析其他记录的前驱和来源 |
| `parentUuid` | 当前记录的直接前驱 | 在同一文件中查找对应的 `uuid` |
| `message.id` | 一次模型响应的消息标识 | 聚合同一流中共享该值的助手记录 |
| `promptId` | 与输入有关的标识 | 辅助核对一次输入关联的后续记录 |
| `tool_use` 块的 `id` | 一次工具调用 | 在结果块里查找相同的 `tool_use_id` |

并非每行都具备这些字段。主例的 `L10` 是文件历史快照，`L166` 是增量，两者都没有 `sessionId`。它们与主文件的关系由来源位置以及指向其他行的标识共同说明。相邻两份会话的历史也可能含有相同的 `uuid`。先按文件建立索引、再核对跨文件的明确引用，可以减少误连。

### 物理顺序、时间与前驱

物理顺序描述记录在文件中的排列。`timestamp` 描述记录携带的时间。字符串末尾的 `Z` 表示协调世界时（UTC），例如 `2026-01-15T01:00:00.010Z` 换算到北京时间是同日 09 时 00 分 00 秒 010 毫秒。文件修改时间则是文件系统属性，复制文件也可能改变它。

前驱关系描述某条记录从哪里接续。将每条有 `uuid` 的记录画成一个节点，从前驱画一条箭头指向当前记录，就得到了关系图。以 484 行的第二个主文件为例，`L40` 和 `L41` 分别声明两次工具调用，`L42` 和 `L45` 分别交回结果。

```text
L37 ──→ L40 ──→ L41 ──→ L42
         └────────────→ L45
```

从 `L45` 沿 `parentUuid` 向前走，会直接回到 `L40`。按行序阅读则会经过 `L41` 和 `L42`。这一处分岔来自两次工具调用，单看一条记录有几条后继，并不能认定用户创建了会话分支。解析时可以同时保存按行排列的记录表和按前驱连接的关系图，用前者查写入位置，用后者追踪接续关系。

## 第六章　消息与内容块

### 消息的内外两层

在一条助手记录中，顶层对象描述它在会话中的身份，内层 `message` 描述模型消息。下面把主例 `L107` 展开为便于阅读的 JSON。实际保存时，它只占一行。示例为这次模型响应分配了标识 `msg_atlas_07`，为其中的派发调用分配了标识 `toolu_atlas_dispatch_02`。

```json
{
  "type": "assistant",
  "sessionId": "123e4567-e89b-42d3-a456-426614174000",
  "uuid": "20000000-0000-4000-8000-000000000107",
  "parentUuid": "20000000-0000-4000-8000-000000000106",
  "apiBlockIndex": 2,
  "message": {
    "id": "msg_atlas_07",
    "type": "message",
    "role": "assistant",
    "content": [
      {
        "type": "tool_use",
        "id": "toolu_atlas_dispatch_02",
        "name": "Agent",
        "input": {
          "subagent_type": "Explore",
          "description": "核对登录测试入口",
          "prompt": "检查四组登录测试分别使用的超时设置。",
          "run_in_background": false
        }
      }
    ]
  }
}
```

从外向内看，`type: "assistant"` 表明这是助手记录，`message.type: "message"` 描述内部对象的种类，`message.content[0].type: "tool_use"` 才表明这个内容块请求调用工具。顶层 `uuid` 可以被返回行引用，`message.id` 可以被其他助手行共享，块内的 `id` 则用于寻找这一次调用的结果。三个位置上的值要分别读取。

### 内容块（Content Block）

内容块是消息内部可以单独识别的一项内容。`message.content` 可以直接是字符串，例如主例子代理第一行收到的任务，也可以是数组，例如上一节的工具调用。统一读取时，可以把字符串当作一段纯文本处理，同时记下它原来没有数组下标。数组则逐项读取，保留原有顺序。

| 块类型 | 常见字段 | 含义 |
| --- | --- | --- |
| `text` | `text` | 一段可读文字 |
| `tool_use` | `id`、`name`、`input` | 助手提出的工具请求 |
| `tool_result` | `tool_use_id`、`content`、`is_error` | 交回某次工具调用的结果 |
| `image`、`document` | `source` 等 | 图片或文档输入，内容可能很大 |
| `thinking`、`redacted_thinking` | 随记录形式而变化 | 与模型思考有关的块，结构分析只需保留类别和位置 |

例如，一个数组下标 0 处的块无需展示，后面四个工具块仍然位于 1、2、3、4。若先过滤不展示的内容，再对剩余元素从 0 开始编号，定位到原文时就会偏移一项。还需区分嵌套层次。工具返回的 `content` 里可能再有一组文本或图像块，这些内容描述这一个返回，不应以外层调用的身份再次计数。

### 同一消息的多行记录

主例的 `L105` 至 `L110` 有六个独立的 `uuid`，它们共享一个 `message.id`。每行各含一个工具块。表中的声明次序从 1 开始，两个下标列均从 0 开始。

| 物理行 | 声明次序 | `apiBlockIndex` | 本行 `content` 下标 | 返回行 |
| --- | ---: | ---: | ---: | --- |
| L105 | 1 | 0 | 0 | L111 |
| L106 | 2 | 1 | 0 | L112 |
| L107 | 3 | 2 | 0 | L113 |
| L108 | 4 | 3 | 0 | L114 |
| L109 | 5 | 4 | 0 | L117 |
| L110 | 6 | 5 | 0 | L118 |

在这一组中，`apiBlockIndex` 描述跨行出现的响应分块顺序，数组下标描述本行内部的位置。`L107` 的派发位于 `message.content[0]`。如果拿 `apiBlockIndex = 2` 去读 `message.content[2]`，会越过这行数组的末尾。子文件中还会遇到相反的形式，一行的 `apiBlockIndex` 为 0，内部却含五个内容块。

### 公开接口中的消息

Claude Agent SDK 在程序运行时提供消息类型。Python 中的 [`AssistantMessage` 定义](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/types.py#L1631-L1653)把内容块列表和模型名称作为独立成员。下列节选保留类声明及开头的九个字段。

```python
@dataclass
class AssistantMessage:
    """Assistant message with content blocks."""

    content: list[ContentBlock]
    model: str
    parent_tool_use_id: str | None = None
    error: AssistantMessageError | None = None
    usage: dict[str, Any] | None = None
    message_id: str | None = None
    stop_reason: str | None = None
    session_id: str | None = None
    uuid: str | None = None
```

Python 类型标注 `str | None` 表示这个值可以是字符串，也可以为空。读取上述字段时，`message_id` 和 `uuid` 依然承担不同职责。运行时接口把模型消息的若干成员直接放在 `AssistantMessage` 上。磁盘样本的消息标识位于 `message.id`，会话标识则写作顶层 `sessionId`。程序若用同一条取值路径处理两种数据，很容易把实际存在的标识读成空值。

## 第七章　轮次与输入

### 轮次（Turn）

一次交互轮次通常从用户给出新的指令开始，经过助手的一系列处理，到交回答复、等待下一次输入或中途停止为止。一个轮次可以包含多次模型响应和工具调用。工具完成后交回的结果也会作为输入继续参与处理，所以消息里的 `user` 角色有比「用户刚刚输入了一段话」更宽的含义。

对历史文件进行分轮时，先说明采用的口径。本章把主会话中明确以用户直接输入开始的一段工作归为一轮。轮中交付的补充输入留在当前轮内，任务通知单独标注。这个方法适合阅读历史。研究程序实际发出了多少次请求，需要另外核对请求记录。统计用户在界面按下了几次提交键，则需要界面的交互记录。

### 用户角色的来源

主例共有 89 行 `user`。先查内容块，86 行各含一个 `tool_result`，全部有对应调用。余下三行中，`L3` 有 `origin.kind = "human"` 和文本输入，`L23` 标有 `isMeta`，`L267` 为中断占位文字。这样得到一个明确的直接输入起点、一个元消息和一个中断标记。把 89 行都算作用户提问，会丢失这段工作的实际结构。

| 识别依据 | 常见来源 | 分轮处理 |
| --- | --- | --- |
| 内容块为 `tool_result` | 工具回执 | 依据调用标识回连。若同一行还有文字，再单独判断文字的来源 |
| `isCompactSummary` 为真 | 上下文压缩生成的摘要 | 归入有关的压缩事件 |
| `isMeta` 为真 | 客户端或协作过程提供的元消息 | 记录类别和来源，避免计作直接输入 |
| `origin.kind = "task-notification"` | 后台任务通知 | 保留到达位置和任务关系 |
| `origin.kind = "human"` 且来自主会话的普通输入 | 被客户端标为人工来源的内容 | 以整次输入作为一个开始点，保留内部的文本、图片和文档 |
| 子代理首行携带 `agentId`、没有前驱，内容为任务描述 | 上级交付给子代理的工作 | 作为子任务开头，单独组织 |

以上判据用于解释本批样本。缺少来源标记的文本先保留为来源待定。仅有图片的输入也可能启动一轮工作。相反，一次提问包含两段文字和一张图片时，它们仍然属于同一条输入。

### 排队输入

用户在工具尚未结束时可以补发消息。Claude Code 可以先把消息放入队列，等到工具返回后在这一轮交付。如果当轮结束时仍有排队消息，它们还可能在随后发出。[交互模式文档](https://code.claude.com/docs/en/interactive-mode#when-claude-code-sends-what-you-queued)给出了不同内容的发送时机。解析时，入队、移出和交付需要分别辨认。

另一份 279 行会话的 `L243`、`L244` 展示了一次轮中交付。在下面的节选中，第一行是交付到对话中的附件，第二行描述队列操作。

```jsonl
{"type":"attachment","uuid":"23000000-0000-4000-8000-000000000243","sessionId":"123e4567-e89b-42d3-a456-426614174003","attachment":{"type":"queued_command","source_uuid":"23100000-0000-4000-8000-000000000001","delivery_id":"delivery_atlas_01","origin":{"kind":"human"},"humanTurn":true,"prompt":[{"type":"text","text":"也检查慢速网络下的配置。"}]}}
{"type":"queue-operation","operation":"remove","reason":"absorbed_mid_turn","commandUuid":"23100000-0000-4000-8000-000000000001","deliveryId":"delivery_atlas_01","sessionId":"123e4567-e89b-42d3-a456-426614174003"}
```

第一行的 `attachment.source_uuid` 匹配第二行的 `commandUuid`，`delivery_id` 匹配 `deliveryId`。两个标识共同限定命令和具体交付批次。`absorbed_mid_turn` 说明此处的移除与轮中吸收相符。只有一条补充输入，应将两个位置都保留在它的说明中。若只找到移除操作，交付的内容和去向还需其他证据。

### 位置字段

把这份 279 行会话里的相关位置排在一起，就能看出 `turnPosition.promptIndex` 与 `turnPosition.turnIndex` 的变化。表中的数字直接取自记录，空白位置用破折号表示。

| 行 | 来源 | `promptIndex` | `turnIndex` | 按输入整理的结果 |
| --- | --- | ---: | ---: | --- |
| L3 | 直接输入 | 1 | 1 | 第一轮开始 |
| L169 | 同伴元消息 | 1 | 2 | 第一轮内的补充信息 |
| L173 | 任务通知 | 1 | 3 | 第一轮内的通知 |
| L177 | 直接输入 | 2 | 4 | 第二轮开始 |
| L230 | 任务通知 | 2 | 5 | 第二轮内的通知 |
| L243 | 排队输入附件 | — | — | 第二轮内的追加 |

在这里，`turnIndex` 已增长到 5，只有两条普通直接输入作为开始点。最后一次人工补充连这两个位置字段都没有。保留位置字段有助于追踪客户端处理的先后，划分阅读轮次还需结合消息来源和内容。若文件开头已经是工具结果或摘要，可以先标为前文缺失的一段，随后再从有明确依据的输入开始编号。

## 第八章　工具调用

### 请求与结果

在一次客户端工具调用中，模型先给出工具名、调用标识及参数。Claude Code 根据权限和运行环境执行或拒绝这项操作，再把结果交回。下面是 Python SDK 中 [`ToolUseBlock` 和 `ToolResultBlock` 的定义](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/types.py#L1452-L1467)。

```python
@dataclass
class ToolUseBlock:
    """Tool use content block."""

    id: str
    name: str
    input: dict[str, Any]


@dataclass
class ToolResultBlock:
    """Tool result content block."""

    tool_use_id: str
    content: str | list[dict[str, Any]] | None = None
    is_error: bool | None = None
```

`id` 标识这一次调用，`name` 标识调用的工具种类。多次 `Read` 可以有相同的名称、参数甚至返回文本，仍然各有自己的调用标识。`tool_use_id` 是结果对原调用的引用。结果正文可以为字符串或一组内容块，也可能缺省。仅凭正文为空，无法确定操作是否失败。

[Claude API 的工具调用说明](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls)把客户端工具的结果放在 `user` 消息里。磁盘上还可以见到外层的 `sourceToolAssistantUUID` 和 `toolUseResult`。前者引用助手记录，后者可能补充工具相关的结构化信息。把它们与结果块放在一起，可以分别定位调用行、调用块和执行状态。

### 一行中的多次调用

回到 304 行子代理文件。`L38` 有五个块，其中下标 0 的内容只保留类别，后面四个块都是 `Bash` 调用。下列节选用四条检查测试脚本的命令说明数组结构。为便于辨认，调用标识末尾分别使用 `a`、`b`、`c`、`d`。

```json
{
  "type": "assistant",
  "sessionId": "123e4567-e89b-42d3-a456-426614174000",
  "agentId": "a2222222222222222",
  "uuid": "30000000-0000-4000-8000-000000000038",
  "apiBlockIndex": 0,
  "message": {
    "role": "assistant",
    "id": "msg_atlas_child_03",
    "content": [
      {"type": "thinking"},
      {"type": "tool_use", "id": "toolu_check_a", "name": "Bash", "input": {"command": "cat tests/login-a.sh"}},
      {"type": "tool_use", "id": "toolu_check_b", "name": "Bash", "input": {"command": "cat tests/login-b.sh"}},
      {"type": "tool_use", "id": "toolu_check_c", "name": "Bash", "input": {"command": "cat tests/login-c.sh"}},
      {"type": "tool_use", "id": "toolu_check_d", "name": "Bash", "input": {"command": "cat tests/login-d.sh"}}
    ]
  }
}
```

下面是 `L40` 的结果节选。外层两个 UUID 引用都能把读者带回 `L38`。在 `L38` 中再寻找 `id = "toolu_check_c"`，就能确定它回答的是数组下标 3 的请求。

```json
{
  "type": "user",
  "sessionId": "123e4567-e89b-42d3-a456-426614174000",
  "agentId": "a2222222222222222",
  "uuid": "30000000-0000-4000-8000-000000000040",
  "parentUuid": "30000000-0000-4000-8000-000000000038",
  "sourceToolAssistantUUID": "30000000-0000-4000-8000-000000000038",
  "message": {
    "role": "user",
    "content": [
      {"type": "tool_result", "tool_use_id": "toolu_check_c", "content": "TIMEOUT_MS=3000"}
    ]
  }
}
```

按同一方法读取其余三条结果，可以还原所有对应位置。

| 声明行 | 原数组下标 | 调用标识 | 结果行 | 结果到达次序 |
| --- | ---: | --- | --- | ---: |
| L38 | 1 | `toolu_check_a` | L39 | 1 |
| L38 | 2 | `toolu_check_b` | L42 | 4 |
| L38 | 3 | `toolu_check_c` | L40 | 2 |
| L38 | 4 | `toolu_check_d` | L41 | 3 |

在这四个结果里，按行序一一配对只能正确归属第一项。四行的 `parentUuid` 和 `sourceToolAssistantUUID` 全部相同，引用的粒度只有一行。每个结果块里的调用标识才足以从这一行里选出正确的块。到达次序与声明次序不同，是采用标识配对的直接理由。判断四条命令实际在哪些时间重叠，还需要各自的开始与结束时间。

### 配对与异常

解析一份文件时，可以先收集全部调用块与结果块，为每个标识各保存一组候选位置。完成扫描后，再检查候选数量、物理顺序和来源引用。这样既能处理乱序返回，又能发现文件后半部才出现的重复标识。

| 观察 | 可以保留的结论 |
| --- | --- |
| 一个调用、一个较晚的结果，来源引用一致 | 将两处位置关联，保留各自的行号和块下标 |
| 只找到调用 | 截至当前记录末尾未见结果，仍可能在运行或缺失了后续记录 |
| 只找到结果 | 保留独立结果，检查是否从中途截取了文件 |
| 一个标识对应多次声明，或来源指向另一条助手记录 | 保留候选及冲突原因，暂缓自动配对 |
| 同一调用有多条结果 | 检查是否存在明确的异步阶段标识，再判断能否组成多阶段响应 |

支持异步工具的 API 可以先返回阶段性结果，之后再发最终结果。磁盘上的具体产品和版本需要分别核实。还有一种容易混淆的情形，即一条 `user` 记录包含两个结果块。两个块的标识可以各自配对，但若外层只有一个耗时值，就不能把同一个耗时直接计给两次调用。

### 工具状态

`is_error = true` 明确表明返回块报告了错误。缺少该字段时，可以结合结构化结果里的状态、进程退出码以及输出正文进一步判断。`toolUseResult` 有时是对象，有时仅是一段说明文字，子代理返回行中也常缺少它。遇到字符串或空值时应继续保留块内的结果。

以运行测试为例，存在调用块说明提出了运行请求，存在结果块说明收到了工具回执，进程退出码描述命令的结束状态，测试报告才说明哪些用例通过。若在测试完成后又修改了源代码，还需有后续复测记录，才能把通过结论用于新版本。分开保存这些事实，便于日后检查一项修复的验证范围。

## 第九章　子代理

### 独立的执行记录

子代理接受上级委派的一项工作，在自己的上下文中使用工具。常见的 `Explore` 代理负责调查代码和寻找线索。主会话可以只收到调查结论，逐次搜索和读取留在子代理文件中。某些子代理可以从上级对话的副本开始，普通委派还可以只接收任务所需的说明。[子代理文档](https://code.claude.com/docs/en/sub-agents)介绍了不同代理的上下文、工具权限和运行方式。

判断一份子文件属于哪个主会话，可以先看它位于哪个会话目录。判断它由哪一次调用启动，还要读派发记录和对应的元数据。主例中有三条名称都为 `Agent` 的调用，三份子文件里都使用主会话的 `sessionId`。这些共同特征只能把范围缩小到同一组文件。

### 派发、元数据与回执

主例 `L107` 的 `Agent` 块使用调用标识 `toolu_atlas_dispatch_02`。在三个 `.meta.json` 中，恰好一份的 `toolUseId` 与之相同。这份文件名为 `agent-a2222222222222222.meta.json`，内容节选如下。

```json
{
  "agentType": "Explore",
  "description": "核对登录测试入口",
  "toolUseId": "toolu_atlas_dispatch_02",
  "spawnDepth": 1
}
```

紧邻它的 `agent-a2222222222222222.jsonl` 的第一条记录采用如下结构。任务文本由上级交付，子代理标识与文件名一致。

```json
{
  "type": "user",
  "sessionId": "123e4567-e89b-42d3-a456-426614174000",
  "agentId": "a2222222222222222",
  "isSidechain": true,
  "uuid": "30000000-0000-4000-8000-000000000001",
  "parentUuid": null,
  "message": {
    "role": "user",
    "content": "检查四组登录测试分别使用的超时设置。"
  }
}
```

最后看主文件 `L113`。结果块的 `tool_use_id` 回到步骤起点，`sourceToolAssistantUUID` 回到 `L107`，外层 `toolUseResult.agentId` 与子文件名相符。下面保留了这次回执报告的耗时和调用数。

```json
{
  "type": "user",
  "sessionId": "123e4567-e89b-42d3-a456-426614174000",
  "uuid": "20000000-0000-4000-8000-000000000113",
  "sourceToolAssistantUUID": "20000000-0000-4000-8000-000000000107",
  "message": {
    "role": "user",
    "content": [
      {"type": "tool_result", "tool_use_id": "toolu_atlas_dispatch_02", "content": "已核对四组测试。"}
    ]
  },
  "toolUseResult": {
    "status": "completed",
    "agentId": "a2222222222222222",
    "agentType": "Explore",
    "totalDurationMs": 303389,
    "totalToolUseCount": 113
  }
}
```

这次回执列出的 113 次工具调用可以在子文件中复算。逐行读取 304 条记录，展开助手的内容数组，计数 `tool_use`，恰好得到 113 块。这里同一个数字 113 出现了两次。一处是主文件的返回行号，另一处是子代理的调用次数，两者相等只是巧合。三次派发的实际对应关系如下。

| 主文件派发行 | 主文件返回行 | 子代理标识 | 子文件行数 | 返回状态 |
| --- | --- | --- | ---: | --- |
| L42 | L50 | `a1111111111111111` | 199 | `completed` |
| L107 | L113 | `a2222222222222222` | 304 | `completed` |
| L133 | L138 | `a3333333333333333` | 24 | `completed` |

[Python SDK 的元数据读取代码](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L1674-L1738)还认识 `parentAgentId`。多层委派中，它可以指明发起调用的上级代理。此时应在相应上级的执行流里搜索 `toolUseId`。这个字段缺失时，要进一步核实是主会话直接派发，还是元数据本身缺失，不能把两种情况混作一种。

### 同步与后台执行

对于等待结果的委派，可以把主文件中派发到回执的时间跨度与子文件首末事件的跨度并排观察。以 484 行会话的 `L40` 为零点，两个子代理的时间如下。每个数字都是记录时间与零点之差，单位为秒。

| 子代理 | 主文件派发 | 子文件首事件 | 子文件末事件 | 主文件完成回执 |
| --- | ---: | ---: | ---: | ---: |
| `a4444444444444444` | 0.000 | 0.376 | 218.416 | 218.876 |
| `a5555555555555555` | 0.003 | 0.400 | 202.131 | 202.627 |

两个记录区间从 0.400 秒到 202.131 秒重叠，共 201.731 秒。后派发的代理先回报完成。这些时间可以说明两段任务活动在时间上交叠，无法分解各自的处理器占用、网络等待和模型运算时间。

后台执行则需要区分启动回执与任务结果。在一份 5,409 行的主会话中，`L28` 派发任务，1.009 秒后 `L31` 报告 `async_launched`。相关的 722 行子文件在启动回执后又记录了 228 次工具调用，末事件比回执晚 1,579.027 秒。若用 `L31` 作为全部工作的结束时间，之后二十多分钟的活动都会被漏掉。若仅有末事件而没有明确的完成状态，也只能说明最后一次观察的位置。

### 停止与恢复

在另一份 74 行主会话中，`L66` 派发任务，`L72` 的返回块标记错误，回执缺少代理标识。同一会话下有一份 340 行的子文件，其元数据以 `toolUseId` 唯一指向 `L66` 的调用，还记录了 `stoppedByUser: true`。这时可以说明工具报告错误、子任务被用户停止，并保留到子文件的对应关系。若有两份元数据同时声称属于这次调用，应把两个候选都保留下来。

[子代理恢复说明](https://code.claude.com/docs/en/sub-agents)还指出，已经结束的代理可以在原标识下再次运行。一个 `agentId` 因而可能包含几段活动。需要按运行次数统计时，分别查找启动、恢复以及停止或完成事件，在证据不足时只报告代理标识的数量。

## 第十章　会话读取与恢复

### 列出会话

读取历史可以从会话列表开始。列表面向快速浏览，通常只需标题、工作目录和最近修改时间。解析完整历史则要逐行查找消息、调用与结果。两种操作对文件的读取范围不同。

Python SDK 0.2.195 的 [`list_sessions`](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L650-L769) 接受项目目录。默认也考虑同一仓库的其他工作树，可以用 `include_worktrees=False` 只看指定项目。不传目录时可以跨项目列出会话。结果中的 `last_modified` 取自文件修改时间，以毫秒表示，列表按此值从新到旧排列。

该版本的[轻量读取过程](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L424-L450)分别读取开头和末尾最多 65,536 字节。文件足够小时，两者可以使用同一段内容。[标题提取过程](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L492-L582)优先考虑用户标题，其次是自动生成的标题。两者都缺少时再尝试尾部最近提示、摘要和头部的首个有效输入。若会话很长，中间的一次改名可能恰好落在两段采样范围之外。首行标明旁支、或无法得到任何摘要的文件也可能不出现在列表中。

### 历史消息类型

找到会话后，可以用 `get_session_messages` 取得整理过的主会话消息。下面是 Python SDK 的 [`SessionMessage` 类型](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/types.py#L2429-L2460)，只省略了类内说明文字。

```python
@dataclass
class SessionMessage:
    type: Literal["user", "assistant"]
    uuid: str
    session_id: str
    message: Any
    parent_tool_use_id: str | None = None
    parent_agent_id: str | None = None
```

`type` 的可选值只有用户和助手两种。内部 `message` 保留原消息对象，因此仍要识别其中的内容块。外层的 `session_id` 从磁盘的 `sessionId` 取得。主会话历史接口中，最后两个成员为空。读取子代理历史时，SDK 可以用元数据填入上级工具调用标识和上级代理标识。`parent_tool_use_id` 表示哪次派发产生这条子流，`parentUuid` 表示流中一条记录的前驱，两种引用不能互换。

下面的示例使用 Python 3.12 和 `claude-agent-sdk==0.2.195`，只读取已有数据，不向会话发送新任务。`directory` 传的是原工作目录，SDK 再由它寻找配置目录里的记录。示例中的会话标识已经匿名化，运行时可以换成自己有权查阅的会话标识和对应目录，也可以使用末章的练习数据。

```python
from claude_agent_sdk import (
    get_session_messages,
    get_subagent_messages,
    list_sessions,
    list_subagents,
)

directory = r"D:\work\atlas"
session_id = "123e4567-e89b-42d3-a456-426614174000"
listed = list_sessions(directory=directory, include_worktrees=False)
messages = get_session_messages(session_id, directory=directory)
print("项目会话数", len(listed))
print("主会话历史消息数", len(messages))

for number, agent_id in enumerate(list_subagents(session_id, directory=directory), 1):
    child = get_subagent_messages(session_id, agent_id, directory=directory)
    print("子代理枚举序号", number, "历史消息数", len(child))
```

枚举序号只用于这次输出。若要按派发顺序排列子代理，应在父会话里按各自 `Agent` 调用的位置排序。返回空数组也有多种解释，包括标识无效、没有找到文件，或没有可返回的消息。应先核对查找范围再判断历史是否为空。

### 主会话的对话链

把记录当成节点时，没有其他节点以它为直接前驱的节点称为叶节点。一份文件可能有多个叶节点。要得到当前延续的对话，需要选取一条结束位置明确的链，并把并行工具造成的遗漏补回来。所引版本的[主会话读取算法](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L928-L1053)分为以下几步。

1. 逐行解析，保留带字符串 `uuid` 的 `user`、`assistant`、`progress`、`system` 和 `attachment` 记录。空行和解析失败的行被跳过。需要报告坏行数量时要另行扫描。
2. 按 `uuid` 建立记录索引，收集所有作为 `parentUuid` 被引用的标识，找出没有后继的节点。如果末端是一条附件，沿前驱回退到最近的用户或助手记录。
3. 优先选择未标为旁支、团队或元消息的候选，并按文件位置选择靠后的一条。沿 `parentUuid` 向前回溯，遇到没有前驱、找不到前驱或重复访问的节点时停止，再把结果反转为从早到晚的顺序。
4. 补回并行调用和结果。最后只返回符合主会话可见条件的用户和助手消息，再对返回列表应用分页。

在 [`_entries_to_session_messages` 的函数体](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L1372-L1387)中，可以直接读出构造对话链、选择可见记录、转换消息类型的顺序。

```python
chain = _build_conversation_chain(entries)
visible = [e for e in chain if _is_visible_message(e)]
messages = [_to_session_message(e) for e in visible]
```

这里的 `entries` 仍包含附件和系统记录。假设一段历史依次是用户输入、环境附件、助手消息，且后者的前驱为环境附件。如果一开始就过滤附件，回溯到助手消息时会找不到它的前驱，用户输入也随之丢失。先建立对话链，就可以在保留两条消息的同时省略中间的附件。

主例里，`L119` 的前驱为 `L118`，而 `L118` 直接回到 `L110`。从这里倒推会依次经过 `L110` 到 `L105` 的全部六次声明，却只经过六条回执中的最后一条。其余五条回执分布在 `L111`、`L112`、`L113`、`L114` 和 `L117`，分别接在自己的调用行后面。

SDK 的[并行工具补全代码](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L1117-L1276)先按 `message.id` 找到同一次响应的其他助手记录，再借助前驱、来源 UUID 和调用标识寻找遗漏结果。利用额外引用时还会核对是否来自同一执行者。补入的记录跟随该响应在链上的最后一条助手记录。这样得到的是供阅读的对话顺序，原文件的行号仍应保留在另一个索引中。

### 子代理的对话链

同一版本的[子代理读取算法](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L1505-L1542)从最后一条用户或助手记录出发，沿 `parentUuid` 回溯，随后[选择用户和助手消息](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/_internal/sessions.py#L1741-L1764)。这条路径没有调用主会话的并行结果补全过程。

在 304 行子文件里，`L43` 接着 `L42`，`L42` 的前驱是 `L38`。即使只回溯这一小段，也会错过 `L39–41` 的三个结果。继续检查文件末尾还有更大的差别。`L304` 是附件，最后一条助手消息在 `L303`。从那里向前追溯，到 `L288` 的压缩边界就停止了。由此可以预见，历史接口返回的消息数远少于磁盘上的记录数。解析完整的工具历史应另外扫描原文件。

### 恢复工作

读取历史只取得先前的记录。继续工作时，Claude Code 还要选取历史、准备上下文、连接当前的工具环境，并接收新的输入。[官方恢复说明](https://code.claude.com/docs/en/sessions#resume-a-session)提供了几种入口。

| 操作 | 作用 |
| --- | --- |
| `claude --continue` | 继续当前目录下最近符合条件的会话 |
| `claude --resume` | 打开会话选择器 |
| `claude --resume 123e4567-e89b-42d3-a456-426614174000` | 按标识恢复指定会话 |
| `claude --continue --fork-session` | 在一个新的会话标识下继续历史副本 |
| `/resume` | 在交互会话中选择另一份历史 |
| `/export` | 导出便于人阅读的对话文本 |

恢复仍在运行的后台会话时，客户端还可能直接连接原进程。恢复已经结束的会话时，新的执行环境可以获得已保存的对话和部分设置，但先前启动的后台命令未必继续存在。若早先发生了压缩，恢复会利用摘要、保留的消息和后续历史。会话恢复本身也不把工作目录中的源代码改回过去版本。代码状态和对话状态应分别核对。

## 第十一章　上下文压缩

### 上下文窗口

模型每次处理的信息量有上限，这个范围称为上下文窗口（Context Window）。衡量文本等内容占用的常用单位是 Token，模型在处理前把输入分成许多这样的单元。一段文字占用多少 Token 取决于具体模型的编码方法，不能用汉字数、文件字节数或行数直接代替。

在一次长时间排查中，重复读取大型日志会逐渐占用窗口。Claude Code 可以把较早的工作概括成摘要，并保留继续处理所需的部分信息，这个过程称为上下文压缩（Compaction）。接近适用的压缩阈值时可以自动发生，用户也可以执行 `/compact`。[上下文窗口说明](https://code.claude.com/docs/en/context-window#what-survives-compaction)介绍了压缩后仍会保留或重新加载的内容。保留文件路径只能说明以后能够据此重新查找，文件全文是否仍在上下文中需要另外判断。

### 边界与摘要

一条 `type = "system"`、`subtype = "compact_boundary"` 的记录标出压缩边界。观察 5,409 行会话的 `L619`，可以看到几组相互独立的引用。下例保留原有读数，将示例 UUID 的末尾数字设为它们所指向的物理行号，以方便对照。真实 UUID 不编码行号。

```json
{
  "type": "system",
  "subtype": "compact_boundary",
  "sessionId": "123e4567-e89b-42d3-a456-426614174002",
  "uuid": "22000000-0000-4000-8000-000000000619",
  "parentUuid": null,
  "logicalParentUuid": "22000000-0000-4000-8000-000000000614",
  "compactMetadata": {
    "trigger": "auto",
    "preTokens": 171251,
    "postTokens": 18883,
    "preservedSegment": {
      "headUuid": "22000000-0000-4000-8000-000000000610",
      "tailUuid": "22000000-0000-4000-8000-000000000614",
      "anchorUuid": "22000000-0000-4000-8000-000000000623"
    }
  }
}
```

普通前驱 `parentUuid` 为空，说明沿这条关系回溯时会停在这里。逻辑前驱 `logicalParentUuid` 仍指向旧段的 `L614`，便于追踪边界以前的工作。`preservedSegment` 描述保留段，首、尾分别指向 `L610` 和 `L614`。`anchorUuid` 指向 `L623`，那是一条带有 `isCompactSummary: true` 的用户角色记录。

| 位置 | 实际记录 | 关系 |
| --- | --- | --- |
| L610、L611 | 一次命令调用及结果 | L610 为保留段开头 |
| L612、L613 | 排队附件和队列操作 | L612 在前驱链中，L613 是独立的队列记录 |
| L614 | Token 提醒附件 | 保留段末尾，也是逻辑前驱 |
| L615–618 | 最近提示等内部记录 | 位于旧段末尾与边界之间 |
| L619 | 压缩边界 | 普通前驱为空 |
| L620–622 | 指令、会话上下文和日期附件 | 接续在边界与摘要之间 |
| L623 | 压缩摘要 | 前驱为 L622，由 L619 的锚点引用 |

这个例子里还能看到 `compactMetadata.preservedMessages.uuids`。逐项核对后得到 `L610`、`L611`、`L612` 和 `L614`，其中没有 `L613`。由此可见，保留段的首尾引用标出了范围，物理范围中的每一行未必都属于保留消息。另一项 `allUuids` 还含有在当前文件中无法解析为顶层记录的标识。应保留这些未命中的引用，不能用附近行号补齐。

### 时间与前向引用

`L623` 的时间戳比 `L619` 早 811 毫秒，写入位置却晚四行。若先按时间排序，摘要会落在压缩边界之前。若只读边界的下一行，则首先遇到指令附件。稳定的做法是读到边界时先登记锚点，完成整份文件的索引后再核对目标的 `uuid`、`type` 和 `isCompactSummary`。

本次记录给出的前后读数为 171,251 和 18,883，相差 152,368 个 Token。这个差值描述压缩元数据里的规模变化。重新加载文件、追加工具结果或改变启动信息后，下一次模型请求的实际规模还会改变。不能用这个差值直接计算节省的费用。

### 子代理中的压缩

子代理有自己的上下文窗口，也会独立压缩。[官方子代理压缩说明](https://code.claude.com/docs/en/sub-agents#auto-compaction)给出了事件类型和触发机制。主例中，父文件的 269 行里没有压缩边界，304 行子文件却在 `L288` 报告从 168,368 降至 19,588 个 Token。它的逻辑前驱位于 `L287`，保留段从 `L278` 开始，锚点指向 `L291`。

这个例子也可以用来检验历史接口的结果。按前面给出的 SDK 读取步骤，从 `L303` 回溯到 `L288`，正好有 16 个节点。过滤附件和系统记录后只剩 `L291` 的摘要、`L302` 的助手记录和 `L303` 的助手记录。原始文件里较早的 113 次工具调用依然可以逐条查阅。希望展示当前接续的对话时，可以从摘要开始。希望统计此前完成的工作时，要保留压缩以前的事件，避免把摘要中再次提到的操作重复计入。

## 第十二章　文件历史

### 检查点（Checkpoint）

检查点保存一段工作开始时可供恢复的文件状态。用户输入启动一轮工作后，Claude Code 可以为接下来的受跟踪编辑保留原文件的副本。用户执行 `/rewind` 时，可以选择恢复代码、恢复对话或同时恢复两者。理解文件历史时需要分清检查点、工具调用、实际文件内容和 Git 提交这四种信息。

[官方检查点说明](https://code.claude.com/docs/en/checkpointing)指出，只有命令行工具修改过、从未被文件编辑工具纳入跟踪的文件，可能没有可供恢复的检查点。已经纳入跟踪的文件在检查点之后又被外部程序或人工更改，恢复代码时后续变化也可能被覆盖。轮中补发的消息还可能没有独立的代码恢复点。分析历史时只读核对现有记录即可，实际执行恢复会改变工作状态。

### 快照与增量

文件历史快照（`file-history-snapshot`）提供某个检查点的起始信息，文件历史增量（`file-history-delta`）记录某个文件与该快照的关系。下面以 484 行会话的 `L10` 与 `L181` 为例。前一行节选快照，后一行节选增量。两个 `messageId` 出现在不同类型的行里，它们分别指向不同对象。

```jsonl
{"type":"file-history-snapshot","messageId":"21000000-0000-4000-8000-000000000003","snapshot":{"messageId":"21000000-0000-4000-8000-000000000003","trackedFileBackups":{},"timestamp":"2026-01-16T01:00:00.000Z"},"isSnapshotUpdate":false}
{"type":"file-history-delta","messageId":"21000000-0000-4000-8000-000000000176","snapshotMessageId":"21000000-0000-4000-8000-000000000003","trackingPath":"tests\\login.ts","backup":{"backupFileName":"012a3b4567c89def@v1","version":1,"backupTime":"2026-01-16T01:12:00.000Z"}}
```

先从增量沿 `snapshotMessageId` 查找同值的 `file-history-snapshot.messageId`，会找到 `L10`。再将这个标识作为记录 `uuid` 查找，得到 `L3` 的用户输入。于是可以确定这次文件历史属于哪一轮开始时的快照。

再沿增量自己的 `messageId` 寻找 `uuid`，得到 `L176`，其中有一个 `Edit` 调用。这个字段虽然叫 `messageId`，匹配的却是助手记录的顶层 `uuid`，和跨行聚合用的 `message.id` 不同。回到 `L176` 读出编辑工具块的 `id`，最后用 `tool_use_id` 配到 `L182` 的工具结果。

```text
L3 用户输入 ── 同一输入标识 ── L10 文件快照
                                    ↑ snapshotMessageId
                              L181 文件增量
                                    ↓ messageId
L182 工具结果 ── 同一调用标识 ── L176 Edit 调用
```

图中的两条竖向关系描述标识指向，实际文件顺序是 `L3 → L10 → L176 → L181 → L182`。增量写在工具调用与结果之间。即使看到了备份信息，也应继续核对工具结果。若同一助手记录含有多个编辑块，顶层 `uuid` 只能定位到这一行，再利用目标路径或其他明确引用缩小范围。

### 备份文件与变更结果

增量中的 `trackingPath` 给出受跟踪的源文件，`backup.backupFileName` 给出备份文件名。根据所属会话和配置根目录，上例对应的备份路径为

```text
C:\Users\reader\.claude\file-history\123e4567-e89b-42d3-a456-426614174001\012a3b4567c89def@v1
```

应使用记录里的完整文件名，包括 `@v1` 后缀。读取备份前先确认路径仍位于该会话的备份目录中。只有文件名、没有实际文件时，可以报告一条备份引用，不能报告已经取得原内容。即使备份存在，它保存的也只是该时点的内容。重建编辑后的文本还需对应的补丁、工具结果或之后保存的版本。

主例提供了另一种情况。`L165` 调用 `Write`，`L166` 的 `backup.backupFileName` 为 `null`，`L167` 的结构化结果将操作标为创建。结合这三行可以解释新建文件为何没有旧副本。仅凭一个空文件名则不能把所有类似情况都归为创建。文件历史中的快照数、增量数、成功编辑次数和最终仍保留的改动数应分别统计。

## 第十三章　Token 用量

### 用量字段

模型处理输入和生成输出时会产生用量记录。相同的提示前缀可能通过缓存复用，因此输入读数通常还会区分新输入、写入缓存的输入以及从缓存读取的输入。下面是一组为演算准备的 `message.usage` 字段值。

```json
{
  "input_tokens": 320,
  "cache_creation_input_tokens": 1200,
  "cache_read_input_tokens": 8000,
  "output_tokens": 96
}
```

在采用这四项定义的读数中，320 是普通输入，1,200 是用于创建缓存的输入，8,000 是从缓存读取的输入，三者合计 9,520 个输入 Token。96 为该位置报告的输出读数。缓存命中仍对应模型处理的输入。估算费用时，各项可能有不同的单价，应保留原始分类。跨多个请求相加的输入量还包含反复使用的上下文，不能当成一份对话中不重复文本的长度。

### 重复与变化

先按执行流和 `message.id` 将助手行归组，再逐组比较整份 `usage` 对象。主例的 `L105–110` 共享一个标识，六份用量相同，`output_tokens` 都为 727。按行相加会得到 4,362。同一响应只取一次时，得到的是一份读数 727。

主文件一共 87 条助手记录，分成 27 个消息组。其中 21 组跨越多行，每组内部的用量都相同。逐行累加 `output_tokens` 得到 59,370，每组保留一次得到 19,808。两者差异来自同一用量在多行中重复出现。19,808 仅是对这份本地文件采用上述规则得到的读数合计，能否用作最终输出量另需核对。

304 行子文件呈现另一种形式。128 条助手记录归成 30 个消息组，其中 26 个跨行组内的用量都发生过变化。以 `L9–13` 这组为例。

| 物理行 | `apiBlockIndex` | `output_tokens` | `stop_reason` |
| --- | ---: | ---: | --- |
| L9 | 0 | 0 | 空 |
| L10 | 1 | 0 | 空 |
| L11 | 2 | 0 | 空 |
| L12 | 3 | 0 | 空 |
| L13 | 4 | 353 | 非空 |

若只取第一次出现的用量，会得到 0。最后一行在出现停止原因的同时报告了新的读数，说明这组内至少有两个不同阶段。解析器可以保留首次值、末次值以及各自的来源，标注组内发生变化。在没有确认计量方式时，分别报告一致组和变化组的数量，比把某个读数强行应用到所有消息更便于复核。

### 运行时汇总与本地读数

[Claude Agent SDK 用量说明](https://code.claude.com/docs/en/agent-sdk/cost-tracking)明确区分逐步消息与最终结果。运行中的助手消息可能携带响应刚开始时的输出占位值。需要最终输出计数时，应优先读取结果消息中的用量。Python SDK 的 [`ResultMessage` 与 `ModelUsage`](https://github.com/anthropics/claude-agent-sdk-python/blob/fb6680a59e66cc43eda9b7662fc5c343566bcf58/src/claude_agent_sdk/types.py#L1933-L1994)还提供按模型整理的字段。分析之前先给每项读数注明统计范围。

| 来源 | 范围与注意事项 |
| --- | --- |
| 本地 `assistant.message.usage` | 核对同一消息内是否重复或变化，保留行号 |
| 子代理回执的 `toolUseResult` | 可包含这次委派的用量或调用数，和子文件逐行统计存在重叠 |
| Python SDK 结果的 `usage` | 主代理循环的用量，流式输入时对应当轮，不含子代理内部消耗 |
| Python SDK 结果的 `model_usage` | 按模型列出的累计数据，可包含子代理，恢复会话时还可能带入已有消耗 |
| Python SDK 结果的 `total_cost_usd` | 客户端按价格信息估算的累计费用，需留意恢复、重置和结果缺失 |

例如，连续两次回执中的累计用量分别是 10,000 和 12,000，若统计范围保持不变且中间没有重置，第二段的新增量是 2,000。把两次回执相加会重复计算第一段。若一次回执已经涵盖子代理，也不能再把代理文件中的用量原样加上。

主例的最后一行是 `cost-state`，其中有 `totalCostUSD`、`modelUsage` 等字段，同时 `hasUnknownModelCost` 为真。读者可以确认客户端保存过费用状态，也能看出至少存在定价不明的情况。实际计费需以服务方相应范围的用量与账单为准。离线文件中缺少最终结果时，宜把可复算的统计量和缺失范围一并列出。

## 第十四章　综合解析实例

### 完整案例的核对

把主例的 269 行主文件与第二个子代理的 304 行文件放在一起，可以从几条独立的途径核对解析结果。先保留每个文件中的物理位置，按记录类别统计，再在各自文件里按模型消息标识分组、按调用标识配对。最后才使用派发元数据把两份结果连接起来。

| 核对项 | 主会话 | 第二个子代理 |
| --- | ---: | ---: |
| 物理行数 | 269 | 304 |
| `user` 行数 | 89 | 115 |
| `assistant` 行数 | 87 | 128 |
| `attachment` 行数 | 45 | 60 |
| 其他行数 | 48 | 1 |
| 助手消息组数 | 27 | 30 |
| 工具调用块数 | 86 | 113 |
| 可唯一配对的结果块数 | 86 | 113 |
| 压缩边界数 | 0 | 1 |

主会话中，`L3` 发起工作，`L107` 派发第二个子任务。先用调用标识在同名元数据里找到子代理，再以 `L113` 的代理标识复核。进入子文件，`L1` 是委派输入，`L38` 中的四条工具调用依次对应 `L39`、`L42`、`L40` 和 `L41`。子文件 `L288` 的压缩边界引向 `L291` 的摘要，随后 `L303` 产生文字回复，`L304` 还有一条附件。

回到主会话，`L113` 对子任务的回执报告 113 次工具调用，与子文件逐块核对的结果相同。`L165–167` 形成一组写入请求、文件历史和创建回执，`L267` 出现中断标记，`L269` 是费用状态。可以分别说明一次委派完成、一次文件创建得到回应，以及后来出现中断。关于整项任务是否达到用户的验收要求，还需要检查相关测试和交付结果。

### 可复算的练习数据

为了能从第一行开始亲手核对，下面把主例中的委派和乱序返回缩成一份独立的教学数据。文件沿用实测目录的命名关系，换用新的会话标识，仅保留这次演算需要的字段。练习只查看两个配置文件，不修改代码。将以下三个代码块保存到空白练习目录中的相应位置即可复算，练习目录不需要位于真实配置根目录中。

```text
练习目录/
└── projects/
    └── D--work-atlas/
        ├── 123e4567-e89b-42d3-a456-426614174010.jsonl
        └── 123e4567-e89b-42d3-a456-426614174010/
            └── subagents/
                ├── agent-a7777777777777777.meta.json
                └── agent-a7777777777777777.jsonl
```

主文件 `123e4567-e89b-42d3-a456-426614174010.jsonl` 有四行。第二行提出委派，第三行接收结果，第四行向用户说明结论。

```jsonl
{"type":"user","sessionId":"123e4567-e89b-42d3-a456-426614174010","uuid":"71000000-0000-4000-8000-000000000001","parentUuid":null,"cwd":"D:\\work\\atlas","origin":{"kind":"human"},"message":{"role":"user","content":"比较两组测试的超时设置。"}}
{"type":"assistant","sessionId":"123e4567-e89b-42d3-a456-426614174010","uuid":"71000000-0000-4000-8000-000000000002","parentUuid":"71000000-0000-4000-8000-000000000001","message":{"role":"assistant","id":"msg_demo_1","content":[{"type":"tool_use","id":"toolu_dispatch","name":"Agent","input":{"subagent_type":"Explore","prompt":"读取 A、B 的超时设置。"}}]}}
{"type":"user","sessionId":"123e4567-e89b-42d3-a456-426614174010","uuid":"71000000-0000-4000-8000-000000000003","parentUuid":"71000000-0000-4000-8000-000000000002","sourceToolAssistantUUID":"71000000-0000-4000-8000-000000000002","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_dispatch","content":"A 为 3000 毫秒，B 为 5000 毫秒。"}]},"toolUseResult":{"status":"completed","agentId":"a7777777777777777","totalToolUseCount":2}}
{"type":"assistant","sessionId":"123e4567-e89b-42d3-a456-426614174010","uuid":"71000000-0000-4000-8000-000000000004","parentUuid":"71000000-0000-4000-8000-000000000003","message":{"role":"assistant","id":"msg_demo_2","content":[{"type":"text","text":"B 组的超时设置比 A 组多 2 秒。"}]}}
```

元数据文件 `agent-a7777777777777777.meta.json` 只含一个 JSON 对象。`toolUseId` 给出了寻找主文件中那次派发的依据。

```json
{
  "agentType": "Explore",
  "toolUseId": "toolu_dispatch",
  "spawnDepth": 1
}
```

子文件 `agent-a7777777777777777.jsonl` 有五行。第二行的两个请求使用不同的调用标识，第三行先交回 B 组的数据。第五行从第四行接续，单独沿前驱回溯会漏掉第三行。

```jsonl
{"type":"user","sessionId":"123e4567-e89b-42d3-a456-426614174010","agentId":"a7777777777777777","isSidechain":true,"uuid":"72000000-0000-4000-8000-000000000001","parentUuid":null,"message":{"role":"user","content":"读取 A、B 的超时设置。"}}
{"type":"assistant","sessionId":"123e4567-e89b-42d3-a456-426614174010","agentId":"a7777777777777777","isSidechain":true,"uuid":"72000000-0000-4000-8000-000000000002","parentUuid":"72000000-0000-4000-8000-000000000001","message":{"role":"assistant","id":"msg_demo_3","content":[{"type":"tool_use","id":"toolu_read_a","name":"Read","input":{"file_path":"D:\\work\\atlas\\tests\\a.conf"}},{"type":"tool_use","id":"toolu_read_b","name":"Read","input":{"file_path":"D:\\work\\atlas\\tests\\b.conf"}}]}}
{"type":"user","sessionId":"123e4567-e89b-42d3-a456-426614174010","agentId":"a7777777777777777","isSidechain":true,"uuid":"72000000-0000-4000-8000-000000000003","parentUuid":"72000000-0000-4000-8000-000000000002","sourceToolAssistantUUID":"72000000-0000-4000-8000-000000000002","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_read_b","content":"TIMEOUT_MS=5000"}]}}
{"type":"user","sessionId":"123e4567-e89b-42d3-a456-426614174010","agentId":"a7777777777777777","isSidechain":true,"uuid":"72000000-0000-4000-8000-000000000004","parentUuid":"72000000-0000-4000-8000-000000000002","sourceToolAssistantUUID":"72000000-0000-4000-8000-000000000002","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_read_a","content":"TIMEOUT_MS=3000"}]}}
{"type":"assistant","sessionId":"123e4567-e89b-42d3-a456-426614174010","agentId":"a7777777777777777","isSidechain":true,"uuid":"72000000-0000-4000-8000-000000000005","parentUuid":"72000000-0000-4000-8000-000000000004","message":{"role":"assistant","id":"msg_demo_4","content":[{"type":"text","text":"A 为 3000 毫秒，B 为 5000 毫秒。"}]}}
```

### 逐行解析

下面的程序只使用 Python 标准库，在练习目录中运行。它限定为上面这组每次调用恰有一个结果的教学数据。先按文件建立独立索引，随后在主文件中定位委派，再比较子文件标识和回执。所有位置都取自原始输入。遇到缺失、重复或顺序冲突时，程序停止并指出不满足的条件。

```python
import json
from pathlib import Path

project = Path("projects") / "D--work-atlas"
session = "123e4567-e89b-42d3-a456-426614174010"
agent = "a7777777777777777"
sub = project / session / "subagents"


def read_calls(path, agent_id=None):
    calls, results = {}, {}
    with path.open(encoding="utf-8") as file:
        for line, raw in enumerate(file, 1):
            row = json.loads(raw)
            if row.get("sessionId") != session or row.get("agentId") != agent_id:
                raise ValueError(f"{path.name} L{line} 的身份不符")
            content = row.get("message", {}).get("content")
            if not isinstance(content, list):
                continue

            for index, block in enumerate(content):
                pair = row["type"], block["type"]
                if pair == ("assistant", "tool_use"):
                    table, key = calls, block["id"]
                elif pair == ("user", "tool_result"):
                    table, key = results, block["tool_use_id"]
                else:
                    continue
                if not key or key in table:
                    raise ValueError(f"L{line}[{index}] 的调用标识缺失或重复")
                table[key] = line, index, row, block

    if calls.keys() != results.keys():
        raise ValueError("调用与结果的标识集合不同")

    for key, (line, index, call_row, block) in calls.items():
        end, pos, result_row, result = results[key]
        ref = result_row.get("sourceToolAssistantUUID")
        if end <= line or (ref and ref != call_row.get("uuid")):
            raise ValueError(f"{key} 的顺序或来源冲突")
        print(f"{block['name']} {key} L{line}[{index}] → L{end}[{pos}]")
    return calls, results


main_calls, main_results = read_calls(project / f"{session}.jsonl")
meta_path = sub / f"agent-{agent}.meta.json"
meta = json.loads(meta_path.read_text(encoding="utf-8"))
key = meta["toolUseId"]
if key not in main_calls or main_calls[key][3]["name"] != "Agent":
    raise ValueError("未找到对应的 Agent 调用")
receipt = main_results[key][2]["toolUseResult"]
if receipt["agentId"] != agent:
    raise ValueError("回执与子文件标识不符")

child_calls, child_results = read_calls(sub / f"agent-{agent}.jsonl", agent)
if receipt["totalToolUseCount"] != len(child_calls):
    raise ValueError("回执与子文件的调用数不符")
print("子代理调用数", len(child_calls))
```

### 复算结果

程序的第一行输出来自主文件，接下来两行来自子文件。每一项 `L行号[下标]` 都给出一个原始内容块的位置。

```text
Agent toolu_dispatch L2[0] → L3[0]
Read toolu_read_a L2[0] → L4[0]
Read toolu_read_b L2[1] → L3[0]
子代理调用数 2
```

主文件的 `L2[0]` 指向 `Agent`，子文件的 `L2[0]` 指向读取 A 组配置的 `Read`。两处行号和下标完全一样，只有结合文件身份才能分清。沿子文件的对应关系读取返回值，A 组是 3,000 毫秒，B 组是 5,000 毫秒，相差 2,000 毫秒，即 2 秒。子代理的结论、主会话的工具回执和最终答复相互吻合。

整个练习共有九条 JSONL 记录、一份独立元数据、一次直接输入、一次委派和两次文件读取。若只统计主会话的工具调用，结果是一次。若统计两个文件中全部工具调用，结果是三次。若只关心实际读取了几个配置文件，则对应两次 `Read`。给出结果时列明统计对象、所用文件和关联位置，读者就能从会话记录独立复算每一个数字。

### SDK 读取结果

在 Windows 上，可以用第十章的 Python 示例读取同一组文件。仅为这次运行设置环境变量 `CLAUDE_CONFIG_DIR`，让它指向包含 `projects` 的练习目录。保留原工作目录 `D:\work\atlas`，把 `session_id` 改为 `123e4567-e89b-42d3-a456-426614174010`。在空白目录中只放入本节的三个文件，SDK 0.2.195 的输出如下。

```text
项目会话数 1
主会话历史消息数 4
子代理枚举序号 1 历史消息数 4
```

主文件的四行全部进入历史。把子代理返回的每条消息的 `uuid` 与子文件逐行对照，得到的顺序是 `L1 → L2 → L4 → L5`。从末行沿 `parentUuid` 回溯，`L5` 指向 `L4`，而 `L4` 直接指向 `L2`。记录 B 组返回值的 `L3` 也指向 `L2`，位于另一条路径上。这个版本的子代理读取接口只沿前一条路径取消息，因此九行记录合计返回八条历史消息。

若只在这八条消息里搜索 `toolu_read_b`，只能找到请求。回到子文件的 `L3[0]` 就能找到与之配对的结果块。核对一次工具调用是否收到了结果时，应当在同一份原始文件中查找调用标识，再判断历史接口选取了其中哪些记录。
