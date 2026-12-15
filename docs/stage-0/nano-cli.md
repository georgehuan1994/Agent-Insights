# Nano CLI · 三条落盘事件中的 26 次工具调用

[Stage 0 总览](README.md) · [Claude Code 的乱序返回案例](claude-code.md)

**只看 JSONL 顶层会漏掉全部工具调用。** 本机会话把完整的消息序列放在轮次结束事件中。按调用 ID 可配对 26/26 个结果，按数组下标只能配对 16/26 个。第 5 批恰好有一次工具失败，下标配对会把错误归到另一个请求。

## 样本和证据边界

2026-12-14 在 Windows 上只读检查默认状态目录。以下样本编号仅在本文内有效。未复制原始记录、输入、搜索词、返回正文、工作区路径或真实会话标识。

| 产物 | 本机实测 | 用途 |
| --- | --- | --- |
| `%USERPROFILE%\.nano-cli-agent\state\<sessionId>\events.jsonl` | 1 个会话 N1，161,252 字节，3/3 行 JSON 可解析，末尾有换行 | 会话、轮次和历史消息的主证据 |
| `<启动目录>\.nano-cli-agent-history.jsonl` | 在 N1 对应的执行目录中有 2 行 JSON 字符串，1 行与该轮输入相等 | 仅供输入回查。无时间和会话键，不能据此推断另外一轮对话 |

N1 的创建日期是 2026-12-11（北京时间）。它来自用户默认状态目录，执行根与本地 Nano 源码仓库一致，输入在该目录的历史中也有匹配。按本机实际留存会话计入，无法据此确认由哪位操作者发起。统计排除验收文档、测试夹具和临时状态目录。未启动 Nano、请求网关或重放任何操作。

**版本按行判断。** N1 的三条记录依次为 `v1 → v1 → v2`。本机没有采到 v6 自然会话。旧源码快照 `4d174f1` 的 `src/agent/sessions/events.ts` 和 `store.ts` 表明，当时带 `budget` 的终态会启用 v2，之后沿用 v2。这与 N1 相符，单凭文件不能锁定当时的可执行文件版本。当前源码快照 `0acf73f` 只接纳 v6。研究中的旧样本单独只读解析，不能直接交给当前客户端恢复。

## 从文件到调用

每行外层都含 `version`、`sessionId`、`seq`、`at`、`data`。以会话创建为时间零点，`at` 是 UTC 时间，表中已换算为相对毫秒。

| seq | 相对时间 | 版本 | data.type | 此条可核实的字段 |
| --- | ---: | --- | --- | --- |
| 1 | +0 ms | v1 | `session.created` | `workspace` 含 `executionRoot`、`gitRoot`、`branch`、`head`，仅表示创建时的工作区 |
| 2 | +4 ms | v1 | `turn.started` | `turnId`、`prompt` |
| 3 | +34,941 ms | v2 | `turn.finished` | `turnId`、`status`、`text`、`history`、`usage`、`budget` |

- 3/3 行的 `sessionId` 与上级目录同名，`seq` 连续。1/1 轮的开始与结束可用 `(sessionId, turnId)` 关联。
- `history` 含 `serial`、`turn`、`entries`、`checkpoint`。28/28 个 `entry.turn` 均等于 `history.turn`。这个数字是历史轮次序号，外层 `turnId` 是另一种标识，二者通过所属终态关联。
- 每个 `entry` 含 `id`、`turn`、`message` 和 `items`。`message.content` 可能是字符串或分段数组。`items` 共 54 条，含 2 条普通文本、26 条工具声明、26 条工具结果。52/52 个工具分段的调用 ID 和工具名均能与同条目中的归档项对应。两份表示只计一次。
- 28/28 个 `entry.id` 与本条首个 `item.id` 相同。若将条目和归档项放入同一张表，键中要包含实体类型，避免覆盖。归档项的 `id` 与关联工具的 `toolCallId` 也应分开。
- 分别展开 `assistant` 的 `tool-call` 和 `tool` 的 `tool-result`。在 N1 轮内两侧各有 26 个不同的 `toolCallId`，一一匹配且 `toolName` 一致。遇到缺失或重复 ID 时保留原始位置并标记歧义，不强行就近匹配。

## N1 的真实执行链

以下条目与批次均从 1 编号。一个“批次”按一条含调用声明的 assistant 消息及对应 tool 消息划分，只表示消息分组。

| 条目 | 调用与结果 |
| --- | --- |
| 1 | user 消息与 `turn.started.prompt` 相等 |
| 2–3 | 第 1 批声明 `getCurrentDateTime` 和 `webSearch`，两项都返回成功 |
| 4–9 | 第 2–4 批，每批两次 `webSearch`，6/6 成功 |
| 10–11 | 第 5 批先声明 A、B 两次搜索。结果依次为 **B 失败、A 成功** |
| 12–27 | 第 6–13 批继续搜索，16/16 成功 |
| 28 | assistant 最后一段文本与 `turn.finished.text` 相等，轮次状态为 `completed` |

第 5、7、9、12、13 批的返回数组相对声明数组逆序。5/13 个批次各有两项错位，按位置配对会错 10 项。第 5 批的错误分段是 `output.type = error-text`，其归档项为 `status = error`。**能证明结果顺序不同，不能由此认定两个调用并行执行，或 B 在物理时间上先完成。** 这 28 条消息和 54 个归档项都没有独立起止时间。

