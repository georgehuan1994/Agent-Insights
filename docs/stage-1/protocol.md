# 从磁盘上的一行到一条可回看的轨迹

[Stage 1 总览](README.md) · [线程和分支](threads.md) · [压缩和用量](context.md) · [版本差异](variants.md)

## 1. 先分清三个观察位置

1. **运行时产生的事件。** 一次工具声明可以驱动多个系统操作。消息增量、运行时通知和最终条目有各自的生命周期。
2. **本地持久化的记录。** Codex 按历史模式选择保留哪些事件，有些内容在落盘前会裁剪。读取 rollout 只能看到被持久化的那部分。
3. **客户端展示的历史。** 客户端可从存储记录构建轮次与条目，重新展示不意味着又执行了一次。磁盘的 snake_case 字段不能直接当作客户端 JSON-RPC 消息。

以下源码链接固定在本轮核对的 OpenAI Codex 提交 `8b7448bd1489`。它提供设计依据，不能证明本机所有历史版本逐行使用相同实现。

| 查看位置 | 核对内容 | 对本次还原的影响 |
| --- | --- | --- |
| [持久化筛选](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/rollout/src/policy.rs#L30-L63)与[历史模式](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/rollout/src/policy.rs#L247-L294) | 写入前按类型、历史模式筛选，分页模式下还会处理过长的命令与 MCP 结果 | 缺少某种事件不能直接判为未发生，磁盘输出也未必完整 |
| [JSONL 写入器](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/rollout/src/recorder.rs#L2117-L2151) | 序列化时写入时间、可选序号和扁平化的记录，每行追加 LF | 时间戳属于写入侧。恢复文件位置要用解压后的字节 |
| [线程、会话与历史游标](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/protocol/src/protocol.rs#L3603-L3699) | 线程、根会话、物理前缀、逻辑 fork 与子代理边界有不同字段 | 可拼接到哪个文件、归哪个父线程、计哪次运行要分别判断 |
| [用量声明](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/protocol/src/protocol.rs#L2674-L2700) | 独立响应、轮次累计、线程累计，以及快照读数 | 同一份消耗会出现在多个层次，禁止横向叠加 |
| [条目历史构建](https://github.com/openai/codex/blob/8b7448bd1489ccff187abb4d59a35809f9fd020d/codex-rs/app-server-protocol/src/protocol/thread_history.rs#L668-L685) | 按轮次接收完成条目，另记开始与完成时间 | 开始时间可能缺失，完成时间为零时没有有效终点 |

[App Server 官方接口](https://developers.openai.com/codex/app-server/)中，`thread/read` 可查询元数据，`thread/turns/list` 与 `thread/items/list` 提供分页历史。本文仅检查本地文件和上述源码。没有启动客户端、恢复会话或将接口响应冒充为本机实测数据。

## 2. 文件与数据结构

普通文件名为 `rollout-<时间>-<线程 ID>.jsonl`。回退后可能在末尾追加 `_<物理 ID>`。压缩版本再追加 `.zst`。主目录按年、月、日分层，归档目录单列。具体位置见[采样说明](README.md)。

下图只列分析所需字段，省略原文、真实标识和账户信息。一个记录不会同时拥有所有分支。

```text
timestamp · ordinal · type · payload
├─ session_meta       id · session_id · parent_thread_id · forked_from_id
│                    history_base · subagent_history_start_ordinal
├─ event_msg          payload.type
│  ├─ task_started    turn_id · root_turn_id? · started_at
│  ├─ item_completed  thread_id · turn_id · item · started_at_ms? · completed_at_ms
│  ├─ token_count     info.last_token_usage · info.total_token_usage
│  └─ task_complete / turn_aborted    turn_id · duration_ms? · reason?
├─ response_item      payload.type · call_id?
│  ├─ function_call          ↔ function_call_output
│  └─ custom_tool_call       ↔ custom_tool_call_output
├─ turn_context       turn_id · root_turn_id? · model
├─ token_usage_record thread_id · turn_id · root_turn_id · response_id · usage
└─ compacted          compaction_response_id · latest_token_usage_record?
```

这里最容易混淆的是三个 ID。用 `call_id` 找调用与结果，用 `turn_id` 找所属轮次，用 `item.id` 找客户端条目。这三种键用途不同。在明文样本中，7,834 条命令和 795 条文件变更的 `item.id` 与同文件的 `call_id` 全部不相等。而 101 条协作工具条目全部相等。不能统一规定它们相等或不等。

## 3. 重建顺序

```mermaid
flowchart TD
    A["文件名、容器、首行元数据"] --> B{"物理身份一致？"}
    B -->|否| X["隔离，记录原因"]
    B -->|是| C["保留行号、序号、字节位置"]
    C --> D["核对历史前缀和子线程边界"]
    D --> E["轮次开始与终态索引"]
    E --> F["调用与结果按协议和 ID 配对"]
    E --> G["执行条目按线程和轮次回连"]
    E --> H["压缩响应和用量按响应 ID 回连"]
    F --> I["脱敏时间线与未决项"]
    G --> I
    H --> I
```

### 第一遍，读取和定位

[rollout.ts](../../src/codex/rollout.ts) 校验文件名、压缩魔数、首行身份与序号连续性。明文和解压后的 JSONL 共用一个读取路径。用物理行号和行末字节记录出处，不能把 UTF-16 字符串下标当 UTF-8 文件位置。序号可能从非零开始，整份没有序号时不伪造序号。

仅当最后一条没有换行且无法解析时保留其前面的有效行，同时标记 `tail`。完整坏行、混用有无序号、容器不一致和身份冲突都隔离整份文件。未知顶层类型保留位置及 `unknown` 标记。未专门解释的内层标签归为 `other_*`，不用自由文本作为展示标签。

本机 Node.js 22.23.2 的合成实验中，截断压缩帧可能仍解出完整前缀，多帧拼接也可能只得到首帧。读取器按 [RFC 8878 的标准帧结构](https://www.rfc-editor.org/rfc/rfc8878.html#section-3.1.1) 检查块长、末块和可选校验尾部，逐帧交给 `node:zlib` 解压。只支持本次所需的标准帧，未接入外部字典和可跳过帧。单文件压缩前后的读取上限各为 256 MiB。截断的容器整份拒绝，不能把它当成普通 JSONL 截断末行。

### 第二遍，确定历史范围

[reconstruct.ts](../../src/codex/reconstruct.ts) 的 `history()` 返回按顺序排列的来源片段。先沿物理前缀引用查找源文件，再要求排他序号与换行后的字节位置同时命中。丢失来源、遇到环、同一物理 ID 出现于多处或切点不符时，不构造完整历史。源文件旧尾段仍可单独研究。

`localStart()` 用子代理边界确定哪些行进入本地统计。没有边界时保留原记录。旧版出现边界与直接执行证据冲突的情形，处理见[全量反例](README.md)。前缀视图与文件本地统计相互独立，统计时不把共享前缀再读一遍。

### 第三遍，分别连接轮次、调用和执行条目

- 以物理来源内的轮次 ID 索引开始和结束。重复开始、终态冲突或没有终态的轮次不能标记成功。一个条目即使晚于终态到达，仍优先使用明确的线程和轮次归属。
- 对没有显式轮次 ID 的消息，仅在唯一开放的轮次内按顺序归组。出现重叠时不强行分给最近一轮。区间推断可解释分组，无法证明因果。
- 工具调用按文件、调用类型、调用 ID 匹配。唯一声明和唯一后继结果且没有轮次冲突时才得到 `resultLine`。多个同键结果保留 `candidateLines`。无键、反向、跨轮冲突各自留作未配对记录。
- 对有 `thread_id` 的执行条目和响应用量，拒绝把外线程证据分给当前线程。压缩条目按 `compaction_response_id` 查同文件、本线程唯一的 `response_id`。没有直接键就保留缺口。

## 4. 亲手复原 C1 的第一组并行命令

运行 `pnpm codex:study --c1`。这个样本只有一轮，轮次终态报告 90,220 ms。文件共 124 行，12 个模型工具声明均找到唯一返回，另有 18 条命令、2 个文件变更条目和 14 条响应用量。选择第 24–30 行的观测，时间以第 2 行落盘时刻为零点。

| 行 | 事件 | 开始 ms | 完成 ms | 落盘 ms |
| ---: | --- | ---: | ---: | ---: |
| 24 | 自定义调用声明 | — | — | 7,982 |
| 26 | 命令 A，退出 0 | 8,324 | 9,813 | 9,813 |
| 27 | 命令 B，退出 0 | 8,185 | 9,865 | 9,865 |
| 28 | 命令 C，退出 0 | 8,277 | 9,895 | 9,896 |
| 30 | 第 24 行同键返回 | — | — | 9,997 |

**先开始的是 B，先落盘完成的是 A。** 文件顺序只能回答何时看到完成记录。三条命令共同重叠的区间从最晚的开始 8,324 ms 到最早的完成 9,813 ms，长 1,489 ms。三个耗时直接相加会重复计算同一段墙钟时间。该证据证明运行区间重叠，不能精确归因到模型内部某一步。

同一轮的另外五组也能复算。交集长度由各命令真实起止时间计算，不能用相邻的文件时间戳替代。

| 调用与返回行 | 中间的命令行 | 三者共同重叠 ms |
| --- | --- | ---: |
| 38 → 44 | 41–43 | 3,127 |
| 48 → 53 | 50–52 | 1,311 |
| 73 → 78 | 75–77 | 1,027 |
| 96 → 101 | 98–100 | 617 |
| 112 → 117 | 114–116 | 789 |

再观察第 32–35 行的子线程派发。第 57 行出现子代理完成记录，第 68 行再次交互，第 119 行又出现完成记录。三处共享同一个匿名 `peer`，说明按完成通知数量统计独立子线程会把一个算成两个。

## 5. 可以继续验证的三个问题

1. 先遮住 `started_at_ms`，仅以完成顺序推断并发，再和 C1 实际区间对照。哪些结论必须撤回？
2. 从 [T1](threads.md) 同时取父文件完成和子文件里的中止，调换文件导入顺序。只凭轮次 ID 合并会发生什么？再用继承边界检查。
3. 取 [K1](context.md) 的响应和快照。先按所有行累加，再区分单次、累计和压缩后的快照。哪个数字描述响应消耗，哪个描述下一步可用的历史规模？

这些问题可以完全离线复核。现有材料还无法还原精确的网络请求重试次数、未持久化的工具参数、内部推理过程，或证明某个命令覆盖了某个版本的代码。
