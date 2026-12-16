# Claude Code 研究笔记

[Codex 研究笔记](codex.md) · [Claude Code 本机样本](../stage-0/claude-code.md) · [Claude Code 官方会话说明](https://code.claude.com/docs/en/how-claude-code-works#work-with-sessions)

## 先分清项目、会话和子代理

**项目是工作目录的范围，会话是一条可以继续的对话，子代理是从会话中委派出去的一次独立工作。** 如果你熟悉 Codex，可以先把 Claude Code 的主会话类比为 Codex 的主线程。两者的磁盘标识方式不同，不能直接套用 Codex 的双 UUID rollout 规则。

| 概念 | 回答什么问题？ | 例子 |
| --- | --- | --- |
| 项目与工作目录 | 在哪里做这件事？ | 在 `D:\demo` 里修测试。项目存储目录名可见 `D--demo`，但它不是可直接当作 `cwd` 使用的路径 |
| 主会话（Session） | 这是哪条对话？ | 「分析失败测试」和后续「把它修好」可以留在同一会话，共用一个 `sessionId` |
| 子代理（Subagent） | 哪一部分工作委派给了另一个执行流？ | Claude 让 `Explore` 查测试入口。子代理有自己的上下文和工具记录，在本仓库样本里沿用主会话的 `sessionId`，另用 `agentId` 区分 |
| 消息与工具调用 | 这轮互动里发生了什么？ | 一条助手消息可含多个 `tool_use`，结果可写在顶层 `type: "user"` 的 `tool_result` 块里；一行 JSONL 不一定是一条完整消息，更不一定是一轮真人对话 |

按[官方说明](https://code.claude.com/docs/en/how-claude-code-works#resume-or-fork-sessions)，`claude --continue` 或 `claude --resume` 继续同一个会话 ID；`--fork-session` 或 `/branch` 从已有历史另开一个会话 ID。切换 Git 分支不会自动换对话；而子代理也不是 fork 出来的一条新主会话。官方会话恢复是继续工作，[`readClaudeCatalog`](../../src/claude/catalog.ts#L148) 只编制本地回放目录，不调用这些命令，也不还原模型上下文。

## 一条会话在磁盘上是什么样？

假设工作目录是 `D:\demo`，主会话 ID 为 `123e4567-e89b-12d3-a456-426614174000`，它启动了一个 `Explore` 子代理，代理 ID 为 `demo01`。这是合成示例：

```text
~/.claude/
└── projects/
    └── D--demo/
        ├── 123e4567-e89b-12d3-a456-426614174000.jsonl
        └── 123e4567-e89b-12d3-a456-426614174000/
            ├── subagents/
            │   ├── agent-demo01.jsonl
            │   └── agent-demo01.meta.json
            └── tool-results/
```

[文件枚举](../../src/claude/source.ts#L186)从传入的 Claude Code 根目录进入 `projects/`，只认项目目录直属的 `<会话 UUID>.jsonl` 和 `<会话 UUID>/subagents/agent-<代理 ID>.jsonl`，不会把 `tool-results/` 或单独一份 `.meta.json` 当成会话。扫描子代理目录也不要求旁边一定有主 `.jsonl` 文件。

主会话的目录 `id` 就是会话 UUID。子代理的目录 `id` 是 Agent Insights 自己拼的 `主会话 ID~代理 ID`，这里是 `123e4567-e89b-12d3-a456-426614174000~demo01`；它不是 Claude 官方的新会话 ID。`parent` 填主会话 UUID。`agent-demo01.meta.json` 是旁路元数据，`agentType` 如 `Explore`，`toolUseId` 可以与主会话里的派发调用对应。直接从目录打开子代理和在主回放里把它认作某次派发，是两件事；后者还要交叉核验调用与来源，详见[样本中的连接规则](../stage-0/claude-code.md#L53)。

## 一步步读 `readClaudeCatalog`

1. **先枚举文件，再区分身份。** 对扫描到的每个文件，主会话设 `child: false`；子代理设 `child: true` 并记录 `parent`。用目录 `id` 作为 `Map` 的键，所以同一个主会话和它的子代理各有一条目录项，并不合成同一条记录。
2. **发现重复 ID，不选看起来更新的副本。** 如果另一个文件已为该 ID 建过目录项，就把它替换成只有兜底标题的条目，清空 `cwd` 和 `branches`，也不设置 `preferred`。例如两个项目目录都出现同一个主会话 UUID，列表仍保留一条，但不能随便打开其中一个。没有冲突时，在 `lstatSync` 确认路径仍是普通文件后继续；文件在扫描后消失就跳过。
3. **主会话读少量正文，用来做列表预览。** [`sample`](../../src/claude/catalog.ts#L105) 以 128 KiB 为一块读文件头，最多 640 KiB。跨块保留不完整的行，避免把切断的 UTF-8 或 JSON 当作独立记录。找到 `cwd` 后，若同时已有标题就停止读头部，否则至多再读一块；还可以从尚未处理的文件尾部最多读 64 KiB，补捉靠后的重命名。它不保证遍历完整文件，也可能漏掉中间的标题。
4. **预览只采纳当前主会话的记录。** [`collect`](../../src/claude/catalog.ts#L70) 检查 `sessionId` 和 `agentId`，从采样记录中取首个可用 `cwd`，清理 Windows 扩展前缀；分别保留最后采到的 `custom-title` 和 `ai-title`。首问只从头部寻找：要求有人类来源标记，并排除摘要、元消息、旁支和工具回执；[`question`](../../src/claude/catalog.ts#L47) 还会跳过以 `<` 开头的文本，如果内容块里含 `tool_result`，则放弃整条消息。标题清理会过滤疑似凭据并截短，但目录不是整份日志的脱敏导出。
5. **生成标题、时间和回放入口。** 主会话标题依次用自定义标题、自动标题、首问、`Claude Code · ` 加 ID 前八位。子代理不采样正文，使用经 [`agentMeta`](../../src/claude/source.ts#L219) 校验的短类型名加代理 ID 末六位，例如 `Explore · demo01`；缺少有效类型时用 `Agent`。`updated` 取文件修改时间的毫秒数，不是事件的 `timestamp`。可定位的目录项恰好有一条 `{ kind: "file", id, path }` 分支，`preferred` 就是这个 `id`；Claude 目录没有 Codex 那种多物理分支选择，也不标记归档。
6. **等目录收齐，再补子代理的工作目录并排序。** 子代理可定位、与主会话同属一个项目目录时，才沿用主会话的 `cwd`；否则保留空字符串。最后按 `updated` 从新到旧、同时间按 ID 升序输出。当前 Claude 目录固定返回 `degraded: false`；空列表或某一条没有分支，并不会把它改成 `true`。

### 把例子代进去

假设主文件头部记录了 `cwd = D:\demo` 和真人首问「为什么测试失败？」，文件尾部记录了自定义标题「定位登录测试失败」，子代理的有效类型是 `Explore`。如果两个文件都唯一，目录就有下面两项，表格不代表最终排序：

| 条目 | 标题 | `cwd` | 点击会打开什么？ |
| --- | --- | --- | --- |
| 主会话 UUID | 定位登录测试失败 | `D:\demo` | 主 `.jsonl` 的回放；有派发证据时可关联子代理记录 |
| 主会话 UUID`~demo01` | Explore · demo01 | `D:\demo`，从同项目的主会话继承 | 独立的 `agent-demo01.jsonl` 回放 |

## 和 Codex 目录对照

| 环节 | Codex 目录 | Claude Code 目录 |
| --- | --- | --- |
| 从哪里发现会话 | 合并状态库、名称索引和 rollout 扫描 | 枚举 `projects/` 下的主文件和子代理文件，不读 Codex 状态库 |
| 怎么取得列表元数据 | 优先使用状态库，文件扫描不读 rollout 正文 | 主会话采样 JSONL 头尾；子代理标题参考元数据；按文件修改时间排序 |
| 文件与分支怎么对应 | 一个逻辑线程可有多个候选分支 | 一个目录 ID 只允许一个文件；重复 ID 留条目，不给打开入口 |

读这段代码时，先问自己三个问题：**这个文件是主会话还是子代理？目录用哪个 ID 标识它？这个 ID 能否唯一找到一个文件？** 找到这三个答案后，标题提取和排序就只是为列表补充显示信息。[目录测试](../../src/claude/catalog.test.ts#L182)分别覆盖了首尾重命名、大图后的标题、真人首问和重复 UUID。