调用按名称汇总为 1 次时间查询和 25 次网页搜索。25 个 `input.query` 字符串均不相同，其中 24 次返回含 `results` 的 JSON，1 次返回错误。由此可知单项错误没有终止本轮，不能判定后续搜索是在重试该错误，也不能从 25 次搜索推导实际 HTTP 请求数、内容相关性或答案质量。

### 用量与时长核对

| 字段 | N1 数值 | 解读 |
| --- | ---: | --- |
| `budget.activeMs` | 34,937 | 与轮次起止的毫秒差相等，不能均摊给各个工具 |
| `budget.approvalWaitMs` | 0 | 该轮没有计入审批等待时间 |
| `budget.requests` | 14 | 与 13 条调用声明消息加 1 条最终回复数量一致。旧版按 SDK 主模型和摘要请求记账，底层重试不单列 |
| `usage.inputTokens`、`outputTokens` | 212,952 / 6,318 | 累计相加为 `totalTokens = 219,270` |
| `usage.contextTokens` | 29,257 | 在旧版 `runAgent.ts` 中取最后一步的 `stepUsage.totalTokens`，不能用作上下文窗口容量 |

N1 的 `history.checkpoint.through` 为 0，摘要为空，54/54 个归档项均为 `truncated = false`。这些字段说明本次归档没有标注摘要覆盖或采集截断，无法证明每一步发给模型的输入都完整包含归档正文。旧版计数口径可在 `4d174f1` 的 `src/agent/runAgent.ts` 和 `src/agent/turnBudget.ts` 核对。

## 现行 v6 的关联规则待实测

下表是对本机 Nano 源码快照 `0acf73f` 的静态核对，**v6 实测分母为 0**。以下规则不回填 N1 缺失的事件。

| 关系 | v6 源码约束 | 复查位置（相对 Nano 仓库） |
| --- | --- | --- |
| 逻辑步骤与发送尝试 | `turn.finished.attempts[]` 可按 `stepId` 聚合，同一步的各次发送由 `attemptId` 区分。`kind` 区分主模型、摘要和搜索等请求 | `src/agent/modelRequests.ts` |
| 模型声明与工具结算 | 会话内的 `callKey` 采用 `turnId + stepId + index`，再核对 `attemptId` 和 `toolCallId`。部分工具由 `operation.started` 绑定执行收据，不能要求每条 `tool.started` 都有单独的 `tool.finished` | `src/agent/sessions/timeline.ts`、`events.ts` |
| 操作与后台作业 | `operation.started`、`operation.finished`、`job.finished` 按原始轮次和 `operationId` 关联。允许晚到，交回运行中作业不能视为退出成功 | `src/agent/sessions/events.ts` |
| 验证与失效 | `check.started` 与 `check.finished` 记录前后工作区版本。还需匹配执行收据，核查是否出现 `check.invalidated`。手工复验可通过 `rerunOf` 回链 | `src/agent/sessions/events.ts`、`checkLedger.ts` |

后续用隔离工作区采集一轮 v6 对照材料，先运行检查，再从编辑器修改被检查文件并手动复验。分别记录操作 ID、版本和失效事件，验证解析器能否区分“曾通过”“已失效”和“复验通过”。受控实验与自然会话分开统计。

## 复查 N1 的逆序现象

用本机 Python 3 标准库运行下段代码。文件大小仅作本次样本筛选条件，记录有变化时需要重新核对，不能推广为格式判断。匹配时仅输出 `26 16 [5, 7, 9, 12, 13]`，依次表示按 ID 和名称匹配数、按位置匹配数及逆序批次。没有输出表示未找到符合条件的样本。

```python
import json
from pathlib import Path

state = Path.home() / ".nano-cli-agent" / "state"
for path in state.glob("*/events.jsonl"):
    if path.stat().st_size != 161252:
        continue
    rows = [json.loads(line) for line in path.read_bytes().splitlines()]
    if [r["version"] for r in rows] != [1, 1, 2]:
        continue
    assert [r["seq"] for r in rows] == [1, 2, 3]
    assert all(r["sessionId"] == path.parent.name for r in rows)
    assert rows[1]["data"]["turnId"] == rows[2]["data"]["turnId"]
    entries = rows[2]["data"]["history"]["entries"]
    assert len(entries) == 28
    matched = positional = 0
    swapped = []
    for batch in range(1, 14):
        calls = entries[2 * batch - 1]["message"]["content"]
        results = entries[2 * batch]["message"]["content"]
        assert len(calls) == len(results) == 2
        assert all(x["type"] == "tool-call" for x in calls)
        assert all(x["type"] == "tool-result" for x in results)
        a = [(x["toolCallId"], x["toolName"]) for x in calls]
        b = [(x["toolCallId"], x["toolName"]) for x in results]
        assert len(set(a)) == len(set(b)) == 2
        matched += len(set(a) & set(b))
        positional += sum(x == y for x, y in zip(a, b))
        if a == b[::-1]:
            swapped.append(batch)
    print(matched, positional, swapped)
```
