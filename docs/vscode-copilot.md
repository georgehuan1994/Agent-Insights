# VS Code Copilot 会话数据与解析

> 本文介绍 VS Code `Local` 聊天的文件格式。Agent Insights 通过内置的 `copilot` 插件读取这些文件。数据根配置和 Copilot CLI 共用的 SDK 日志请参阅 [GitHub Copilot 会话解析](copilot.md)。

## 第一章　GitHub Copilot 概述

### 编程助手

GitHub Copilot 是一套帮助开发者编写、理解和修改程序的工具。在 Visual Studio Code（简称 VS Code）中，开发者编写函数时可以得到补全建议，选中一段代码后可以请 Copilot 解释，还可以把需要反复查找、修改和验证的工作交给智能体（Agent）。

一家网上书店规定，订单满 100 元免运费，其余订单收取 8 元运费。一位顾客发现，购买一本 100 元的书时，结算页面显示的应付金额是 108 元。开发者在编辑器中打开书店项目，找到 `src/price.ts` 中的计算函数。为便于逐笔复算，这里以整元计价。

```typescript
export function shippingFee(subtotal: number): number {
    return subtotal > 100 ? 0 : 8;
}
```

把三笔相邻的订单代入这个函数，就能把一条业务规则变成可以验证的预期值。

| 商品合计 | 规则规定的运费 | 函数返回值 | 结算页应收 |
| ---: | ---: | ---: | ---: |
| 99 元 | 8 元 | 8 元 | 107 元 |
| 100 元 | 0 元 | 8 元 | 100 元 |
| 101 元 | 0 元 | 0 元 | 101 元 |

比较运算符 `>` 把恰好等于 100 的订单划入收费一侧。开发者可以直接在编辑器中把它改为 `>=`，也可以在聊天输入框中提交一项任务。

> 修复满 100 元免运费的边界，补充测试并运行验证。

在这次工作中，开发者关心三个事实。智能体读到的原始条件是 `> 100`，修改后的条件是 `>= 100`，测试程序实际检验了金额等于 100 的情形。第一个事实可以从文件读取结果或修改前的内容得到证实，第二个可以从文件差异中得到证实，第三个还需要测试用例和运行结果。智能体最后写下的总结可以指引我们寻找这些材料。

### 从补全到智能体

**代码补全**发生在编辑的位置。编辑器根据光标附近的代码给出建议，开发者决定采纳多少内容。**聊天**把交流组织为可以继续的对话。开发者可以先讨论运费，再用「把刚才的三个金额写成测试」接着工作。理解第二句话需要借助第一轮的内容。

**智能体**可以根据目标选择下一步操作。它先查找运费函数，发现仓库中已有测试文件，便可能先写一条会失败的测试。一次运行返回失败后，它读到实际值 8 和预期值 0，再修改条件并重新运行。工具每次返回的结果都可能改变接下来的决定。VS Code 的[产品概览](https://code.visualstudio.com/docs/agents/overview)介绍了这些交互方式。

补全建议、聊天请求和工具调用的保存方式各有用途。用聊天历史统计一天的工作量时，只能统计历史中保留下来的内容。一个开发者完全可以采纳数十次补全，又只发送一条聊天请求。那条请求还可能带来几十次工具操作。

### 发展历程

2021 年 6 月，GitHub [发布 Copilot 技术预览](https://github.blog/news-insights/product-news/introducing-github-copilot-ai-pair-programmer/)。当时的典型场景是根据已有代码和自然语言注释生成下一行或一整个函数。2023 年 3 月公布的 [Copilot X](https://github.blog/news-insights/product-news/github-copilot-x-the-ai-powered-developer-experience/) 把聊天带进开发环境。正在编辑的文件、选区和报错信息从此也可以成为对话的材料。

VS Code 随后的几次演进扩展了会话中需要保存的内容。按发布版本阅读这段历史，有助于理解新旧文件之间的结构差异。

| 时期 | 产品变化 | 阅读历史时值得留意的内容 |
| --- | --- | --- |
| 2024 年，[VS Code 1.95](https://code.visualstudio.com/updates/v1_95) | Copilot Edits 可以围绕一项要求同时处理多个文件 | 对话正文之外，还有成组的文件变更 |
| 2025 年初，[Agent 模式预览](https://code.visualstudio.com/blogs/2025/02/24/introducing-copilot-agent-mode)及 [1.99 稳定版](https://code.visualstudio.com/updates/v1_99) | 智能体能够选择工具、执行命令并根据结果继续工作 | 一次提问可以引出多轮模型调用 |
| 2025 年，[1.103](https://code.visualstudio.com/updates/v1_103) | 聊天检查点支持回到先前的文件状态 | 阅读修改过程还需考虑恢复操作 |
| 2025 年，[1.106](https://code.visualstudio.com/updates/v1_106) 和 [1.107](https://code.visualstudio.com/updates/v1_107) | 会话视图逐步整合多种智能体的工作，子代理开始参与任务 | 在同一列表中看见的任务可能由不同程序负责 |
| 2026 年，[1.116](https://code.visualstudio.com/updates/v1_116) | Copilot Chat 随 VS Code 一起提供 | 调查时既要记录编辑器版本，也要记录随附扩展版本 |
| 2026 年 8 月，[独立智能体宿主](https://code.visualstudio.com/blogs/2026/08/26/agent-host-architecture) | VS Code 介绍了 Agent Host 和连接客户端与宿主的协议 | 同一个宿主管理的任务可以出现在不同客户端 |

这些日期说明用户在相应版本中能接触到的功能。某个字段首次写入磁盘的版本，需要另行查看保存该字段的代码和旧文件。用功能发布日期给单份历史文件断代，容易忽略预览、分批启用和旧数据迁移的影响。

### 观察范围

本书研究 VS Code 桌面版工作台保存的本地聊天会话，重点是由 GitHub Copilot 处理的智能体请求。工作台（Workbench）是负责窗口、编辑器、聊天视图和工作区状态的那部分 VS Code。书中所说的「会话文件」主要指工作台 `chatSessions` 目录及空窗口对应目录里的记录。

有两个容易混淆的用法。日常说「在本机运行」描述的是程序运行的地点。VS Code 选项中的 **Local** 是一套特定的智能体运行机制。新版的 **Copilot** 选项同样可以在本机执行任务，它由独立的 Agent Host 承载。截至 2026 年 12 月，[官方运行方式说明](https://code.visualstudio.com/docs/agents/run/agent-harnesses)已将 Local 标为弃用，并计划于 2027 年 2 月移除该选项。旧会话仍有独立的研究价值。阅读新会话时，应先识别它所属的运行机制，再决定能否应用同一套文件规则。

本书采用 [VS Code 1.148.0](https://code.visualstudio.com/updates/v1_148) 和 GitHub Copilot Chat 0.76.0 作为阅读源码的基准。VS Code 源码固定在提交 [`661626d`](https://github.com/microsoft/vscode/tree/661626d0e72f97806550790a98fb87116c9db825)。书中使用三种材料。

- **源码**给出这个版本会写入哪些字段，读取时怎样解释它们。文中节选保留原有名称，教学用的缩写和改写另行标明。
- **实测统计**来自 2026 年 12 月 18 日在一台 Windows 电脑上检查的 193 份会话文件。保留下来的请求时间覆盖北京时间 2026 年 9 月 30 日至 12 月 16 日。这批文件可以跨越多次升级，不能全部归为同一个写入版本。
- **书店示例**使用合成的路径、标识、文本、代码和数值。目录层次和字段之间的关系取自源码与实测文件。为解释某个局部而删去字段的片段只供阅读，末章另有可完整运行的练习。

## 第二章　VS Code 与 Copilot

### 编辑器与扩展

在书店项目里，开发者在窗口左侧看到文件树，中间打开 `price.ts`，右侧是聊天视图。编辑器知道正在看的文件和选区，工作台管理当前打开的聊天，扩展（Extension）可以向工作台提供处理聊天请求的能力。VS Code 还为扩展提供一个运行环境，称为扩展宿主（Extension Host）。

以 Local 会话为例，工作台接收输入，把请求交给相应的聊天参与者处理。Copilot Chat 扩展可以提供这样的参与者。处理过程中，工作台陆续收到文字、引用、工具进度等内容，把它们组织成响应，并在适当的时候保存会话状态。关掉窗口再打开时，工作台用保存的状态重建对话。在磁盘上读到一次测试命令，通常只需把过去的结果显示出来，无需重新执行命令。

在这个过程中，工作台和扩展都可以保存数据。工作台需要知道怎样重新显示一段回复，扩展还可能知道为得到这段回复发起过哪些模型调用。二者交汇在同一个请求中。例如，`response` 中可以有一项「读取价格文件」的展示内容，`result.metadata` 里又能看到某次模型调用提出的读取要求。把这两处分别算作一次读文件会造成重复。

### 智能体与模型

语言模型（Language Model）接收一批输入，生成文本或结构化的操作建议。智能体运行机制（Agent Harness）负责把模型接到开发环境中。它组织上下文，提供工具清单，安排执行，把执行结果送回模型，并决定何时结束这项工作。承载这套机制的进程称为宿主（Host）。模型名称、运行机制和宿主分别描述三个不同的对象。

在书店示例中，运行机制将文件内容交给模型，模型提出把 `>` 改为 `>=`。要使磁盘上的程序发生变化，还需要编辑工具找到目标文件，匹配原来的代码并写入修改。模型给出了正确的替换文字，编辑工具也可能因为文件已被别人修改而无法应用它。

聊天参与者（Chat Participant）是工作台中负责接收和处理请求的组件。模式（Mode）描述这次交互采用的工作方式。一次请求还可以记录所选的模型。以下是从书店请求中摘取的三个字段。`example-model` 代指示例选择，另外两个字符串取自样本中实际出现的值。

```json
{
  "agent": { "id": "github.copilot.editsAgent" },
  "modeInfo": { "kind": "agent" },
  "modelId": "example-model"
}
```

`agent.id` 中的 `editsAgent` 容易让人联想到早期的 Edits 功能。这里配套保存的 `modeInfo.kind` 明确为 `agent`。样本还原得到的 557 个请求都具有这组参与者标识和模式。这个观察支持对这批数据的归类。它没有覆盖所有可能的参与者，解析其他文件时应保留遇到的新值。

### 上下文

上下文（Context）是模型本次处理任务时能使用的材料。开发者只输入「把临界值补上」，模型仍可能正确定位 `shippingFee`，因为输入里还有先前关于免运费的讨论、当前选区以及工具读回的测试文件。

可以把这些材料沿着一项工作的进展分开。发送之前，输入框里有草稿和附件。发送之时，工作台把文字和引用组织成请求。工作之中，搜索结果、源码片段和测试输出继续加入。对话变长以后，运行机制可以用一段摘要代替较早的详细材料。VS Code 的[上下文说明](https://code.visualstudio.com/docs/chat/copilot-chat-context)介绍了显式添加材料和自动收集材料的方式。

保存在输入框中的路径说明当时选过一个文件。工具成功返回的文本能进一步说明工具取得了哪一段内容。要确定某一次模型调用实际收到的完整输入，还需要那一次调用的记录。单独把聊天窗口里能看到的所有段落连起来，无法还原每次调用的上下文。

### 工具与权限

工具（Tool）是智能体可调用的一项能力。读文件需要路径和范围，应用补丁需要待修改的内容，运行命令需要命令文本和执行目录。一次具体调用还会分配调用标识，用来区分同一工具的多次使用。

下图给出书店任务的一种执行顺序。每条从模型返回的操作要求都要经过运行机制，图中把多次权限检查简化为一次可见的确认。

```mermaid
sequenceDiagram
    participant U as 开发者
    participant W as VS Code 工作台
    participant A as Copilot 智能体
    participant M as 模型
    participant T as 文件与终端工具
    U->>W: 提交免运费修复任务
    W->>A: 转交请求与附件
    A->>M: 提供任务和工具清单
    M-->>A: 提出读取价格函数和已有测试
    A->>T: 读取 src/price.ts 和测试文件
    T-->>A: 返回大于 100 的判断和已有用例
    A->>M: 交回函数和已有测试
    M-->>A: 提出运行边界测试
    A->>T: 测试满 100 元的订单
    T-->>A: 预期 0 元，实际 8 元
    A->>M: 交回失败结果
    M-->>A: 提出修改条件并补充测试
    A->>T: 应用补丁
    T-->>A: 返回修改结果
    A->>W: 申请重新运行测试
    W->>U: 展示命令
    U-->>W: 允许本次执行
    W-->>A: 返回确认结果
    A->>T: 执行测试
    T-->>A: 返回输出和退出码
    A->>M: 交回验证结果
    M-->>A: 生成总结
    A-->>W: 完成响应
```

权限设置决定哪些操作可以自动执行，哪些操作需要人来决定。已获允许的命令仍可能启动失败，启动成功的测试程序又可能以失败退出。阅读一条记录时，先分清操作要求、许可决定和实际执行结果。书店测试的结论还需要结合具体断言，即使退出码为零，也应确认测试确实覆盖了金额 100。

### 运行中的状态

输入框可以在回答生成期间继续使用。假设开发者在等待测试时输入「再看一下优惠券」，但尚未发送。此时会话里同时有一个正在处理的请求和一段新草稿。若开发者把第二项工作放入队列，又会出现待处理请求。三个状态都有机会写入同一份会话文件。

工作台关心的是恢复时应当把哪些内容放回输入框、排队区和对话区。于是文件里会出现大量更新同一位置的记录。一次保存可以合并多次界面变化，一次保存也可以写下多条记录。从磁盘开始阅读时，首先要认识这些变化共同作用的对象。

## 第三章　工作区与会话

### 工作区

工作区（Workspace）是窗口中一组项目资源及相关设置的组织单位。直接打开 `D:\Projects\bookshop`，书店文件夹就构成一个工作区。开发者也可以在工作区配置文件中同时列出书店和配送服务两个目录。这样打开的窗口仍能编辑同一个 `price.ts`，但拥有另一份工作区状态。

工作目录（Working Directory）是某项操作确定相对路径时采用的基准目录。在书店根目录执行测试和在 `tests` 子目录执行测试，`./price.test.ts` 指向的文件可能不同。多根工作区的名称尤其不能直接替代命令的工作目录。还原工具行为时，应优先保留工具自己记录的目录。

### 会话

在 VS Code 的本地聊天模型中，会话（Session）是一次可以保存、关闭和重新打开的连续交流。它有自己的标识、创建时间和一组按顺序组织的请求。开发者今天修复运费，明天在原对话里继续讨论小数金额，两个请求可以属于同一会话。另开一个同名对话会得到新的身份。

新版 VS Code 的[会话与对话说明](https://code.visualstudio.com/docs/agents/concepts/sessions)还区分了任务和任务里的对话（Chat）。支持多对话的运行机制可以在同一会话下组织几段交流，它们可以共享工作区，分别保留自己的历史。接下来先研究一份工作台本地聊天对象及其请求数组。遇到一个任务包含多段对话的情况，再分别识别它们的归属。

书中用下面这组值表示书店项目。工作区标识和会话标识均为便于核对而指定的教学值。

| 对象 | 例值 | 适用范围 |
| --- | --- | --- |
| 工作区标识 | `0123456789abcdef0123456789abcdef` | 定位这组工作区状态 |
| 本地会话标识 | `11111111-1111-4111-8111-111111111111` | 在本地存储中联系列表、正文和编辑记录 |
| 会话标题 | 修复满额免运费的边界 | 供人辨认，允许重名和修改 |
| 请求标识 | `request-01` | 识别本次修复要求以及与之关联的编辑 |
| 工具调用标识 | `call_read_01` | 识别本次读取，区别于再次读取同一文件 |

如果需要合并两个数据目录的调查结果，应保留来源目录和工作区标识。完整复制出来的两个目录可能含有相同的会话标识，两个副本后来的更新也可能已经不同。

### 会话资源

工作台使用统一资源标识符（Uniform Resource Identifier，简称 URI）引用会话。URI 可以指出资源所属的类别，还可以携带定位该资源所需的路径。书店会话在工作台中的一种写法如下。

```text
vscode-chat-session://local/MTExMTExMTEtMTExMS00MTExLTgxMTEtMTExMTExMTExMTEx
```

把这段字符串从左向右分开，`vscode-chat-session` 是协议名（scheme），`local` 是授权机构部分（authority），在这里标明会话类型。最后一个斜杠后面只有一段路径。它是会话标识经过编码后的结果。

[`LocalChatSessionUri.forSession`](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatUri.ts#L19-L59) 把标识转为 UTF-8 字节，再用 [`encodeBase64`](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/base/common/buffer.ts#L499) 生成适合放入 URL 的 Base64 字符串，省去末尾填充。下面两行摘自该构造函数。

```typescript
const encodedId = encodeBase64(VSBuffer.wrap(new TextEncoder().encode(sessionId)), false, true);
return URI.from({ scheme, authority: localChatSessionType, path: '/' + encodedId });
```

读者可以在 Python 3 中完成一次往返。用于解码的填充字符数由字符串长度决定。书店标识的字节数恰好是 3 的倍数，所以这一次无需补齐。

```python
import base64
from urllib.parse import urlsplit

session_id = "11111111-1111-4111-8111-111111111111"
part = base64.urlsafe_b64encode(session_id.encode("utf-8")).decode("ascii").rstrip("=")
resource = urlsplit("vscode-chat-session://local/" + part)
assert (resource.scheme, resource.netloc) == ("vscode-chat-session", "local")
_, encoded = resource.path.split("/")
decoded = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
assert decoded.decode("utf-8") == session_id
print(resource.geturl())
```

编码可以逆转，不能用来隐藏真实标识。公开教学材料时，需要同时替换标识和由它生成的 URI。源码中的 `getNewSessionUri` 还可以构造形如 `chat-123456` 的临时标识。只接受标准 UUID 的程序会漏掉这类资源。

[`chatSessionResourceToId`](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatUri.ts#L67-L85) 对可识别的本地资源取出解码后的标识，对其他资源保留 URI 字符串。两种结果不能任意拼进文件路径。源码在取得本地存储资源时还会检查目标文件的父目录，保证它是指定目录的直接子项。调查现有文件时可先枚举目录，再拿文件主名与标识对照。

### 请求与响应

请求（Request）表示交给聊天系统处理的一次输入。响应（Response）表示针对这次输入逐步形成的输出。在本地会话对象中，二者保存在同一个请求条目里。以下两组字段分别摘自 [`IExportableChatData`](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L2370-L2374) 和 [`ISerializableChatRequestData`](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L2239-L2259)。为便于阅读，这里摘除继承关系及无关成员。

```typescript
interface IExportableChatData {
    requests: ISerializableChatRequestData[];
}

interface ISerializableChatRequestData {
    requestId: string;
    message: string | IParsedChatRequest;
    response: ReadonlyArray<SerializedChatResponsePart> | undefined;
}
```

方括号 `[]` 表示数组。会话里的 `requests` 是请求数组，一个请求里的 `response` 又是响应片段数组。竖线 `|` 表示类型可以取其中一种形式。旧记录中的 `message` 可以直接是一段文字，较新的记录通常保留解析后的结构。响应还没产生时，`response` 可能没有值。这样的请求仍然占据一个位置。

```text
书店会话
└── requests
    ├── [0] request-01　修复运费边界
    │   ├── message　开发者的要求
    │   └── response
    │       ├── [0] 说明检查计划
    │       ├── [1] 读取价格函数
    │       └── [2] 说明发现的条件
    └── [1] request-02　检查小数金额
        └── message　下一项要求
```

上图是为了说明位置关系而截取的对象树。数组下标从 0 开始，所以 `requests[0].response[1]` 指向第一次修复要求中的第二个片段。这个位置可能在下一次保存时被改写。`request-01` 和 `call_read_01` 则有助于跨越位置变化追踪同一次工作。

### 轮次与计数

「一轮」在几种资料中有不同的计数单位。用户提交一次修复要求，聊天界面可以显示一问一答。为了完成这一问，模型先要求读取文件，收到结果后再要求修改，看到测试结果后写出总结。把这些模型往返都称作用户轮次，会多算提问次数。

| 计数对象 | 观察单位 | 书店实例 |
| --- | --- | --- |
| 保存记录 | 文件中一条完整的写入指令 | 把某个请求的状态更新为完成 |
| 请求条目 | 还原后 `requests` 中的一个位置 | 修复运费边界 |
| 响应片段 | 该请求 `response` 中的一个元素 | 一段说明或一张工具卡片 |
| 模型调用 | 一次向模型发送输入并接收输出的过程 | 根据测试失败结果决定修改 |
| 工具调用 | 一次具体操作及其标识 | 两次运行相同命令仍可有两个调用标识 |

后面会看到，系统也能发起请求，部分条目可以在界面上隐藏，部分工具由子代理执行。描述统计结果时，首先报告直接数到的对象，再说明筛选条件。现在可以从最外层的工作区开始，在磁盘上找到这棵对象树。

## 第四章　本地数据目录

### 用户数据目录

在 VS Code 中，书店项目的源代码和关于这份源代码的讨论通常保存在两个地方。打开 `D:\Projects\bookshop`，可以在 `src\price.ts` 中读到运费计算函数。关闭窗口后重新打开同一个文件夹，聊天视图还能列出上次关于运费的讨论。这份列表所需的标题、打开会话时加载的问答，以及比较修改前后文件所需的内容，都有各自的存放位置。

下面的目录规则取自 VS Code 桌面稳定版 1.148.0 的工作台。即使同一台机器还装有其他版本的扩展，查找工作台记录时也应从当时运行的 VS Code 实例入手。

在常规安装中，VS Code 将用户数据放在操作系统为应用分配的位置。下面列出默认稳定版常见的 `User` 目录，`~` 表示当前用户的主目录。

| 系统 | 常见位置 |
| --- | --- |
| Windows | `%APPDATA%\Code\User` |
| macOS | `~/Library/Application Support/Code/User` |
| Linux | `~/.config/Code/User` |

在示例电脑上，`%APPDATA%` 展开为 `C:\Users\demo\AppData\Roaming`。因此，本章后面所说的 `User` 目录是 `C:\Users\demo\AppData\Roaming\Code\User`。这里的 `demo` 是合成用户名。项目所在的 D 盘与用户数据所在的 C 盘可以不同。

启动方式会影响路径。通过[命令行选项](https://code.visualstudio.com/docs/configure/command-line)指定 `--user-data-dir` 时，应先找到该参数选定的用户数据根目录，再查看其中的 `User`。采用[便携模式](https://code.visualstudio.com/docs/editor/portable)时，用户数据可以随应用存放。两个实例即使打开同一份源代码，只要使用的用户数据根目录不同，就可能分别保留一组会话。把根目录记入观察笔记，能避免在错误的实例中寻找历史。

### 工作区

两个窗口都可以编辑 `D:\Projects\bookshop\src\price.ts`，其中一个直接打开书店目录，另一个打开同时包含书店和配送服务的工作区。这两个窗口拥有不同的工作区身份。

`User\workspaceStorage` 的直接子目录按工作区标识命名。进入其中一个子目录，先读 `workspace.json`。这个小文件记录工作区指向哪里。下面是直接打开书店文件夹时的合成示例。

```json
{
  "folder": "file:///d%3A/Projects/bookshop"
}
```

`folder` 的值采用统一资源标识符（URI）。开头的 `file` 表示文件系统资源，`%3A` 是冒号的百分号编码。解析 URI 后，盘符、目录分隔符和路径各段可以还原为 Windows 上的 `D:\Projects\bookshop`。涉及中文、空格和井号的路径也可能含有转义。先按 URI 解析，再按目标平台的规则读取文件路径，可以保留这些字符的含义。

打开保存好的工作区配置文件时，另一个存储目录中的描述可能如下。

```json
{
  "workspace": "file:///d%3A/Projects/retail.code-workspace"
}
```

这里的 `workspace` 指向配置文件。继续打开 `D:\Projects\retail.code-workspace`，才能看到它当时配置的根文件夹。下面保留了与定位书店有关的部分。

```json
{
  "folders": [
    { "path": "bookshop" },
    { "path": "delivery" }
  ]
}
```

两个相对路径从配置文件所在的 `D:\Projects` 起算。由此可以确认书店是这个工作区的成员。工作区配置也可以只列一个文件夹，因此 `workspace` 字段本身不能证明根文件夹的数量。配置文件后来还可能被移动或修改，今天读到的成员列表未必精确反映会话创建时的项目范围。

[工作区存储服务](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/platform/storage/electron-main/storageMain.ts#L424-L495)分别将文件夹 URI 和配置文件 URI 写入 `folder`、`workspace`。写入描述文件与创建存储目录是分开的步骤。遇到缺少描述文件的目录时，可以先保留目录键和观察到的内容，把项目归属标为待核实。聊天标题中出现一个项目名，只能说明讨论涉及这个名称。

### 工作区标识

在这次观察中，包含本地聊天文件的 22 个工作区目录都使用了 32 位十六进制名称。这串字符是工作区标识。下面统一用 `0123456789abcdef0123456789abcdef` 指代书店工作区。它是便于辨认的示例值，读者在自己的电脑上打开同名项目时会看到另一串字符。

[工作区标识的生成函数](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/platform/workspaces/node/workspaces.ts#L24-L81)区分了几种输入。保存为配置文件的工作区使用配置路径或 URI，非 Linux 平台还会做小写转换。直接打开本地文件夹时，计算会用到文件系统路径和平台提供的目录属性。Windows 通常使用截去小数部分的目录创建时间毫秒值，macOS 使用目录创建时间，Linux 使用 inode 号。直接打开远程文件夹则用完整的资源 URI。

这些输入经过 MD5 计算后得到固定长度的目录名。这里需要的是稳定的存储键。同一路径下的文件夹被删除后重新创建，相关目录属性可能已经改变。相反，在同一个工作区配置中增加一个根文件夹，配置文件的路径仍可保持原样。按项目名对路径字符串简单计算一次摘要，很难可靠地找回全部历史。已有 `workspace.json` 时，从描述文件反查通常更直接。

### 工作区目录实例

下面的树取自一个实际的单文件夹工作区。保留了目录层级、文件后缀和同名关系，用户名、工作区标识、会话标识和内容文件名均已替换。该工作区共有 12 份会话文件和 12 个编辑子目录。为看清对应关系，图中各选两项展开，省略号表示未展开的同级项。

```text
C:\Users\demo\AppData\Roaming\Code\User\
└── workspaceStorage\
    └── 0123456789abcdef0123456789abcdef\
        ├── workspace.json
        ├── state.vscdb
        ├── state.vscdb.backup
        ├── chatSessions\
        │   ├── 11111111-1111-4111-8111-111111111111.jsonl
        │   ├── 22222222-2222-4222-8222-222222222222.jsonl
        │   └── …
        └── chatEditingSessions\
            ├── 11111111-1111-4111-8111-111111111111\
            │   ├── state.json
            │   └── contents\
            │       ├── 642e51f
            │       └── 010e1aa
            ├── 33333333-3333-4333-8333-333333333333\
            │   ├── state.json
            │   └── contents\
            └── …
```

先看最外层。`workspace.json` 让这棵树与书店目录建立联系。`state.vscdb` 是 SQLite 数据库，里面有聊天索引，也有其他工作台状态。附近的 `state.vscdb.backup` 是数据库备份，可能反映较早的状态。统计当前会话时，把主库和备份相加会重复计算。

再看两组同级目录。`chatSessions` 保存可供工作台恢复的本地聊天内容。`chatEditingSessions` 保存编辑过程中使用的状态。示例中以 `11111111` 开头的文件和目录属于同一个本地会话。打开前者可以研究用户对免运费边界提出的要求，打开后者则可以继续追踪文件原文和修改结果。

`state.json` 描述编辑状态，其中的引用可以指向 `contents` 下按内容摘要命名的文件。[编辑状态存储器](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingSessionStorage.ts#L140-L220)写入内容时取摘要的前七个字符作为名称。两个这样的文件可以对应同一份 `src/price.ts` 的两个版本。它们的名称没有顺序含义，需要由状态中的引用来区分原文和现文。

两组目录虽然各有 12 项，实际只有 9 对同名。图中以 `22222222` 开头的会话文件找不到同名编辑目录，以 `33333333` 开头的编辑目录也找不到同名会话文件。当前版本会清理没有实质内容的编辑状态。另外，[编辑会话的键](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingOperations.ts#L117-L146)对本地会话使用会话标识，对其他来源的资源可使用 URI 的摘要。目录之间的对应关系应按键核实，不能依据文件数量或排序位置配对。

### 空窗口

VS Code 允许在没有打开文件夹和工作区配置的窗口中开始聊天。即使窗口中打开了一个独立的 `price.ts` 文件，也可能仍然满足这个条件。[会话存储器](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L68-L79)把这类窗口的本地聊天文件放在默认配置的全局存储目录中。下面展开本次观察到的三个空窗口会话文件，名称仍用合成值。

```text
C:\Users\demo\AppData\Roaming\Code\User\
└── globalStorage\
    ├── state.vscdb
    ├── state.vscdb.backup
    ├── github.copilot-chat\
    └── emptyWindowChatSessions\
        ├── 44444444-4444-4444-8444-444444444444.jsonl
        ├── 55555555-5555-4555-8555-555555555555.jsonl
        └── 66666666-6666-4666-8666-666666666666.jsonl
```

`github.copilot-chat` 和 `emptyWindowChatSessions` 是同级目录。前者供扩展使用，后者由工作台选择。空窗口说明创建或保存会话时窗口所处的工作区环境。它与会话内有没有请求属于两个独立维度。本次观察的三个空窗口索引项中，有一个已经有请求。

### 目录迁移

在空窗口中讨论一段代码，随后把窗口切换到保存好的工作区，存储位置可能发生变化。VS Code 的[工作区切换处理](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L105-L181)在收到进入工作区的通知后比较新旧存储根目录。两者不同且旧目录存在时，它尝试把旧目录直接包含的 `.json` 和 `.jsonl` 文件复制到目标位置，保留原件，遇到目标已有同名文件则跳过。这段逻辑只处理聊天文件，不能据此推断编辑目录也已完成同样的复制。

因此，两个目录中可能出现同名文件。最初的两个副本内容可能完全一致，后续写入又会使它们分开。查阅时应保留各自的用户数据根目录、工作区标识或空窗口范围、会话标识。把两份同名日志首尾相接会混入两个独立保存的状态。

另有一种[临时转交机制](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L228-L342)，使用默认配置全局存储中的 `transferredChatSessions` 暂存整份 JSON，并通过 `ChatSessionStore.transferIndex` 记录目标。这个版本按单文件夹目标查找转交记录，检查五分钟的有效期，读取后执行清理。示例目录中没有这一项。临时转交、工作区切换和日常历史各有用途，查阅常规历史时应先确定工作区范围。

### 样本范围

这次在同一套 Windows 用户数据中检查了 `workspaceStorage` 的 25 个直接子目录。其中 22 个有 `chatSessions`，按 `workspace.json` 分成 14 个文件夹入口和 8 个工作区配置入口。其余 3 个子目录也纳入了数据库检查，避免只从存在聊天文件的目录推算索引总量。

| 观察对象 | 数量 | 计数单位 |
| --- | ---: | --- |
| 工作区聊天文件 | 190 | 22 个工作区中的 `.jsonl` 文件 |
| 工作区编辑目录 | 226 | `chatEditingSessions` 的直接子目录 |
| 两者同名 | 177 | 同一工作区内文件主名与目录名相等的配对 |
| 空窗口聊天文件 | 3 | `emptyWindowChatSessions` 中的 `.jsonl` 文件 |

按这个口径，190 份工作区文件中有 13 份没有同名编辑目录，226 个编辑目录中有 49 个没有同名聊天文件。这里的数值描述一次磁盘观察，不能据此给这些差异指定统一的成因。要了解工作台为每个会话保留了哪些摘要，还需要打开对应范围的数据库。

## 第五章　会话索引

### 索引的用途

在书店工作区中重新打开聊天历史，读者首先看到的是一组标题。选中「修复满额免运费的边界」后，才需要阅读这次讨论中的每条请求和回复。前一个操作只需要少量摘要，后一个操作需要恢复一份具体的会话。VS Code 为两者分别保存了数据。

会话索引（Session Index）把一个存储范围中的会话键映射到元数据。元数据描述会话，例如标题、最近一次发出请求的时间、有没有待处理的编辑。索引为工作台查找和排列会话提供依据。聊天界面还可以从其他提供方取得历史，也可以过滤空项。因此，索引中的条目数、用户看到的历史条数和磁盘上的文件数应分别记录。

书店工作区使用 `workspaceStorage\0123456789abcdef0123456789abcdef\state.vscdb`，空窗口使用默认配置下的 `globalStorage\state.vscdb`。两个库中保存聊天索引的键名相同，都是 `chat.ChatSessionStore.index`。[索引读写代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L422-L453)根据窗口环境选择工作区范围或应用范围。这解释了把一条查询原样移到另一个库之后，得到的结果可能完全不同。

### 数据库与键值表

SQLite 可以把表、表中的数据和供查询使用的结构保存在一个数据库文件里。`state.vscdb` 的文件扩展名由 VS Code 取定，仍可用 SQLite 打开。观察已有记录时，可以关闭相应实例后使用数据库副本，或者用支持只读模式的 SQLite 客户端打开原库。工作台运行期间，数据库与目录里的会话文件可能在不同时间更新。

VS Code 的 [SQLite 存储实现](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/base/parts/storage/node/storage.ts#L334-L350)使用名为 `ItemTable` 的表，`key` 列保存名称，`value` 列保存对应的值。聊天索引在这张表中占一个键。若一个工作区有 13 个聊天索引项，按这个键筛选通常得到一行，13 个条目放在这一行的值中。

以下查询需要带有 JSON 函数的 SQLite。第一步只取值的实际存储类型、索引版本和条目集合的类型，不打印会话名或正文。

```sql
SELECT typeof(value) AS storage_class,
       json_extract(CAST(value AS TEXT), '$.version') AS index_version,
       json_type(CAST(value AS TEXT), '$.entries') AS entries_type
FROM ItemTable
WHERE key = 'chat.ChatSessionStore.index';
```

在上一章选出的单文件夹工作区中，结果如下。

| storage_class | index_version | entries_type |
| --- | ---: | --- |
| `text` | 1 | `object` |

表定义给 `value` 列声明的类型是 `BLOB`，本次查到的实际值以文本存储。`CAST` 把取到的值交给 JSON 函数按文本处理。`$.version` 从根对象取出 `version` 属性，`$.entries` 定位存放索引项的对象。这里的 `1` 表示索引结构版本。一个索引项指向的会话文件可以使用自己的版本号。

如果查询没有返回行，说明所选库中找不到这个键。如果返回了一行且 `entries` 是空对象，则该库中保留了一个没有条目的索引。两种情况都可能显示零条历史，但原始数据有区别。遇到 JSON 语法错误还应单独记录解析失败，避免把损坏的值统计为空索引。

### 索引结构

[会话索引类型](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L831-L859)在源码中定义了两层结构。下面摘录其定义。

```typescript
export type IChatSessionIndex = Record<string, IChatSessionEntryMetadata>;

interface IChatSessionIndexData {
	version: 1;
	entries: IChatSessionIndex;
}
```

`Record<string, IChatSessionEntryMetadata>` 表示用字符串查找会话元数据的映射。保存在 JSON 中时，每个字符串键都是 `entries` 的一个属性名。下面取书店案例的一项，省去同一工作区的其他会话。所有时间和内容都是合成示例。

```json
{
  "version": 1,
  "entries": {
    "11111111-1111-4111-8111-111111111111": {
      "sessionId": "11111111-1111-4111-8111-111111111111",
      "title": "修复满额免运费的边界",
      "lastMessageDate": 1797408010000,
      "timing": {
        "created": 1797408000000,
        "lastRequestStarted": 1797408010000,
        "lastRequestEnded": 1797408035000
      },
      "initialLocation": "panel",
      "hasPendingEdits": true,
      "isEmpty": false,
      "isExternal": false,
      "lastResponseState": 1,
      "permissionLevel": "default"
    }
  }
}
```

从 `entries` 向下读，第一串标识是查找用的键，下一层的 `sessionId` 是元数据自身携带的标识。对这个本地会话，两者相同。把这个键接上 `.jsonl`，可以在同一工作区的 `chatSessions` 下查找文件。标题可以修改，也可能与另一条会话重复，适合供人浏览。将摘要与文件配对时，应使用会话键。

### 标题与时间

工作台从正在使用的聊天模型生成摘要时，优先使用自定义标题，其次取模型提供的标题。没有可用标题时会使用本地化的新会话名称。因此，即使两个标题都是「新建聊天」，它们也可以对应不同的会话。反过来，索引中有完整标题，也不意味着正文中一定保存了 `customTitle`。

时间字段均以自 1970 年 1 月 1 日零时 UTC 起经过的毫秒数表示。将示例放在同一条时间线上，换算为 UTC 后可以看清三个动作的先后。

| 字段 | UTC 时间 | 示例中的含义 |
| --- | --- | --- |
| `timing.created` | 2026-12-16 08:00:00 | 创建聊天模型 |
| `timing.lastRequestStarted` | 2026-12-16 08:00:10 | 发出最近一条请求 |
| `lastMessageDate` | 2026-12-16 08:00:10 | 用于排列历史的时间 |
| `timing.lastRequestEnded` | 2026-12-16 08:00:35 | 本例中最后一次响应完成 |

这个例子中，从创建会话到发送请求经过 10 秒，从发送请求到回复完成经过 25 秒。[聊天模型的时间属性](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L3171-L3185)把最后一条请求的时间赋给 `lastMessageDate`，没有请求时则使用会话创建时间。按这个字段排序，比较的是最近一次发出请求的时刻。一个运行很久的任务可以较晚完成，却仍然排在稍后发出的另一项任务之后。

`lastRequestEnded` 在该版本优先取响应完成时间，缺少完成时间时还会尝试取响应自身的时间戳。因此，看到这个字段有值，还需要结合响应状态判断它代表哪一个时刻。没有响应时相关字段可以缺失。对早期缺少整组 `timing` 的记录，工作台读取索引时还会用 `lastMessageDate` 补出部分字段。用这些补值计算耗时会产生误导。

### 状态字段

书店条目的 `initialLocation` 为 `panel`，记录最初的聊天位置。`isEmpty` 为假，说明生成这份摘要时请求列表中已有内容。输入框里只有一段尚未发出的文字时，即使文字很长，请求列表依然可以为空。`hasPendingEdits` 反映生成摘要时编辑会话中有没有处于修改待处理状态的文件。用户已经接受修改，或者已经撤销修改，都可能看到这个值为假。

`lastResponseState` 使用数字。[响应状态枚举](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/chatService/chatService.ts#L1968-L1974)按声明顺序给出五种取值。

| 数值 | 名称 | 模型中的含义 |
| ---: | --- | --- |
| 0 | `Pending` | 响应进行中 |
| 1 | `Complete` | 响应完成 |
| 2 | `Cancelled` | 响应取消 |
| 3 | `Failed` | 响应失败 |
| 4 | `NeedsInput` | 等待输入 |

[生成索引摘要时](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L867-L894)，工作台把进行中和等待输入的状态转换成取消。没有最后一条响应时，它还可以使用完成作为默认值。这样一来，仅凭 `2` 无法确定用户按过停止按钮，仅凭 `1` 也无法确定已经得到一条有效答复。先检查 `isEmpty`，再到正文里查找请求和响应，才能还原具体情形。

`permissionLevel` 描述工具自动批准的权限级别。它不能证明某个工具已经运行。可选的 `stats` 可以包含文件数、增加行数和删除行数。编辑状态尚在初始化时，工作台可能沿用上一次的统计值。字段缺失与数值为零也应分开看待。

### 本地与外部会话

对于工作台管理的本地会话，工作台可以从资源 URI 中提取本地标识。对于其他提供方管理的会话，[索引键的选择逻辑](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L596-L604)会使用资源 URI 的字符串形式。`isExternal` 记录这种来源差别。外部提供方也可以运行在用户自己的电脑上，因此这个字段并不说明数据是否经过网络。

外部会话可以只在工作台的这个存储范围内留下摘要。为了在用户切换会话后恢复尚未发出的内容，摘要还可能带有 `inputState`。这个版本生成外部会话摘要时会把其中的附件列表置空，输入文字仍可能保留。分享一份原始索引也可能泄露草稿、项目名称和路径。只需要计数时，直接在数据库中汇总即可。

### 逐项计数

以下查询用 `json_each` 将 `entries` 对象的每一个属性展开为一行，再分别统计总条目、明确标记为外部的条目和明确标记为空的条目。同一项可以同时满足后两个条件。

```sql
WITH idx AS (
  SELECT CAST(value AS TEXT) AS payload
  FROM ItemTable
  WHERE key = 'chat.ChatSessionStore.index'
)
SELECT count(*) AS entries,
       count(*) FILTER (WHERE json_extract(e.value, '$.isExternal') = 1) AS external_count,
       count(*) FILTER (WHERE json_extract(e.value, '$.isEmpty') = 1) AS empty_count
FROM idx, json_each(idx.payload, '$.entries') AS e;
```

在两个实际数据库中分别执行这条查询，可以得到以下结果。

| 数据库范围 | entries | external_count | empty_count |
| --- | ---: | ---: | ---: |
| 单文件夹工作区实例 | 13 | 0 | 10 |
| 空窗口 | 3 | 0 | 2 |

单文件夹实例的 13 条索引中，有 12 个键找得到同名聊天文件。这 12 项里有 9 项标为空，3 项已有请求。还有一个标为空的本地索引项没有同名聊天文件。仅根据两列总数相减，只能知道相差一项。逐个键核对，才能得出缺少文件的是一个空项。

对全部工作区重复这个过程，每次只在各自的存储范围内配对。25 个工作区存储子目录中，22 个有非空索引，另有一个空索引和两个未找到该键的数据库。合并各范围的计数后得到下表。

| 记录范围 | 索引项 | 有同名聊天文件 | 无同名聊天文件 |
| --- | ---: | ---: | ---: |
| 工作区本地会话 | 193 | 190 | 3 |
| 工作区外部会话 | 2 | 0 | 2 |
| 空窗口本地会话 | 3 | 3 | 0 |

工作区的 195 条索引与 190 份聊天文件相差 5 项。这 5 项全部标为空，其中两个外部条目还带有 `inputState`。空窗口的 3 项单独计算。由此可以确认这批数据里的对应关系，但缺少文件的三个本地空项各自经历了哪些操作，现有摘要不足以确定。

### 索引与文件的配对

下面用 Python 3 的标准库在一个工作区内复现配对过程。程序的输入是含有 `state.vscdb` 和 `chatSessions` 的工作区存储目录。先在目录中取得实际文件的主名，再与索引键取交集。这样只需要读取已有的目录项，不必把来自索引的字符串拼成待打开的路径。

将这段程序另存为 `pair.py`。它以只读模式打开已有数据库，检查索引版本，只打印数量。文件主名相同的 `.json` 和 `.jsonl` 在这一步作为同一个候选，同时单列两种文件并存的数量。具体采用哪份正文，需要再看工作台的读取规则。

```python
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

root = Path(sys.argv[1]).resolve()
uri = (root / "state.vscdb").as_uri() + "?mode=ro"
with closing(sqlite3.connect(uri, uri=True)) as db:
    row = db.execute("SELECT value FROM ItemTable WHERE key = ?",
                     ("chat.ChatSessionStore.index",)).fetchone()
if row is None:
    raise SystemExit("没有聊天索引键")
index = json.loads(row[0])
if index.get("version") != 1 or not isinstance(index.get("entries"), dict):
    raise SystemExit("索引版本或结构不符")

entries = index["entries"]
folder = root / "chatSessions"
flat = {p.stem for p in folder.glob("*.json") if p.is_file()}
logs = {p.stem for p in folder.glob("*.jsonl") if p.is_file()}
files = flat | logs
external = {k for k, v in entries.items() if v.get("isExternal") is True}
local = set(entries) - external
missing = local - files
print("索引", len(entries), "外部", len(external), "本地同名", len(local & files))
print("本地未匹配", len(missing), "其中空项",
      sum(entries[k].get("isEmpty") is True for k in missing))
print("无本地索引的主名", len(files - local), "两种格式并存", len(flat & logs))
```

下面的 PowerShell 命令使用书店目录的教学值。在自己的电脑上练习时，应把最后一段换成通过 `workspace.json` 核实过的那一组字符。

```powershell
python pair.py "$env:APPDATA\Code\User\workspaceStorage\0123456789abcdef0123456789abcdef"
```

对前述单文件夹工作区执行，得到下面的计数。

```text
索引 13 外部 0 本地同名 12
本地未匹配 1 其中空项 1
无本地索引的主名 0 两种格式并存 0
```

第一行确认了 12 个同名候选。第二行检查没有同名文件的索引项，第三行则从文件出发反查索引。两个方向都检查，才能发现「索引少了一项，目录又多了一份无关文件」这样总数相等却无法一一配对的情况。这个练习以没有明确标记为外部的项作为本地候选。遇到来源不明的旧索引，还应核对会话资源与正文标识。

### 保存与裁剪

通常批量保存会话时，工作台写入本地文件，整理索引，然后交给存储服务保存。退出期间还存在[同步保存摘要的路径](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L752-L773)，以便在文件异步写入结束前把摘要交给存储服务。文件系统上的写入和 SQLite 中的写入没有共同的事务边界。检查运行中的实例时，短时间内读到的两份数据可能处于不同阶段。

当前版本批量保存时会按 `lastMessageDate` 从新到旧排列非外部索引项，保留前 400 项。这个裁剪过程删除的是索引中的条目，外部项不参与这次排序，目录内的旧文件也不会被这段裁剪逻辑一并删除。直接把 400 当作磁盘文件数上限，会漏掉仍可找到的历史文件。

[读取索引时](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L547-L587)，工作台会检查版本、条目集合和条目的基本字段。索引无法解析或整体校验失败时，工作台会使用空索引继续运行。此时保留原始数据库和文件目录各自的观察结果尤其重要。界面中没有显示一条会话，仍有可能在对应工作区中找到它的正文。

## 第六章　会话文件

### 会话标识与文件名

现在沿着书店索引中「修复满额免运费的边界」这一项，找到工作台保存的会话正文。先确认这是一条本地记录，再取出会话标识 `11111111-1111-4111-8111-111111111111`。工作区标识用来选择目录，会话标识用来选择目录内的文件。两者承担不同的定位工作。

```text
User\workspaceStorage\0123456789abcdef0123456789abcdef\
├── state.vscdb
└── chatSessions\
    └── 11111111-1111-4111-8111-111111111111.jsonl
```

会话 URI 能帮助我们取得本地标识，却没有携带书店工作区所在的磁盘路径。若工作区切换产生了两个同名副本，仅凭这个 URI 仍不能确定要读取哪一份。本次观察的 190 个工作区文件主名都形似 UUID，与各自首条记录中保存的 `sessionId` 一致。

### 整体文件与逐行文件

有了标识，下一步要判断保存方式。VS Code 源码以 1.109 为界标注了两种常见形式。较早的整体文件使用 `.json`，文件中是一个可直接读取的会话对象。较新的逐行文件使用 `.jsonl`，每个非空行是一条独立的 JSON 记录，按顺序描述同一个会话对象的状态。

先看整体保存时的结构。下面用简化的书店会话表示刚建好聊天、尚未发出请求的时刻。为演示保存方式，这里用版本 3 的对象写成整体 JSON。旧文件实际包含哪些字段，还取决于创建它的版本。

```json
{
  "version": 3,
  "creationDate": 1797408000000,
  "initialLocation": "panel",
  "responderUsername": "GitHub Copilot",
  "sessionId": "11111111-1111-4111-8111-111111111111",
  "requests": [],
  "hasPendingEdits": false,
  "pendingRequests": []
}
```

这个文件为了便于阅读而分行缩进，整段只有一个根对象。现在保留相同的会话值，按逐行格式写成初始记录。

```jsonl
{"kind":0,"v":{"version":3,"creationDate":1797408000000,"initialLocation":"panel","responderUsername":"GitHub Copilot","sessionId":"11111111-1111-4111-8111-111111111111","requests":[],"hasPendingEdits":false,"pendingRequests":[]}}
```

逐行格式在外面增加了一层对象。外层的 `kind` 指明记录种类，此处的 `0` 表示初始状态。`v` 存放这一刻完整的会话值。因此，整体文件的 `requests` 位于根上，初始记录的请求列表位于 `v.requests`。上例只有一行，逐行文件本身已经可以表示一个会话。

继续输入一段文字，工作台下一次保存时可能只记录发生变化的部分。随着内容增多，每一行只需要独立满足 JSON 语法，文件整体不再适合用一次普通的 JSON 解析读取。反过来，将整体文件按换行拆开分别解析，第一行只有左花括号，也无法得到完整数据。确定文件格式应先于提取消息。

### 格式选择

[会话文件读取流程](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L653-L742)保留了新旧两种路径。在这一版源码中，只要 `chat.useLogSessionStorage` 的配置值没有明确为 `false`，工作台就会尝试读取逐行文件。这个判断描述程序内部的分支，实际目录中还可能保留其他版本的文件。

| 同一标识下的情况 | 当前读取路径 |
| --- | --- |
| 启用逐行存储，成功取得 `.jsonl` 的字节 | 按逐行格式恢复 |
| 启用逐行存储，未能取得 `.jsonl` 的字节 | 尝试读取 `.json` |
| 明确关闭逐行存储 | 直接尝试读取 `.json` |
| 空窗口当前路径下的 `.json` 报文件不存在 | 还会尝试旧目录下的 `.json` |

旧空窗口目录位于 `User\workspaceStorage\no-workspace\chatSessions`。这一兼容分支有特定的触发条件，工作台并不会在每次打开会话时遍历全部旧目录。

取得文件字节和解析文件内容是两个阶段。已经读到 `.jsonl`，随后发现半行 JSON 或空日志时，程序会进入数据解析错误路径。这种情况下，即使旁边碰巧有同名 `.json`，也不会自动再读一次整体文件。核查旧记录时，可以把两份文件分开阅读，分别说明可恢复的内容和依据。选择修改时间较晚的一份，可能得出不同于工作台的结果。

### 会话结构版本

把内存中的会话转换为可以保存和传递的数据，称为序列化（Serialization）。读回这些数据并重新建立对象，称为反序列化。工作台自身的产品版本、索引版本、会话结构版本和文件后缀各自描述不同层面。书店示例运行于 VS Code 1.148.0，索引的 `version` 是 1，正文根对象的 `version` 是 3，逐行文件初始记录的 `kind` 是 0。四个值可以同时成立。

[序列化会话类型](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L2370-L2403)从一组公共字段逐次扩充。下面根据类型声明整理它们与标题有关的差异。

| 源码类型 | 磁盘中的版本标记 | 与上一层相比的主要变化 |
| --- | --- | --- |
| `IExportableChatData` | 未要求版本字段 | 包含初始位置、请求列表、响应方名称 |
| `ISerializableChatData1` | 没有 `version` 属性 | 增加会话标识和创建时间 |
| `ISerializableChatData2` | `version: 2` | 增加 `computedTitle` |
| `ISerializableChatData3` | `version: 3` | 使用 `customTitle`，并可携带草稿等状态 |

第一代序列化结构由类型名中的数字 1 标识。它在文件中通常没有 `version` 属性。数据库索引显式写出的 `"version": 1` 属于另一套结构。若只看到一个缺少版本号的 JSON 对象，还需先核实它来自哪个文件、有哪些会话字段，才能判断是否属于早期会话。

[旧结构的规范化函数](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L2602-L2644)把缺少版本标记的早期会话提升到版本 3，`customTitle` 留空。对于版本 2，原有的 `computedTitle` 会转入 `customTitle`。若非常早期的记录缺少标识或创建日期，兼容逻辑还会生成标识，或用读取时向前推一年的日期填充时间。恢复后的模型因此可能拥有原文件中从未记载过的值。研究历史时应区分原始值与读取时补入的值。

还存在更早的[存储服务迁移路径](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L611-L633)。当对应范围找不到当前索引且能够获得旧数据时，工作台可以逐份写出会话并保存新索引。旧数据迁入文件系统、同一份会话由整体保存转向逐行保存、读取时规范化字段，分别改变存储位置、文件组织方式和内存中的结构。

### 根对象

回到书店案例。用户已在输入框写下修改要求，还没有发送。为了观察草稿与正式请求之间的边界，下面展开初始记录的 `v` 对象，省去模型配置和光标位置等字段。

```json
{
  "version": 3,
  "creationDate": 1797408000000,
  "initialLocation": "panel",
  "inputState": {
    "attachments": [],
    "mode": { "id": "agent", "kind": "agent" },
    "inputText": "修复满 100 元免运费的边界，补充测试并运行验证。",
    "permissionLevel": "default"
  },
  "responderUsername": "GitHub Copilot",
  "sessionId": "11111111-1111-4111-8111-111111111111",
  "requests": [],
  "hasPendingEdits": false,
  "pendingRequests": []
}
```

[会话序列化结构](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionOperationLog.ts#L189-L220)区分了三处容易混淆的数据。`inputState` 保存输入框状态，包括草稿、附件、模式以及可能存在的模型选择。`pendingRequests` 保存已排队等待处理的请求。`requests` 保存已经进入会话模型的请求。某一刻，这三处可以同时有内容，例如当前任务仍在执行，用户排入了下一项任务，又在输入框里起草第三项任务。

书店示例中，运费要求只出现在 `inputText`。这份状态足以证明工作台保存过这段草稿，尚不足以证明该要求已经提交。稍后第一条请求进入会话，恢复后的 `requests` 中才有相应记录。下面只摘出用于关联的几个字段，`request-01` 是示例请求标识。

```json
{
  "requestId": "request-01",
  "timestamp": 1797408010000,
  "message": {
    "text": "修复满 100 元免运费的边界，补充测试并运行验证。"
  }
}
```

这段数据是请求对象的节选。它在会话内部拥有自己的标识，时间戳与书店索引中的 `lastRequestStarted` 一致。草稿和请求中出现相同的文字，描述的是同一项要求在两个阶段的状态。若把所有含有这段文字的对象都当成消息，会把一次提交计算两遍。

根对象还可以有 `repoData`、`workingDirectory` 和 `sessionCostInfo`，分别提供仓库信息、会话工作目录 URI 和会话费用信息。它们允许缺省。`responderUsername` 是响应方显示名，一段对话的显示名可以一直是 GitHub Copilot，具体使用的模型和工具仍需在对应请求中核实。

### 初始状态与保存时刻

本次观察的 190 份工作区聊天文件全部为 `.jsonl`，文件大小从 1,590 字节到 73,354,730 字节，共 16,972 行。71 份只有一行，119 份有后续行。另有 3 份空窗口文件，共 50 行。两组文件都以 `kind: 0` 开始，初始值均使用会话结构版本 3。在这些目录中没有发现整体保存的 `.json` 会话文件。

先只读工作区文件的首行，查看 `v.requests` 的长度，再按同一工作区和会话标识连接索引。两份数据给出了不同时间点的观察结果。

| 首行中的请求数 | 文件数 | 对应索引标为空 | 对应索引标为非空 |
| --- | ---: | ---: | ---: |
| 0 | 172 | 80 | 92 |
| 1 | 15 | 0 | 15 |
| 2 条及以上 | 3 | 0 | 3 |
| 合计 | 190 | 80 | 110 |

其中 92 份文件在首行还没有请求，对应索引已经记录为非空。还有 3 份文件一开始就能读到多条请求。这个分布表明，文件中的第一条初始状态可以落在会话生命周期的不同位置。首行不能直接代表最后一次保存的内容，也未必保留刚创建聊天时的原貌。

### 文件重写

初始状态之所以可能带有多条请求，与工作台保存文件的方式有关。第一次把已经有内容的模型写到磁盘时，可以直接保存当时的全部状态。以后即使不断追加变化，工作台也可以重新生成一份初始状态，用它替换之前的日志。

在这一版本中，`ChatSessionOperationLog` 使用 1,024 作为整理阈值。[对象日志的写入逻辑](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/objectMutationLog.ts#L410-L450)在下一次写入开始时检查先前记录数是否已经超过阈值。一次保存可以增加多条记录，所以 1,024 并非文件行数的硬上限。重新保存完整状态后，原来仍在会话中的请求可以继续保留，曾经出现又已被替换的草稿等中间状态却可能消失。

这也给出了逐行阅读的目标。读者需要先取得文件提供的初始对象，再按原顺序应用后面的变化，得到最后一个能够恢复的会话状态。文件中的物理行数衡量保存记录的数量。用户发出了几条请求，应当回到恢复后的 `requests` 中判断。

## 第七章　增量持久化

### 快照与变化

把内存中的状态写到磁盘，使它在程序退出以后仍能恢复，称为持久化（Persistence）。假设一轮工作已有 200 个响应片段，最后一张工具卡片刚从「运行中」变成「已结束」。把整个会话再写一次可以保存这项变化，代价是前面的文字、调用和附件也要重新写入。

VS Code 的本地聊天文件可以先保存一份完整状态，称为快照（Snapshot），再陆续保存将旧状态变成新状态的操作。读者拿到的第一行给出了出发点。第二行以第一行的结果为基础，第三行再以前两行的结果为基础。这种逐次记下差异的方式称为增量持久化。

例如一段文字从「已找到」变为「已找到运费函数」，第二次保存可能提交整段新文字。把两次出现的字符串直接拼接，会得到「已找到已找到运费函数」。理解日志中的操作比提取所有文字更早一步。

### 操作类型

[`ObjectMutationLog` 的记录定义](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/objectMutationLog.ts#L195-L215)给四种操作分配了固定的整数。以下节选省去注释。

```typescript
const enum EntryKind {
    Initial = 0,
    Set = 1,
    Push = 2,
    Delete = 3,
}

type ObjectPath = (string | number)[];
```

`kind` 确定操作，`k` 给出目标路径，`v` 携带新值，`i` 指定数组需要保留的长度。把源码中的联合类型展开为表格，可以看出相同字母在不同操作中的用途。

| `kind` | 操作 | `k` | `v` | `i` |
| ---: | --- | --- | --- | --- |
| 0 | Initial | 无 | 整个初始对象 | 无 |
| 1 | Set | 目标字段 | 新的完整值 | 无 |
| 2 | Push | 目标数组 | 可省略的新增元素数组 | 可省略的保留长度 |
| 3 | Delete | 目标字段 | 无 | 无 |

这些数字只在文件每行最外层表示操作。进入 `v` 以后还可能遇到 `kind`，例如 `modeInfo.kind` 为 `agent`，工具卡片的 `kind` 为 `toolInvocationSerialized`。解释一个字段时，需要带上它所在对象的类型。

### 对象路径

路径 `["requests",0,"response"]` 从会话根对象起步。第一个字符串取出名为 `requests` 的字段，数字 0 选取数组第一个元素，最后的字符串取出该请求的 `response`。路径本身也是 JSON 数组。用逗号切开原始行会破坏这个结构，应该先把整行交给 JSON 解析器。

再看 `["requests",0,"modelState"]`。它和前一条路径在第二步结束后都位于第一个请求上。执行 Set 时只需走到这里，将最后一段 `modelState` 当作属性名，赋予新值。若旧值是一个带有多个成员的对象，赋值会替换整个对象。先前有而新值没有的成员也随之消失。

### 六次写入

下面六行保留了手算需要的字段。第 1 行从一份带临时标题的状态开始，第 2 行加入请求，第 3、4 行模拟一段逐渐写完的响应。第 5、6 行分别更新状态和去掉自定义标题。可把代码块原样保存为 UTF-8 文件 `six.jsonl`。

```jsonl
{"kind":0,"v":{"version":3,"sessionId":"11111111-1111-4111-8111-111111111111","customTitle":"运费草稿","requests":[]}}
{"kind":2,"k":["requests"],"v":[{"requestId":"request-01","message":{"text":"检查运费"},"modelState":{"value":0},"response":[]}]}
{"kind":2,"k":["requests",0,"response"],"v":[{"value":"已找到运费函数。"},{"value":"等于"}]}
{"kind":2,"k":["requests",0,"response"],"i":1,"v":[{"value":"等于 100 时收取了 8 元。"}]}
{"kind":1,"k":["requests",0,"modelState"],"v":{"value":1,"completedAt":1797408035000}}
{"kind":3,"k":["customTitle"]}
```

| 行号 | 刚刚执行的操作 | 请求数 | 第一个请求的响应内容 |
| ---: | --- | ---: | --- |
| 1 | 建立根对象 | 0 | 尚无请求 |
| 2 | 在请求数组末尾加入一个对象 | 1 | 空数组 |
| 3 | 追加两个文字片段 | 1 | 已找到运费函数。／等于 |
| 4 | 保留第一个片段，再加入一个新片段 | 1 | 已找到运费函数。／等于 100 时收取了 8 元。 |
| 5 | 替换响应状态对象 | 1 | 内容保持不变 |
| 6 | 去掉自定义标题 | 1 | 内容保持不变 |

这里的 `{"value":"已找到运费函数。"}` 是保存后的 Markdown 文字结构。[响应片段转换代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionOperationLog.ts#L42-L74)会取出运行时 `markdownContent` 的内容，写到数组里。因而一项合法的文字片段可能没有自己的 `kind`。

### 数组尾部的替换

Push 最容易读错的地方是 `i`。按[实际应用操作的代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/objectMutationLog.ts#L470-L501)，有 `i` 时先把数组长度设为 `i`，再将 `v` 的各个元素依次追加。保留下来的是下标小于 `i` 的元素。下标等于 `i` 的旧元素已经被截掉。

对同一个原数组 `[A, B, C]` 分别独立执行以下操作，可以看清三种常见写法。字母只代表各不相同的片段。

| `i` | `v` | 长度调整后 | 追加后 |
| --- | --- | --- | --- |
| 省略 | `[D, E]` | `[A, B, C]` | `[A, B, C, D, E]` |
| 1 | `[D, E]` | `[A]` | `[A, D, E]` |
| 1 | 省略 | `[A]` | `[A]` |
| 0 | `[D]` | `[]` | `[D]` |

在正常的尾部替换中，设原长度为 `n`，保留长度为 `p`，加入元素数为 `m`。新长度等于 `p + m`，被替换掉的元素数是 `n - p`。缺少 `i` 时令 `p = n`，缺少 `v` 时令 `m = 0`。这样也能算出「长度没有变化、内容却已经改变」的情形。六行示例的第 4 行就属于这一类。

Delete 与截短数组有不同的语义。读取器在目标位置赋 JavaScript 的 `undefined`。普通对象再转为 JSON 时，这个属性会被省去。显式写入 `null` 的属性则仍然存在。若目标恰好是数组中的一格，赋 `undefined` 也不会把后面的元素向前移动。下次序列化成 JSON 时那个位置会显示为 `null`。在书店例子里，第 6 行只影响标题，工作台仍可以根据其他信息为会话选择显示文字。

### 差异的生成

写入器首先从内存模型中提取允许保存的状态，再将它与上一次确认写入的状态比较。[请求保存规则](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionOperationLog.ts#L132-L187)把 `requestId` 指定为识别请求的键。[数组比较逻辑](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/objectMutationLog.ts#L574-L648)沿数组向后检查。相同位置仍然是同一个请求时，可以继续比较它的字段。一旦请求标识发生变化，就能从该位置起写出新数组的整个尾部。

例如原来保存的请求顺序是 `[R1, R2, R3]`，后来变成 `[R1, R4]`。两次的第一个标识一致，第二个不同。写入器可以用 `i = 1` 和只含 `R4` 的新尾部表达变化。最终只剩两个请求。仅凭这次数组变化，尚不能断定用户是重试、撤销，还是进行了其他改变历史的操作。

同一个请求已经处于完成、失败或取消状态，并且比较的前后两份对象都满足这个条件时，写入器可以[跳过内部字段的逐个比较](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/objectMutationLog.ts#L546-L572)。对响应片段，比较策略又有区别。一个工具卡片从执行中变为已结束，会改变卡片的内容。从第一个不同的片段起，后面尚未变化的片段也可能被一起写出。这是同一条工具调用在文件里多次出现的重要原因。

保存规则还会排除暂态内容，例如部分 MCP 身份验证提示、服务器启动缓慢提示和语音进度。没有写进响应的短暂界面活动无法通过重放恢复。一次保存成功后，写入方才通过 `confirmWrite` 确认新的比较基准。例如先前已有 1,024 条记录，再追加 3 条就达到 1,027 条，下一次写入才会触发前面介绍的整份替换。这样的文件整理改变了保存形式，对话中用于缩短模型输入的摘要是另一项工作。

### 日志的实测分布

把工作区和空窗口合在一起，193 份文件共有 17,022 条非空记录。其中 Initial 有 193 条，Set 有 12,959 条，Push 有 3,870 条，没有观察到 Delete。前面的删除示例按源码构造，用来说明格式允许的情况。Set 中分别有 2,729 条更新 `completionTokens` 和 `promptTokens`，还有 917 条更新草稿 `inputState.inputText`。直接统计保存动作会把一次任务的连续更新反复算进去。

把 3,870 条 Push 按目标路径及参数分组，可以直接检验保留长度的作用。下表中的 `j` 是任一请求下标，单元格里的数是操作条数。

| 数组 | 只有 `v` | 同时有 `i` 与 `v` | 只有 `i` | 合计 |
| --- | ---: | ---: | ---: | ---: |
| `requests` | 446 | 3 | 0 | 449 |
| `requests[j].response` | 1,381 | 2,022 | 0 | 3,403 |
| `pendingRequests` | 9 | 0 | 9 | 18 |
| 合计 | 1,836 | 2,025 | 9 | 3,870 |

第一行可以单独复算。所有文件的初始快照合计已有 103 个请求。446 次直接追加中，439 次各加入 1 个，6 次各加入 2 个，1 次加入 3 个，总共增加 `439 + 6 × 2 + 3 = 454` 个。另有 3 次先把长度从 2 改为 1，再加入 1 个，净增均为 0。最终应有 `103 + 454 = 557` 个请求。

把所有加入过的对象累加会得到 560 个，差出的 3 个恰好是被替换掉的位置。这项复算还没有阅读任何一条提问，就已经给后续程序准备了一个独立的校验值。

## 第八章　会话对象的还原

### 读取顺序

还原一份会话可以分成两个步骤。先逐行处理文件，得到一个普通的 JSON 对象。再解释这个对象中的请求、工具和文件变更。第一步可以完全不认识「免运费」这几个字，也不必知道 `modelState.value` 的业务含义。只要准确执行位置和赋值操作，就能给第二步提供可靠的输入。

[工作台的读取器](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/objectMutationLog.ts#L345-L400)按换行字节切分文件，跳过空行，按顺序解析每条记录。最后一行即使没有换行符，只要 JSON 完整仍可读出。分隔记录的换行与 JSON 字符串里的 `\n` 不同。后者是字符串内部的转义，在解析该行时才变成文字中的换行。

先将要研究的文件复制到独立的练习目录，保留原件。会话仍在写入时，复制可能恰好停在一条记录中间。若需要同时比较索引和编辑状态，可以在相关写入停止后重新取一组副本，记下每份文件的大小和取得时间。几份文件即使属于同一次任务，也可能在不同时间完成保存。

### 路径的逐段求值

假设已经处理完六行示例的第 3 行。第 4 行要求修改 `["requests",0,"response"]`。读取程序首先取得路径最后一段之前的对象，称为父容器。这里的父容器是第一个请求，最后一段是字符串 `response`。接下来才能根据操作类型决定取出数组，还是把另一个值写进去。

假设文件中的下标意外变成了 8。此时只存在一个请求。若程序擅自补出八个空对象，就会制造看似有效的历史。调查时更有用的结果是指出哪一行没有可用的父容器。这样可以检查复制是否完整、所选文件是否确为对象日志，或者是否遇到了尚未理解的格式。

### 练习用读取器

下面的程序可以用 Python 3.10 或更高版本运行，只使用标准库。将整个代码块保存为 `restore.py`。函数 `restore` 接受按顺序产生文本行的对象，既可以传入已打开的文件，也可以传入几行合成字符串。命令行入口只输出计数，避免把工作区里的提示词和代码打印到屏幕上。

```python
import json
import sys
from pathlib import Path


def reject_constant(_):
    raise ValueError("JSON 中存在非标准数值")


def locate(root, path):
    if not isinstance(path, list) or not path:
        raise ValueError("缺少目标路径")
    node = root
    for pos, key in enumerate(path):
        if isinstance(node, dict) and isinstance(key, str):
            pass
        elif isinstance(node, list) and type(key) is int and 0 <= key < len(node):
            pass
        else:
            raise ValueError(f"路径第 {pos + 1} 段的容器或下标无效")
        if pos == len(path) - 1:
            return node, key
        if isinstance(node, dict) and key not in node:
            raise ValueError(f"路径第 {pos + 1} 段缺少父对象")
        node = node[key]


def apply(state, entry):
    if not isinstance(entry, dict) or type(entry.get("kind")) is not int:
        raise ValueError("操作类型应为整数")
    kind = entry["kind"]
    if kind == 0:
        if state is not None or not isinstance(entry.get("v"), dict):
            raise ValueError("初始对象重复或无效")
        return entry["v"]
    if kind not in (1, 2, 3):
        raise ValueError("未知操作")
    if state is None:
        raise ValueError("缺少初始对象")

    parent, key = locate(state, entry.get("k"))
    if kind == 1:
        if "v" not in entry:
            raise ValueError("赋值缺少 v")
        parent[key] = entry["v"]
    elif kind == 2:
        array = parent.get(key) if isinstance(parent, dict) else parent[key]
        if array is None:
            array = []
        values = entry.get("v", [])
        if not isinstance(array, list) or not isinstance(values, list):
            raise ValueError("Push 的目标和新增元素必须为数组")
        keep = entry.get("i", len(array))
        if type(keep) is not int or not 0 <= keep <= len(array):
            raise ValueError("保留长度超出当前数组")
        del array[keep:]
        array.extend(values)
        parent[key] = array
    elif isinstance(parent, dict):
        parent.pop(key, None)
    else:
        parent[key] = None
    return state


def restore(lines):
    state = None
    for number, line in enumerate(lines, 1):
        if not line.rstrip("\r\n"):
            continue
        try:
            entry = json.loads(line, parse_constant=reject_constant)
            state = apply(state, entry)
        except (ValueError, RecursionError) as error:
            raise ValueError(f"第 {number} 行无法还原，{error}") from error
    if state is None:
        raise ValueError("空日志")
    if state.get("version") != 3 or not isinstance(state.get("requests"), list):
        raise ValueError("预期版本 3 的会话对象和请求数组")
    return state


if __name__ == "__main__":
    with Path(sys.argv[1]).open("r", encoding="utf-8") as stream:
        session = restore(stream)
    requests = session["requests"]
    parts = sum(len(r.get("response") or []) for r in requests)
    print(f"请求条目 {len(requests)}，响应片段 {parts}")
```

程序用 `type(key) is int` 检查下标，避免 Python 把布尔值 `True` 当成整数 1。它还分别处理「没有 `v`」和「明确写入 `null`」。后者进入 Python 后为 `None`，在 Set 操作中仍然要保留这个键。

在保存练习文件的目录里执行下面的命令。

```powershell
python restore.py six.jsonl
```

```text
请求条目 1，响应片段 2
```

这个数字可以检查数组长度，却查不出「第二个元素仍是未完成的文字」一类错误。要核对内容，可以在同一目录另存 `check_six.py` 并执行 `python check_six.py`。每一次读取都从文件开头开始，这样比较时两份结果不会共用同一个可变数组。

```python
from pathlib import Path
from restore import restore

lines = Path("six.jsonl").read_text(encoding="utf-8").splitlines()
before = restore(lines[:3])
after = restore(lines)
assert before["requests"][0]["response"][1]["value"] == "等于"
assert after["requests"][0]["response"] == [
    {"value": "已找到运费函数。"},
    {"value": "等于 100 时收取了 8 元。"},
]
assert after["requests"][0]["modelState"]["completedAt"] == 1797408035000
assert "customTitle" in before and "customTitle" not in after
print("六行记录核对通过")
```

### 适用范围

这份练习程序实现的是版本 3 本地会话的常见写法。它保留未知的业务字段，只检查还原所需的结构。读取一个未知工具时，`kind` 在响应片段内部，程序仍会把片段保留下来。若外层出现未知操作，就无法知道后面的记录应作用于什么状态，程序会在该行停止。

| 情况 | 基准版本的行为 | 练习程序的处理 |
| --- | --- | --- |
| 又出现一个 Initial | 读取循环可把当前状态换为新的 `v`，类型约定只允许首项使用 | 报告重复，提醒检查拼接的文件 |
| 空路径 Set | 赋值函数直接返回 | 报告缺少路径 |
| `i` 大于原长度 | JavaScript 调整长度时可产生空位 | 拒绝扩展，避免制造片段 |
| Delete 指向普通属性或数组位置 | 在目标写入 `undefined` | 按最终 JSON 外观分别移去属性或保留空值 |
| 旧版整体 JSON、聊天导出文件 | 可经各自的加载和兼容逻辑处理 | 限定为逐行操作日志 |

读取器一行一行地处理源文本，同时保留当前完整会话。遇到单行很大的快照，仍需足够内存容纳那一行和解析出的对象。若只需要最终状态，处理下一行后无需留存每一份旧对象。若要研究变化过程，可以在每条操作前后只记录目标长度、操作编号和受影响的请求下标。

### 不完整的文件

取一份练习副本，把第 4 行最后一个右花括号删掉，读取器将在第 4 行报告 JSON 解析错误。前 3 行仍可还原出一个合法对象，但末尾只写到「等于」。这是一份截止到第 3 行的状态。即使后面第 5 行声称响应已完成，也不能越过损坏的第 4 行把两段拼起来当成完整答复。

遇到实际数据，先重新取得稳定副本，确认错误是否还在。若只能恢复前缀，应记录文件、最后成功行、出错行和失败原因。缺少换行符本身不构成截断证据。反过来，最后一行 JSON 完整也只说明这次保存可以读取，智能体可能仍在等待输入。

还有一类不完整发生在写入之前。过大的工具结果可能使序列化抛出 `RangeError`。基准版本的[重试逻辑](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/objectMutationLog.ts#L241-L298)可以缩短过长的字符串，留下以 `[VS Code: value truncated for persistence` 开头的标记。这种记录依然能通过 JSON 解析。读到标记时，应说明相应正文在保存时已被截短。

### 整批核验

对前面 193 份文件分别从空状态开始还原，检查文件主名与 `sessionId`，再统计请求数。文件主名全部与本地标识一致。111 份文件保留了至少一个请求，82 份的请求数组为空，共有 557 个请求条目，与操作数量的独立推算相符。

接下来就可以放下物理行号，先在还原后的对象中读一轮完整交谈。遇到同一张卡片前后内容不同，或需要确定某项状态何时写入时，再取出文件中的对应操作进行比较。

## 第九章　请求与响应

### 一轮交谈

在 VS Code 的聊天窗口中，读者可以先输入一段要求，随后看到 Copilot 列出计划、读取文件、修改程序、运行测试，最后给出处理结果。把这段过程从头到尾读一遍，容易把每一条新出现的文字都看成一条消息。在保存下来的会话中，这些内容往往同属一个请求。

书店的运费规则规定订单满 100 元免运费。用户要求 Copilot 修正边界条件，随后又要求它补上小数金额的测试。两次提交各有自己的请求标识。第一次提交以后，Copilot 即使运行了两次测试，又请另一个代理检查调用方，仍然可以在同一个请求下完成全部工作。

在本章中，一轮交谈指 `requests` 数组中的一个请求及其响应。模型接受一次输入、生成一段文字或提出一批工具调用，属于一次模型调用。一轮交谈可以包含多次模型调用。两种计数在只有一句简短答复的场景里可能恰好相同，到了需要反复检查程序的场景，差别就会很明显。

### 请求对象

VS Code 在内存中分别维护请求和响应。保存到磁盘时，[可序列化的请求类型](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L2207-L2267)继承了响应数据的字段。下面用简化的 TypeScript 类型表示这层关系，省去兼容字段和具体的联合类型，类型名按本章讲解改写。

```ts
interface SavedReply {
    responseId?: string
    responseTimestamp?: number
    modelState?: { value: number, completedAt?: number }
    result?: { errorDetails?: unknown, metadata?: unknown }
}

interface SavedTurn extends SavedReply {
    requestId: string
    timestamp?: number
    message: string | { text: string, parts: unknown[] }
    variableData: { variables: unknown[] }
    response?: unknown[]
}
```

继承关系体现在字段所在的位置。`requestId` 和 `responseId` 同处一个对象。`response` 只承载响应的各个片段，响应状态保存在与它同级的 `modelState` 中。读取 `response.result` 得不到执行结果，沿 `requests[0].result` 读取才能到达第一轮的结果对象。

下面是书店案例第一轮的合成节选。为便于辨认字段，响应数组只保留开头和结尾的两段文字，省去中间的工具活动。时间使用从 Unix 纪元起算的毫秒数。

```json
{
  "requestId": "request-01",
  "timestamp": 1797408010000,
  "message": {
    "text": "修复满 100 元免运费的边界，补充测试并运行验证。",
    "parts": [
      {
        "kind": "text",
        "text": "修复满 100 元免运费的边界，补充测试并运行验证。"
      }
    ]
  },
  "variableData": { "variables": [] },
  "agent": { "id": "github.copilot.editsAgent" },
  "modeInfo": { "kind": "agent" },
  "responseId": "response-01",
  "responseTimestamp": 1797408010020,
  "response": [
    { "value": "我先检查运费计算函数和已有测试。" },
    { "value": "已修正满 100 元时的判断，相关测试均已通过。" }
  ],
  "modelState": { "value": 1, "completedAt": 1797408035000 }
}
```

`request-01` 标识发起的请求，`response-01` 标识与它配对的响应。数组下标 `0` 表示请求在当前数组中的位置。若把早期和后期保存的两个快照并排放置，某个下标处的内容有可能已经换过。对照同一会话中的两份快照时，先用请求标识核实对象身份，再比较片段内容。响应从两段增长为十段，并不会使请求数随之增长。

### 输入文本与上下文

`message.text` 保留整条输入，`message.parts` 描述输入被识别成的各个部分。普通句子通常只有一个文字部分，此时两个位置都能读到同一句话。若把两者相加，提问会在抄录的对话中出现两遍。

带引用的输入更能说明这种分工。用户可以在输入框中选取文件，再输入「检查这里的金额比较」。整条输入适合顺序阅读。要把其中的文件引用与普通文字分开，就需要查看各个部分的种类和范围。部分携带的位置资料描述它在输入中的位置，文件所指向的源代码范围另有自己的坐标。两种坐标分别属于聊天输入框和代码编辑器。

`variableData.variables` 记录随请求保存的上下文条目。[请求的持久化定义](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionOperationLog.ts#L118-L153)分别处理输入部分与变量，还会在写入前导出变量条目。用户直接附加一份源文件，与代理在工作途中主动读取同一份文件，留下记录的地方不同。书店案例的变量数组为空，稍后仍可以在响应中找到读取 `src/price.ts` 的工具调用。仅凭变量数组无法还原模型最终收到的全部输入。

较早的保存格式允许 `message` 直接取字符串。阅读这类记录时，字符串本身就是可恢复的输入文字。若记录已经具有分段结构，应首先保留完整的 `text`，再检查 `parts`。在一组 557 个请求的匿名样本中，556 个请求有首个输入部分，其中 525 个首项带有 `text` 字段。只抄录第一项会漏掉部分输入，即使首项含有文字，也还可能有后续部分。

### 参与者与发起方式

`agent.id` 用于辨认接收请求的聊天参与者。`modeInfo.kind` 描述请求采用的模式。`modelId` 记录请求所带的模型选择信息。参与者负责组织工作，可以在同一轮中多次请求模型生成内容。选择了代理模式也不意味着每次都必须运行工具，解释一个已经给出完整上下文的函数就可能直接产生答案。

上述样本的 557 个请求都记录了 `github.copilot.editsAgent` 和 `agent` 模式，其中有 16 个请求带有值为 `true` 的 `isSystemInitiated`。因此，统计请求数时可以直接计数，统计用户亲自提交的次数时还要检查发起方式。另有 `hiddenFromTranscript` 和 `requestHiddenFromTranscript` 两个可见性字段，前者涉及整轮，后者只涉及请求一侧。是否由系统发起与是否显示在聊天记录中可以分别描述。

### 响应片段

响应数组按顺序组织文字、引用、工作进度和操作结果。一段文字可以先向用户说明准备进行的检查，随后插入文件引用及工具卡片，最后再用另一段文字解释结论。只取最后一项有时读到的是工具卡片，只拼接文字又会丢掉结论所依据的操作。顺序阅读的基本单位是一个片段。

[响应片段的保存逻辑](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionOperationLog.ts#L44-L112)对 Markdown 做了专门处理。内存中的普通 Markdown 片段带有 `markdownContent` 外层，写入时取出其中的 `content`。因此书店案例中的两个文字对象都可以直接读到 `value`，外层没有 `kind`。保存格式也容纳其他结构。遇到缺少 `kind` 的对象，应先核实其 `value` 是否为字符串并检查同级字段，再按 Markdown 处理。

| 片段形态 | 阅读时保留的内容 | 匿名样本中的片段数 |
| --- | --- | ---: |
| 无 `kind` 且有 Markdown 字符串结构 | 正文及其出现位置 | 11,015 |
| `inlineReference` | 插入正文的引用对象 | 3,180 |
| `toolInvocationSerialized` | 一次工具调用的保存状态 | 17,079 |
| `textEditGroup` | 归在一起的文本编辑 | 2,286 |
| `undoStop` | 撤销操作的分界 | 2,226 |
| `thinking` | 会话中保留下来的思考片段 | 713 |
| `questionCarousel` | 供用户作答的问题组 | 28 |

表中只选取了部分类型。一个编辑组可以包含多处编辑，一个撤销分界只说明这里有可供区分的边界。把两者的数量相减无法推算实际撤销次数。同样，`thinking` 的出现只支持描述保存下来的内容，不能据此补写模型内部未公开的推理过程。

有些片段在首次出现后仍会变化。工具启动时，卡片可以先显示正在读取文件，完成后再补上结果。保存逻辑会进一步比较这类动态对象的内容。重放后看到的一张完整卡片，可能经历了多次修改。按写入次数累计调用数，会把同一张卡片的多次更新都算进去。

### 响应状态

[响应状态枚举](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/chatService/chatService.ts#L1968-L1974)按声明顺序从零开始编号。下面是该版本的源码原文。

```ts
export const enum ResponseModelState {
    Pending,
    Complete,
    Cancelled,
    Failed,
    NeedsInput,
}
```

| `modelState.value` | 含义 | 匿名样本中的请求数 |
| ---: | --- | ---: |
| 0 | 响应仍在进行 | 1 |
| 1 | 响应正常结束 | 482 |
| 2 | 响应已取消 | 51 |
| 3 | 响应失败 | 19 |
| 4 | 等待进一步输入 | 4 |

[状态类型](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L1409-L1412)为完成、取消和失败三种结束状态记录 `completedAt`。等待输入期间，代理可能已经展示了问题和此前完成的工作，收到答复后还能继续生成内容。书店案例的起止时刻相差 25 秒，描述的是从提交到响应结束的整个区间，其中可以包含等待用户决定、运行测试和多次模型调用的时间。`responseTimestamp` 在提交后 20 毫秒就已出现，用它作为响应结束时间会漏掉几乎整轮工作。

另一个与时间有关的字段是 `elapsedMs`。[增量保存逻辑](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionOperationLog.ts#L165-L180)优先使用已有的耗时数值，必要时才从完成时刻减去经过确认等待调整的时刻。因而它和直接用结束时刻减去提交时刻得到的区间可能不同。在这段代码里，名为 `timeSpentWaiting` 的字段实际取自响应时间戳。把它解释成等待毫秒数再从总区间扣除，可能得到毫无意义的负数。

读取磁盘数据与重新打开窗口还有一处差别。[会话恢复代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L3476-L3503)会将残留的进行中或等待输入状态按取消处理。恢复历史对象并不能让上一次窗口中的执行过程继续运行。由此得到的取消状态不足以证明用户曾主动按下停止按钮。要描述中断发生的阶段，应分别保留磁盘中的状态、最后一项可辨认的工作以及恢复后的状态。

### 结果与证据

`result` 保存参与者返回的结果，其中的 `errorDetails` 可以说明响应遇到的错误，`metadata` 可以进一步记录模型调用和工具活动。在 557 个请求中，553 个保存了 `result`，549 个有 `result.metadata`，545 个能读到 `toolCallRounds`。这些字段有各自的覆盖范围。缺少某一层时，前面已经读到的请求文字、响应片段和状态仍然有独立的意义。

书店案例的最终文字报告测试通过，`Complete` 说明这轮响应正常结束。要核实测试过程，还需要逐次查阅终端工具实际执行的命令和退出码。一次失败的测试完全可能成为修正程序的依据，最终与第二次成功的测试共同保存在一轮正常完成的响应中。

## 第十章　工具调用与权限

### 工具与调用

工具是代理可以请求执行的一项操作。读取文件是一种工具，读取 `src/price.ts` 的第 1 至 40 行是对这个工具的一次调用。若代理随后读取同一个文件的第 41 至 80 行，就发生了第二次调用。两次调用使用相同的工具名称，有各自的参数、调用标识和返回内容。

书店案例中，代理要先了解已有实现，再用测试验证判断。为便于追踪，下面把第一轮请求 `request-01` 的部分活动排成一张表。标识采用合成值，省去与本节无关的其他活动。

| 响应中的 `toolCallId` | 响应中的 `toolId` | 本次工作的目的 |
| --- | --- | --- |
| `call_read_01` | `copilot_readFile` | 阅读运费计算函数 |
| `call_test_01` | `run_in_terminal` | 复现满 100 元时仍收取运费的问题 |
| `call_patch_01` | `copilot_applyPatch` | 将严格大于改为大于或等于 |
| `call_test_02` | `run_in_terminal` | 再次执行同一组测试 |

从第一列可以看出有四次不同的调用，从第二列可以看出只用了三种工具。两次终端调用即使执行的命令和工作目录完全相同，第一次的退出码也不能被第二次覆盖。它们共同说明了程序修改前后的表现。

### 响应中的工具卡片

在 `response` 数组中，`kind` 为 `toolInvocationSerialized` 的片段保存工具卡片。[卡片类型定义](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/chatService/chatService.ts#L1298-L1322)把标识、显示文字、确认情况、专用数据和结果分别列出。下面摘出第一次读文件的部分字段。

```json
{
  "kind": "toolInvocationSerialized",
  "toolId": "copilot_readFile",
  "toolCallId": "call_read_01",
  "invocationMessage": "正在读取 src/price.ts",
  "pastTenseMessage": "已读取 src/price.ts",
  "isConfirmed": { "type": 1 },
  "isComplete": true
}
```

`invocationMessage` 适合描述进行中的动作，`pastTenseMessage` 适合描述已结束的动作。它们可以是字符串，也可以是带格式的 Markdown 对象。用户所见的文字可能经过翻译、缩短或排版，适合帮助人理解操作。要在一轮请求里定位同一次调用，首先使用 `toolCallId`。

`toolSpecificData` 按工具的种类保存结构化细节，例如终端命令、搜索条件或委派任务。`resultDetails` 可以保存一组资源位置，也可以保存输入输出等其他形式的结果。读取一张卡片时，应先辨认具体形态，再读取形态所提供的字段。文件卡片只列出资源位置的情形下，完整返回文字可能需要到参与者保留的工具结果中查找。

### 模型调用轮次

沿着同一请求的 `result.metadata.toolCallRounds` 可以看到 Copilot Chat 保存的模型调用轮次。一个轮次可以先生成文字，再提出多项工具调用。拿到工具结果以后，模型可以进入下一轮，继续工作或者写出最终答复。没有工具调用的轮次也能保留正文。样本中的 545 个带有轮次数组的请求，共保存了 6,781 个轮次。

下面是第一次读取文件在 `result.metadata` 中的合成节选。`toolCallRounds` 保存模型提出的调用，`toolCallResults` 按调用标识组织返回内容。两者分开存放，便于在同一轮次包含多项调用时分别查找结果。

```json
{
  "toolCallRounds": [
    {
      "id": "round-01",
      "response": "我先检查运费计算函数和已有测试。",
      "toolCalls": [
        {
          "id": "call_read_01__vscode-1001",
          "name": "read_file",
          "arguments": "{\"filePath\":\"D:/Projects/bookshop/src/price.ts\",\"startLine\":1,\"endLine\":40}"
        }
      ]
    }
  ],
  "toolCallResults": {
    "call_read_01__vscode-1001": {
      "content": [
        { "value": "return subtotal > 100 ? 0 : 8;" }
      ]
    }
  }
}
```

`arguments` 在外层 JSON 中是一段字符串。先解析外层对象，再解析这一段字符串，才能得到文件路径和两个行号。[读取工具的参数定义](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/extensions/copilot/package.json#L437-L467)规定，文本文件的行号从 1 开始，结束行也在读取范围内。本例请求读取前 40 行，示例中的返回内容只摘出影响判断的一行。遇到参数不完整或格式错误的调用时，应保留原始字符串和解析失败的事实。

`toolCallRounds[0].response` 与同轮聊天响应中的第一段文字相同，分别记录模型轮次的文字和用户界面组织的内容。将两边的文字顺次拼接会让用户看到重复的开场白。重建聊天正文以响应片段的次序为依据，查看模型在哪一次生成中提出读文件要求时再查轮次。

### 工具名称与调用标识

工具名称有两套常见拼法。[Copilot Chat 的工具名称定义](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/extensions/copilot/src/extension/tools/common/toolNames.ts#L20-L117)列出了模型侧名称和扩展注册名称。以文件检索为例，按文件名查找和按文本内容查找对应不同的工具。只用字符串相似度来猜两套名称的关系，很容易混淆它们。

| 模型调用的 `name` | 工具卡片的 `toolId` | 用途 |
| --- | --- | --- |
| `read_file` | `copilot_readFile` | 读取文件内容 |
| `file_search` | `copilot_findFiles` | 查找文件 |
| `grep_search` | `copilot_findTextInFiles` | 在文件中查找文字 |
| `apply_patch` | `copilot_applyPatch` | 应用补丁 |
| `run_in_terminal` | `run_in_terminal` | 执行终端命令 |

调用标识也有两种形态。模型可能在后续轮次复用先前给出的标识。为在内部区分这些调用，Copilot Chat 在[生成内部标识时](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/extensions/copilot/src/extension/intents/node/toolCallingLoop.ts#L2074-L2102)追加一段递增编号。下面摘出生成函数的返回语句。

```ts
return toolCallId + `__vscode-${ToolCallingLoop.NextToolCallId++}`;
```

在书店案例中，卡片使用 `call_read_01`，元数据使用 `call_read_01__vscode-1001`。后缀用于区分调用，不能直接当成请求下标或执行时刻。需要在同一份元数据里寻找结果时，使用带后缀的完整标识。需要跨到响应卡片时，保留完整标识，另取一份去掉末尾已知后缀的值参与比较。`call_read_01` 内部的下划线仍然属于标识本身。

[轮次的保存代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/extensions/copilot/src/extension/intents/node/toolCallingLoop.ts#L934-L951)逐项查找已经存在的结果，找到后才写进结果表。在匿名样本中，15,226 项模型工具调用都带有上述形式的后缀，使用完整标识能在同一请求的结果表中找到 15,163 项。剩余 63 项缺少对应结果，单凭缺项无法判断执行到了哪个阶段。

把这 15,226 项调用改与同一请求内的卡片比较，直接拿带后缀的值比较没有命中。去掉已知后缀后，15,030 项只对应一张卡片，59 项同时对应多张卡片，137 项找不到卡片。这里统计的是每一项模型调用能找到多少张卡片。即使只找到一张，也还应核对工具名称、参数和所属代理。多个轮次复用了同一标识时，可以结合各次读取的行号或命令进一步区分，证据不足时保留多个候选。

### 确认与权限

工具执行前，VS Code 可以根据设置、已授予的权限或用户当次的决定处理确认。[确认原因类型](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/chatService/chatService.ts#L953-L972)将不同来源分别编码。字段名 `isConfirmed` 容易让人把它当作一个布尔值，当前格式中却可以放入一个对象。下面列出 `isConfirmed.type` 的含义和样本分布。

| 值 | 枚举成员 | 可以据此了解的情况 | 卡片数 |
| ---: | --- | --- | ---: |
| 0 | `Denied` | 调用遭到拒绝 | 2 |
| 1 | `ConfirmationNotNeeded` | 这次调用无需确认 | 16,989 |
| 2 | `Setting` | 确认依据来自设置，`id` 指明设置项 | 0 |
| 3 | `LmServicePerTool` | 单项工具的授权生效，`scope` 记录范围 | 2 |
| 4 | `UserAction` | 记录了用户操作，可另有按钮资料 | 85 |
| 5 | `Skipped` | 保存为跳过 | 1 |

拒绝和跳过可以进一步携带 `source`，取值包括 `user`、`hook` 和 `riskAssessment`。缺少来源时，只能说明确认结果。单项工具授权的范围可以是 `session`、`workspace` 或 `profile`，分别对应当前会话、工作区和配置文件。一次读取文件无需确认，并不能推断下一次终端命令也已获得同样的权限。早于 1.104 的记录还可能使用布尔值，旧值无法补出具体授权范围。

### 卡片的完成标志

在这组样本中，17,079 张卡片的 `isComplete` 全部为 `true`，其中仍有被拒绝的调用。[工具卡片的序列化方法](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatProgressTypes/chatToolInvocation.ts#L504-L533)在写出对象时固定给出这个值。若当时的调用尚未完成，方法还会生成 `summary.kind` 为 `incomplete` 的摘要。

还有一种容易误读的情形。工具已经产生结果，界面仍在等待用户批准使用这份结果。此时保存卡片会将确认原因写成 `Skipped`，并省去 `resultDetails`。因此，看到跳过时不能断定命令从未执行。判断一次操作的实际影响，需要把确认情况、工具返回的错误、终端状态和文件变化分开核实。

工具错误也可能出现在不同层次。卡片外层的 `resultError` 用于保存工具报告的错误。若 `resultDetails` 采用带有 `isError` 的输入输出结构，还要检查其中的错误标记。在匿名样本中，有 500 张卡片记录了 `resultDetails.isError` 为真。这个数量与后面统计的终端非零退出码属于不同的观察结果，同一次操作可能在两处都留下记录。逐张卡片核实可以避免重复计算失败次数。

### 终端命令与退出码

[终端专用数据](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/chatService/chatService.ts#L755-L861)同时保存命令行、执行环境和结果。下面是书店案例第一次运行测试的卡片节选。测试在金额正好为 100 元时预期零运费，程序却进入了收费分支。

```json
{
  "kind": "toolInvocationSerialized",
  "toolId": "run_in_terminal",
  "toolCallId": "call_test_01",
  "isConfirmed": { "type": 4 },
  "isComplete": true,
  "toolSpecificData": {
    "kind": "terminal",
    "commandLine": { "original": "npm test -- price" },
    "terminalCommandOutput": {
      "text": "FAIL price.test.ts — 订单金额为 100 元时应免运费",
      "truncated": false
    },
    "terminalCommandState": { "exitCode": 1 }
  }
}
```

`commandLine.original` 保存最初的命令，`userEdited` 和 `toolEdited` 可以记录用户或工具作过的修改。`forDisplay` 专供界面展示，可能与实际执行的命令不同。对照前后两次测试时，还应核对工作目录 `cwd`、后台执行标记和输出是否截断。`terminalCommandId` 属于终端命令自身，关联模型调用时仍要回到卡片外层的 `toolCallId`。

第一次测试返回 1，失败信息指出了边界金额。代理随后用 `call_patch_01` 将条件改为 `subtotal >= 100`，再执行 `call_test_02`。第二次命令相同，退出码为 0，输出显示相关用例通过。这组记录支持的结论限于本次运行覆盖的测试范围。它还保留了修复前的失败证据，解释了更改比较符的缘由。

样本中有 3,858 张 `run_in_terminal` 卡片，其中 3,765 张有退出码，498 张记录了正的退出码，另外 93 张没有退出码。后台进程有可能在卡片保存时仍在执行。遇到缺失的退出码，应保留未知状态。即使退出码已经给出，也要结合所用命令解释其含义，例如搜索程序用特定退出码表示没有匹配，测试程序则可以用它报告断言失败。

## 第十一章　子代理

### 任务委派

子代理是接受另一名代理委派、围绕一项具体任务开展工作的代理。负责与用户交谈的代理在本章中称为主代理。主代理给出任务说明，子代理利用自己的上下文和可用工具完成调查，再把结论交回主代理。[VS Code 的子代理说明](https://code.visualstudio.com/docs/agents/run/subagents)介绍了这种分工。下面沿用书店案例，追踪本地聊天中内置 `runSubagent` 工具留下的记录。

运费函数读入一个金额，比较它与 100 的大小。即使已经定位到严格大于的判断，仍有一个会影响修复范围的事实需要核实，即调用方传入的金额单位。若结算页面传入的是分，直接拿它与 100 元比较会造成更大的偏差。主代理可以把调用方调查交给子代理，自己保留边界测试和修改函数的工作。

这次委派可以写成「检查结算页传给运费函数的金额单位，列出调用位置和换算依据，保持文件原样」。子代理据此查找引用、打开结算页、追踪参数来源，最后报告传入的单位为元。主代理取得这份结论后，才有依据将修改限定在运费函数的比较条件上。

这里出现了三段目的不同的文字。用户说明要实现的业务规则，主代理说明本次调查的范围，子代理报告找到的依据。将三段文字都抄成用户输入，会给读者造成用户先后提交了三次请求的错觉。

### 委派卡片

主代理通过一次工具调用发起委派。它在 `request-01` 的响应中留下的卡片，外层仍然是 `toolInvocationSerialized`，工具名称为 `runSubagent`。卡片内部的 `toolSpecificData.kind` 为 `subagent`。下面是委派完成后的合成节选，调查员名称为示例中的自定义名称。

```json
{
  "kind": "toolInvocationSerialized",
  "toolId": "runSubagent",
  "toolCallId": "call_delegate_01",
  "isConfirmed": { "type": 1 },
  "isComplete": true,
  "toolSpecificData": {
    "kind": "subagent",
    "agentName": "调用方调查员",
    "description": "核对结算页的金额单位",
    "prompt": "检查结算页传给运费函数的金额单位，列出调用位置和换算依据，保持文件原样。",
    "result": "src/checkout.ts 在调用前将分除以 100，传给运费函数的单位为元。"
  }
}
```

`description` 适合作为卡片标题，`prompt` 保存交给子代理的任务说明，`result` 保存它返回的文字。前两项在准备调用时就可以确定，最后一项要等调查结束才有内容。读取最终快照时，三者会同时出现在一个对象里。按字段在 JSON 中的排列顺序无法推算调查持续了多久。

[准备调用时的代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/tools/builtinTools/runSubagentTool.ts#L601-L612)还会保存解析得到的代理名称和模型信息。`agentName` 标识使用的代理，`modelId` 和 `modelName` 分别用于记录模型标识与显示名称。同一种调查员可以接受多次委派，每次的 `toolCallId` 各自独立。仅凭名称相同，不能将它们的工具活动合并成同一次调查。

### 子代理的运行请求

在内置工具的[执行入口](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/tools/builtinTools/runSubagentTool.ts#L151-L167)，VS Code 根据会话资源取得当前聊天模型，并取出用于接收进度的请求。随后，工具会为子代理构造一份运行时请求。下面根据[请求构造代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/tools/builtinTools/runSubagentTool.ts#L350-L364)改写出与身份有关的部分，省略工具选择、模型配置和指令等细节。

```ts
const childRequest = {
    requestId: childRuntimeId,
    parentRequestId: parentChatRequestId,
    subAgentInvocationId: delegationCardId,
    message: delegatedPrompt
}
```

`requestId` 在这份对象中标识子代理本次运行所用的请求，`parentRequestId` 指向发起委派的聊天请求，`subAgentInvocationId` 把子代理产生的活动归入对应的委派卡片。`message` 来自这次委派的 `prompt`。即使用户原来的要求还有运行测试、解释修改等内容，子代理收到的具体任务也可以只涉及金额单位。

这些字段属于运行时请求。保存在聊天历史里的 `requests` 数组记录聊天轮次，运行时构造一次子请求并不保证数组中就多出一个同名对象。阅读这种记录应先展开父请求下的响应，找到委派卡片，再沿着调用标识查找活动。仅在会话目录中搜索一个与子请求标识同名的文件，可能错过已经保存在父响应里的整个调查过程。

### 父子调用的关系

子代理在调查中调用了文本搜索工具，随后打开结算页。下面是两张子工具卡片的合成节选。它们与委派卡片同处 `request-01` 的 `response` 数组。

```json
[
  {
    "kind": "toolInvocationSerialized",
    "toolId": "copilot_findTextInFiles",
    "toolCallId": "call_search_01",
    "subAgentInvocationId": "call_delegate_01",
    "invocationMessage": "查找运费函数的调用位置"
  },
  {
    "kind": "toolInvocationSerialized",
    "toolId": "copilot_readFile",
    "toolCallId": "call_read_02",
    "subAgentInvocationId": "call_delegate_01",
    "invocationMessage": "读取 src/checkout.ts"
  }
]
```

两张卡片各有自己的 `toolCallId`。共同的 `subAgentInvocationId` 恰好等于委派卡片的 `toolCallId`，说明搜索和读取都属于这次调查。前面主代理读取 `src/price.ts` 的 `call_read_01` 虽然也使用 `copilot_readFile`，却没有这个归属标记。区分两次读取的依据是调用关系，文件名和工具名称只负责说明读了什么、用了哪种工具。

[内置工具建立分组标识的代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/tools/builtinTools/runSubagentTool.ts#L256-L261)优先采用聊天响应流使用的调用标识。下列源码中的 `??` 表示左侧没有可用值时再取右侧的值。

```ts
const subAgentInvocationId = invocation.chatStreamToolCallId ?? invocation.callId ?? `subagent-${generateUuid()}`;
```

因此，卡片分组首先要比较响应中保存的两个标识。若直接拿模型轮次里附有 `__vscode-` 编号的内部标识与子工具的归属标记比较，即使任务确实属于同一组，也可能得不到匹配。模型调用与卡片的核对，以及卡片之间的父子归属，分属两次独立的查找。

### 交错的活动

阅读较长的请求时，先记录完整的片段次序很有帮助。下面假设主代理在调查期间还发起了一次本地测试。表中只列出工具卡片，序号表示它们在这个节选里的相对次序。

| 序号 | 调用标识 | 归属标记 | 操作 |
| ---: | --- | --- | --- |
| 1 | `call_read_01` | 无 | 主代理读取运费函数 |
| 2 | `call_delegate_01` | 无 | 主代理委派调用方调查 |
| 3 | `call_search_01` | `call_delegate_01` | 子代理查找引用 |
| 4 | `call_test_01` | 无 | 主代理运行边界测试 |
| 5 | `call_read_02` | `call_delegate_01` | 子代理读取结算页 |
| 6 | `call_patch_01` | 无 | 主代理修正比较条件 |
| 7 | `call_test_02` | 无 | 主代理重新运行测试 |

第 4 项在两次子工具调用之间。按连续区间把第 3 至第 5 项全部归入调查，会把复现问题的测试也算给子代理。另一个容易混淆的地方是第 2 项。委派卡片在第 2 个位置出现，最终保存了调查结果，不能据此把调查结束时刻排在第 3 项之前。

恢复关系时可以通读两遍。第一遍在同一个请求内收集所有委派卡片，以 `toolCallId` 为键，同时记下它们在响应中的位置。第二遍逐项查看 `subAgentInvocationId`，把它与已经收集的键比较。只对应一张委派卡片时，就可以在该卡片下列出这项工作，并保留原来的位置。没有对应卡片或有多个候选时，先保留归属标记和原始片段，避免把它附在距离最近的委派上。

[嵌套委派的限制](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/tools/builtinTools/runSubagentTool.ts#L288-L307)还会考虑配置、当前深度与已有工具权限。允许嵌套时，一张委派卡片自身也可能带有父级归属标记。此时它的 `subAgentInvocationId` 用来找上一级，它的 `toolCallId` 用来找下一级。逐级展开时，若同一路径再度出现已经访问过的卡片，应停止展开并检查标识是否重复。

### 进度与返回结果

子代理产生的活动不全是工具卡片。[进度回调](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/tools/builtinTools/runSubagentTool.ts#L261-L285)会为代码块资源和钩子片段附加归属标记，把文本编辑或笔记本编辑直接交给当前聊天模型，并另外收集 Markdown 文字。主响应中因此可能同时留有带归属的资源片段和没有同样标记的编辑片段。要说明某个文件由谁修改，还应核实关联的工具、资源位置和编辑内容。

[返回结果的处理代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/tools/builtinTools/runSubagentTool.ts#L403-L437)会把收集到的 Markdown 合并并清理，再把结果文字写回委派卡片。正常结束却没有正文时，代码会给出无输出的提示。若子代理报告错误，工具可以提前返回错误说明，因而未必走到写入 `toolSpecificData.result` 的步骤。读不到该字段时，应继续检查卡片摘要、错误资料和主代理收到的结果。

[子代理专用数据类型](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/chatService/chatService.ts#L1342-L1382)还允许记录独立聊天的资源地址 `chatResource`，以及表示能否打开的 `isChatAvailable`。资源地址可能提前分配，能否导航到对应聊天仍要看提供方报告的状态。只保留委派卡片和子工具的记录，足以描述任务及所见活动，却未必包含一份能单独打开的完整子对话。

### 样本中的委派规模

匿名样本中有 9 份会话的 15 个请求包含 `runSubagent`，共计 31 次委派。31 张委派卡片都保留了任务说明和简短描述，24 张带有代理名称，30 张可以读到结果正文。按名称分组会漏掉没有名称的委派，按结果是否存在筛选也会损失已经发起的工作。

在这些请求中可以找到 1,774 张携带 `subAgentInvocationId` 的工具卡片，均能在同一请求中找到对应的委派。每次委派关联的工具数最少为 3，最多为 117。其中有 1,023 次读取文件、452 次查找文本、103 次查找文件、55 次列目录、58 次运行终端命令和 20 次应用补丁，其余 63 次属于其他工具。这组记录中没有观察到子代理继续委派的实例。

书店案例的节选只有一轮交谈、一次委派和七张工具卡片。七张卡片中有两张属于子代理，另外五张包含发起委派的那一张。统计整轮的工具活动时，子代理的两次操作已经包括在七张卡片之内。单独展开调查过程时，再从中取出这两张卡片，就能沿着「查找调用位置、阅读结算页、核实金额单位」的顺序读懂子代理交回的结论。

## 第十二章　文件编辑与检查点

### 编辑会话

书店的运费规则是满 100 元免运费。智能体读了 `src/price.ts`，把大于号改成大于等于号，随后运行测试。这段经历可以从三个地方观察。聊天记录保留了请求、工具调用和答复。编辑会话记录了编辑器跟踪的文件变化。工作目录里的文件呈现检查时的实际内容。三者有联系，保存的时间和覆盖范围各不相同。

在编辑器中打开差异视图，读者可以逐块审阅改动。在支持跟踪的会话中，保留改动会结束相应的待审状态，撤销改动会还原相应内容。聊天中的工具调用仍然可以读到。智能体也可以通过终端脚本改写文件，这些改动可能落在工作集的跟踪范围之外。[VS Code 的更改审阅指南](https://code.visualstudio.com/docs/agents/run/review-code-edits)区分了工作集与源代码管理视图能看到的变化。

以 `D:\Projects\bookshop` 为例，沿工作区的存储目录往下找，可以同时看到聊天文件和编辑目录。下例用占位符表示已经通过 `workspace.json` 核实的工作区目录名，其余标识与文件内容均为教学数据。

```text
%APPDATA%\Code\User\workspaceStorage\<工作区目录名>\
├── workspace.json
├── chatSessions\
│   └── 11111111-1111-4111-8111-111111111111.jsonl
└── chatEditingSessions\
    └── 11111111-1111-4111-8111-111111111111\
        ├── state.json
        └── contents\
            ├── 642e51f
            └── 010e1aa
```

同一工作区内，本地聊天文件去掉 `.jsonl` 后的名字与编辑目录名相同。[目录键的计算](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingOperations.ts#L137-L146)先尝试从本地会话资源中解出会话 ID。其他资源走另一条路径，取资源 URI 字符串的 SHA-1 摘要。因此，这个同名规则有适用范围。用工作区名和会话标题模糊搜索，容易把不同时间、不同目录中的同名任务拼到一起。

存储位置和保存条件也会影响能找到的材料。[空编辑状态的判断](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingSessionStorage.ts#L31-L63)同时检查初始文件、快照条目、操作、基线和带有请求 ID 的检查点。一个刚开始聊天、尚未跟踪任何文件的会话可以没有可供恢复的编辑内容。反过来，目录存在也只能作为继续读取的起点。有的状态只剩一个初始检查点，有的已有请求检查点却没有文件操作，这两种情况在磁盘上都可能表现为一份完整的 `state.json`。

### 文件快照

`state.json` 是一个完整的 JSON 对象。先读 `version`，再依次看初始文件内容、最近快照和时间线。[存储实现](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingSessionStorage.ts#L275-L309)接受版本 1 和 2，写出版本 2。这个版本号只描述编辑状态的存储格式，和聊天文件的版本分别演进。

下面从版本 2 的状态中摘出一个文件，暂时省略时间线、快照 URI 和遥测信息。

```json
{
  "version": 2,
  "initialFileContents": [
    ["file:///d%3A/Projects/bookshop/src/price.ts", "642e51f"]
  ],
  "recentSnapshot": {
    "entries": [
      {
        "resource": "file:///d%3A/Projects/bookshop/src/price.ts",
        "languageId": "typescript",
        "originalHash": "642e51f",
        "currentHash": "010e1aa",
        "state": 0
      }
    ]
  }
}
```

`initialFileContents` 是一组二元组，每组左边是资源 URI，右边是该资源在编辑会话中的初始内容索引。`recentSnapshot.entries` 按文件列出最近保存的编辑状态。其中 `originalHash` 给出这次比较的基准，`currentHash` 给出比较时的内容。示例只有一次改动，初始内容恰好与比较基准相同。连续接受改动并开始新的编辑后，仍应分别读取这两项。

[快照写入过程](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingSessionStorage.ts#L168-L220)把正文编码为字节，计算[摘要](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/base/common/hash.ts#L111-L129)，以 SHA-1 十六进制表示的前七位作为文件名。为了让读者能够逐字节复算，例中只给函数体的一行，行末有一个 LF，两个文件均使用 UTF-8，无字节顺序标记。下面用 JSON 字符串显示换行，实际文件没有外层引号。

```json
{
  "642e51f": "return subtotal > 100 ? 0 : 8;\n",
  "010e1aa": "return subtotal >= 100 ? 0 : 8;\n"
}
```

同一份正文可以被初始记录和快照同时引用。七位十六进制数只保留了 28 位信息，存在碰撞的可能。核对内容时，先在当前会话自己的 `contents` 里寻找文件，按原始字节重算前缀，再与编辑记录比较。把 LF 转成 CRLF，或顺手删去最后一个换行，都会改变结果。文件缺失时保留原来的索引并注明缺失，空文件本身也有独立的摘要。

`state` 记录文件在审阅流程中的位置。[ModifiedFileEntryState 枚举](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/editing/chatEditingService.ts#L375-L379)从零开始，依次为已修改、已接受、已拒绝。上例的 `0` 表示改动尚在审阅中。某些条目还有 `isDeleted`，用来区分文件删除与内容清空。即使条目已接受，也要另查 Git 记录才能确认是否提交。

检查一个被接受的文件时，可以把最近快照的内容、当前工作区的内容和最近一次 Git 提交中的内容放在一起比较。若前两项相同、第三项不同，可以确认快照保存的版本仍在工作区中，至于这个差异是否全部由智能体造成，还要沿请求检查具体操作。

### 文件基线

另设一个只为解释基线的例子。第一次把判定改成 `>=`，第二次把运费从 8 元改成 6 元。只比较整个会话的开头和结尾，会看到两个差异。要单独说明第二次请求的贡献，需要一份保留了 `>=` 和 8 元运费的文件，这就是第二次请求的文件基线。

[编辑会话开始接收流式修改时](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingSession.ts#L959-L977)，会检查当前文件和请求是否已经有基线。首次遇到这个组合才保存内容。`timeline.fileBaselines` 的键由资源 URI、两个英文冒号和请求 ID 拼成。下面保留第一项的关键字段，省去遥测信息与平台相关的 URI 缓存字段。

```json
[
  [
    "file:///d%3A/Projects/bookshop/src/price.ts::request-01",
    {
      "uri": { "scheme": "file", "path": "/d:/Projects/bookshop/src/price.ts" },
      "requestId": "request-01",
      "content": "return subtotal > 100 ? 0 : 8;\n",
      "epoch": 2
    }
  ]
]
```

这里的 `content` 已经包含正文。把它当成文件名去查 `contents` 会丢掉最有价值的起点。键中的 URI 经过了序列化，值中的 `uri.path` 则是路径分量。两者可以表示同一个资源。对于远程资源，还应同时核对 `scheme` 和 `authority`，只比较路径会遗漏主机差异。

### 文件操作

[文件操作类型](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingOperations.ts#L13-L94)规定了五种操作。每种都带有资源、请求 ID 和顺序编号 `epoch`。每读到一项，就把它作用于前一步得到的文件状态。

| `type` | 需要读取的内容 | 对文件状态的影响 |
| --- | --- | --- |
| `create` | `initialContent` | 从文件不存在转为存在，并写入初始内容 |
| `delete` | `finalContent` | 留下删除前的内容，文件转为不存在 |
| `rename` | `oldUri`、`newUri` | 沿旧地址追踪到新地址 |
| `textEdit` | `edits` | 将一批文本替换应用于修改前的文本 |
| `notebookEdit` | `cellEdits` | 按笔记本单元的结构执行编辑 |

书店案例中的 `timeline.operations` 只有一项。这里仍然只保留与还原有关的字段。

```json
[
  {
    "type": "textEdit",
    "uri": { "scheme": "file", "path": "/d:/Projects/bookshop/src/price.ts" },
    "requestId": "request-01",
    "epoch": 3,
    "edits": [
      {
        "range": {
          "startLineNumber": 1,
          "startColumn": 18,
          "endLineNumber": 1,
          "endColumn": 18
        },
        "text": "="
      }
    ]
  }
]
```

这里的行和列从 1 开始，列按 UTF-16 码元计数，结束位置不含在替换范围内。第 17 列是 `>`，第 18 列是空格。起点和终点相同表示插入，把 `=` 放在空格前即可得到新条件。一批里若有多处互不重叠的替换，应在同一个修改前版本上定位。手工演算时可以从靠后的范围开始，避免前面的插入改变后面的坐标。

### 检查点

检查点为编辑时间线提供可以返回的位置。把一次请求的回复展开，在 `response` 中可以找到形如 `{"kind":"undoStop","id":"stop-01"}` 的部件。回到同一会话的 `timeline.checkpoints`，用该请求的 `requestId` 和部件的 `id` 分别匹配 `requestId` 与 `undoStopId`。[创建检查点的代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingCheckpointTimelineImpl.ts#L215-L241)正是用这两个值检查已有记录。检查点还有自己的 `checkpointId`。读取价格文件的 `call_read_01` 属于工具调用，放到这两列里都无法定位检查点。

将前面的基线和操作放回时间线，得到下面的顺序。标签和标识已简化，保留了影响判断的字段。

```json
{
  "checkpoints": [
    { "checkpointId": "cp-0", "epoch": 0, "label": "初始状态" },
    { "checkpointId": "cp-1", "requestId": "request-01", "epoch": 1, "label": "修改运费条件" },
    { "checkpointId": "cp-2", "requestId": "request-01", "undoStopId": "stop-01", "epoch": 4, "label": "修改完成" }
  ],
  "currentEpoch": 5,
  "epochCounter": 5
}
```

`epoch` 表示编辑事件的先后。初始检查点占 0，请求起点占 1，文件基线占 2，插入操作占 3，停止点占 4。`epochCounter` 负责分配后续编号，`currentEpoch` 表示当前已经走到哪里。[可见范围的判断](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingCheckpointTimelineImpl.ts#L298-L334)使用严格小于。游标为 5 时，编号 3 的操作已经生效。把游标移到 3，编号 3 本身也在可见范围之外。回退后再记录新操作，时间线会从当前可见部分继续发展，因此编号之间可以有空缺。

[返回检查点时](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingCheckpointTimelineImpl.ts#L260-L291)，编辑器先处理跨越区间内的文件系统操作，再为受影响的文件重建内容，最后更新游标。这个次序可以用一次改名和一次替换来理解。若先把 `price.ts` 改名为 `shipping.ts`，随后才插入等号，回到改名前的检查点时必须同时恢复旧路径和对应文本。只还原文字会在新文件名下留下旧条件，只还原路径则会在旧文件名下留下新条件。

检查点不保存终端进程的全部副作用。运行测试产生的临时目录、脚本写入的数据库、已经发出的网络请求都需要各自的记录。离线核对时可以在内存中演算文件状态，无须在原工作区执行撤销或重跑命令。

### 核对练习

从示例的基线开始，分别取游标 3 和 5，算出订单金额为 99、100、101 元时的运费。游标为 3 时结果依次是 8、8、0 元，游标为 5 时为 8、0、0 元。只有中间一项变化。再对两个版本重算内容摘要，可以独立核对业务条件、文本坐标和快照引用。

在这批本地样本中，按工作区和会话 ID 找到 177 份同名的 `state.json`，全部为版本 2。只有 87 份含有操作。2,566 项操作由 2,300 项文本编辑、108 项创建和 158 项删除组成，文本编辑又包含 2,759 处替换。2,226 个 `undoStop` 部件全部能通过请求 ID 和停止点 ID 找到检查点。计数时要分别说明统计的是会话、操作、替换还是停止点。

把初始内容与最近快照引用的文件名按会话分别去重，共得到 1,447 个引用，均能重算出相同的七位前缀。相应目录中另有 2,132 个文件没有被这两处引用。仅凭目录清单无法确定它们对应哪次请求，也无法推断发生过多少次编辑。

## 第十三章　上下文管理

### 上下文窗口

智能体读过 `price.ts`，运行过一组测试，又请子代理检查其他运费入口。接下来，用户要求给 99.99 元和 100.01 元的订单补上小数金额的回归测试。为了完成这一步，模型需要知道免运费的条件、测试文件的位置和已有用例的写法。整份测试日志也许有上千行，真正有用的可能只有一处断言。

模型在一次调用中能够处理的信息量有限，这个范围称为上下文窗口。模型处理文本时使用的计数单位称为 Token。一个词、一个汉字和一段代码各自可以被切分成不同数量的 Token。系统指令、工具说明、历史对话、用户当前的要求和文件内容都可能占用空间。生成答案还需要可用的输出空间。随着工具结果不断返回，同一请求内的连续几次模型调用也会面对不同的上下文。

聊天历史按会话保存，上下文则按模型调用组织。读者在界面中仍能向上滚动到最初的消息，此时模型收到的早期内容可能已经缩短为一段摘要。反过来，模型可以收到产品注入的工具说明，聊天界面中未必逐条展示了这些说明。理解这种差异之后，便可以把上下文分成几个可核查的部分。

### 输入附件

用户可以在输入框里选择文件、拖入目录、附上选区或粘贴终端输出。[VS Code 的上下文说明](https://code.visualstudio.com/docs/chat/copilot-chat-context)还介绍了智能体通过搜索和读取工具自行收集资料的方式。工作区索引帮助定位相关内容，加入一个工作区并不意味着每次请求都携带其中的全部文件。

沿请求读取 `variableData.variables`，可以看到输入时附带的材料。前面的首次修复请求没有附件。假设第二次提问时开发者直接附加了价格文件，便可以读到下面这样的条目。文件标识只用来说明它与请求 ID 各有用途，URI 对象省去了本机缓存字段。

```json
{
  "requestId": "request-02",
  "variableData": {
    "variables": [
      {
        "kind": "file",
        "id": "file:///d%3A/Projects/bookshop/src/price.ts",
        "name": "price.ts",
        "value": {
          "scheme": "file",
          "path": "/d:/Projects/bookshop/src/price.ts"
        }
      }
    ]
  }
}
```

先读 `kind`，才能确定 `value` 的含义。示例中的 `file` 直接给出资源地址。另一种常见形式把地址放在 `value.uri`，同时用 `value.range` 标明文件内的选区。两者都可显示为 `price.ts`，所指的材料却分别是一个文件和其中一段。附件自身的 `range` 还可能指输入框内引用文字所在的位置。解释坐标之前，要保留字段的完整路径。

在本地样本的 410 个附件中，有 113 个属于 `file`。其中 27 个直接以 URI 为值，86 个同时含有 `uri` 和 `range`。其余类型包括 `workspace`、`promptFile`、`image`、`paste` 和 `generic`。图像可能有 MIME 类型，粘贴内容可以带来源信息，自动加入的材料还可能有 `automaticallyAdded`。附件总数无法换算成用户手工选择文件的次数。

### 响应引用

读完输入，再看同一个请求中的 `contentReferences`。这是生成响应过程中报告的引用。依据[引用类型的定义](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/chatService/chatService.ts#L112-L162)，下面摘录其中两个成员，省略其他可选信息。

```typescript
reference: URI | Location | IChatContentVariableReference | string;
kind: 'reference';
```

`reference` 可以直接给出 URI，带具体位置，也可以用变量名包装一个值，或者只是一段字符串。下面的例子中，第一项引用价格文件，第二项保留了附件变量名。

```json
{
  "contentReferences": [
    {
      "kind": "reference",
      "reference": { "scheme": "file", "path": "/d:/Projects/bookshop/src/price.ts" }
    },
    {
      "kind": "reference",
      "reference": {
        "variableName": "price.ts",
        "value": { "scheme": "file", "path": "/d:/Projects/bookshop/src/price.ts" }
      }
    }
  ]
}
```

这里有两个条目，只出现一个文件地址。统计引用条目时保留两项，统计不同文件时才能合并。带有位置的引用还要保留范围，否则同一文件里的两段代码会失去区别。若有 `options.status.kind`，值 1、2、3 分别表示完整、部分和省略。状态缺失时，不能把它自动填成完整。

`usedContext` 是另一项可选记录，可以按文档保留地址、版本和范围。即使没有这个字段，仍然可以从附件、引用和读取工具中查到材料。样本里有 230 个请求带有非空附件列表，其中 145 个也有非空引用列表，另有 85 个没有响应引用。全部请求合计留下 433 个引用，按外形可分为 329 个直接 URI 和 104 个变量引用。

### 工具返回的材料

`call_read_01` 的参数说明智能体打算读取哪个文件、哪个范围。与它对应的结果才说明这次读取实际返回了哪些内容。若结果是文件不存在，输入参数里仍有路径，引用列表里也可能出现这个文件。仅凭两处路径相同就把它记作已读，会掩盖这次失败。

继续沿着书店任务检查，可以建立下面的记录。每一行都给出验证一项结论所需的最短证据。

| 观察到的材料 | 可以确认的事实 | 仍需核对的部分 |
| --- | --- | --- |
| `variables` 中的文件项 | 组织请求时带有文件附件 | 是整个文件还是选区 |
| `contentReferences` 中的路径 | 响应报告了这个资源 | 内容是否被截短或省略 |
| `call_read_01` 对应的成功结果 | 读取工具返回了指定片段 | 下一次模型调用保留了多少 |
| 终端结果里的断言和退出码 | 这一轮测试的执行情况 | 运行时使用的文件版本 |
| 子代理返回的核查结论 | 父任务得到了这段报告 | 子代理内部读取了哪些原文 |

文件内容本身也有时效。第一次读取时价格条件还是 `>`，编辑后运行测试时已经是 `>=`。如果只按路径去重，容易把两次观察混在一起。按请求、轮次和调用顺序标明材料产生的时点，才能区分旧代码、建议改法和实际结果。

### 历史摘要

当早期对话占用过多空间时，扩展可以先生成摘要，用较短的文字承接后续任务。摘要往往保留目标、已经完成的步骤、重要结论和待办事项。完整命令输出、文件细节与例外条件可能在这个过程中丢失。对运费修复而言，摘要中保留「满 100 元」比只写「修复阈值」更有帮助。

在 `result.metadata` 里，`summaries` 保存摘要记录。每项的 `toolCallRoundId` 指向摘要覆盖到的工具调用轮次。生成摘要的请求和被概括的最后一轮可能分属两次请求。为了看清这个关系，下面把一次长对话缩成两个请求，仅保留有关联作用的字段。首个请求的最后一轮标为 `round-03`，第二个请求刚开始就需要整理历史。

```json
{
  "requests": [
    {
      "requestId": "request-01",
      "result": {
        "metadata": {
          "toolCallRounds": [
            { "id": "round-01" },
            { "id": "round-02" },
            { "id": "round-03" }
          ]
        }
      }
    },
    {
      "requestId": "request-02",
      "result": {
        "metadata": {
          "toolCallRounds": [{ "id": "round-04" }],
          "summaries": [
            {
              "toolCallRoundId": "round-03",
              "text": "已将满 100 元免运费的条件改为 >=，已有测试通过，仍需补充小数金额的用例。",
              "source": "foreground",
              "outcome": "success",
              "summarizationMode": "full",
              "numRounds": 3,
              "numRoundsSinceLastSummarization": -1,
              "durationMs": 1560,
              "usage": {
                "prompt_tokens": 16200,
                "completion_tokens": 85,
                "total_tokens": 16285
              }
            }
          ]
        }
      }
    }
  ]
}
```

从第二个请求读出 `round-03`，在本次请求中只能找到 `round-04`。继续沿同一会话向前查，便能定位第一次请求的末轮。此处应比较 `toolCallRounds[].id`。用读取文件的 `call_read_01` 去查会把一次工具调用误作整轮，使用 `request-01` 则只能定位到请求。

[扩展选择摘要边界的代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/extensions/copilot/src/extension/prompts/node/agent/summarizedConversationHistory.tsx#L1064-L1084)给出了一种具体情形。当前请求已有多轮时，先留下最新一轮，从前一轮向前概括。当前只有一轮或尚无轮次，且存在历史时，可以把上一次请求的末轮作为边界。示例中生成摘要时尚未出现 `round-04`，所以参与计数的只有三轮。最终写入的请求已经包含新一轮，两个时点看到的数组长度自然不同。

### 摘要的恢复

扩展可以把摘要文字附到对应轮次的 `summary` 上。[附加摘要时](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/extensions/copilot/src/extension/prompts/node/agent/summarizedConversationHistory.tsx#L538-L561)，先找当前轮次，再向前查历史。先前请求的轮次在内存中可以更新，原先保存的记录未必已经带有这段文字。读取时需要同时考虑 `metadata.summaries`、旧形态的 `metadata.summary` 和轮次上的 `summary`，分清记录所在的位置和它所概括的范围。

[重新组织历史时](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/extensions/copilot/src/extension/prompts/node/agent/summarizedConversationHistory.tsx#L323-L366)，扩展从后向前寻找已有摘要，将边界之后的轮次恢复为时间正序，把摘要放到这些轮次前面。套用示例，下一步可以先读这段免运费修复摘要，再读 `round-04` 的新结果。此前三轮仍然可以保存在会话文件中。如果把摘要与前三轮的全部原文一起拼成下一次输入，就重复了已经概括的内容。

`source` 用于区分前台与后台，`outcome` 表示本次摘要处理的结果，`summarizationMode` 记录采用的方式。`durationMs` 和 `usage` 属于生成摘要这件事。例中的 16,285 是本次摘要调用的输入与输出之和，既不能当作节约的 Token 数，也不能直接替代整理之后的上下文长度。

[轮次计数逻辑](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/extensions/copilot/src/extension/prompts/node/agent/summarizedConversationHistory.tsx#L989-L1009)把当前与历史轮次相加得到 `numRounds`。它还从最近一轮向前查找先前的摘要，得到该边界之后的轮次数。`numRoundsSinceLastSummarization` 为 0 表示刚好在最新一轮找到摘要，值为 -1 表示在参与计算的轮次中没有找到。样本中有 16 项取 -1，做平均值时应将这种标记单独列出。

### 核对练习

在同一会话内把每个轮次 ID 和所在请求记成一张表。逐个读出摘要目标，分别记录当前请求命中、更早请求命中、找不到和存在多个候选这四种结果。缺少目标时保留摘要原文与来源，避免按照相邻位置补配。不同会话即便有相同的轮次 ID，也应分开查找。

样本中有 41 个请求带有非空 `summaries`，共 42 项。只查当前请求能定位 28 项，其余 14 项都在更早的请求中找到。扩大到各自所在的会话后，42 项均只有一个匹配轮次。另有一项单数形式的 `metadata.summary`，不计入这 42 项。读者用示例复算时会得到当前请求命中 0 项、更早请求命中 1 项，摘要目标与请求边界之间的关系也随之明确。

## 第十四章　Token 用量与耗时

### 一次调用与一次请求

书店的运费修复只需要用户发送一次请求。模型先决定读取源文件，得到内容后提出修改，看到测试结果后再给出结论。这个过程可以包含多次模型调用。用户最后读到的几行答复，只占模型输出的一部分。

每次调用都会组织输入，也会产生输出。输入中可能再次出现此前的代码和对话，输出中可能含有发给工具的参数。重复出现的文本会占用不同调用各自的输入空间。比较 Token 数时，先确定范围是一次调用、一次请求还是整个会话，再确定数字表示输入、输出还是上下文容量。

[工具调用循环中的用量上报](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/extensions/copilot/src/extension/intents/node/toolCallingLoop.ts#L1961-L1998)把模型服务返回的 `prompt_tokens` 和 `completion_tokens` 转成 `promptTokens` 和 `completionTokens`。此刻两者都属于这一次调用。用量送进 VS Code 的响应模型后，输出数会经历一次累计。相同的字段名出现在上报对象和保存后的请求中，读法随之发生变化。

### 请求里的用量

假设一次请求有三次成功的模型调用，每次都上报了用量。先按发生顺序列出教学数据。

| 调用 | 本次输入 | 本次输出 | 截至此时的累计输出 |
| --- | ---: | ---: | ---: |
| 决定读取价格文件 | 8,000 | 120 | 120 |
| 生成修改和测试调用 | 9,200 | 240 | 360 |
| 解释测试结果 | 10,400 | 160 | 520 |

假设最后一次调用已知，且没有其他用量报告，保存后的请求可以呈现以下字段。这里省略与计数无关的内容。

```json
{
  "requestId": "request-01",
  "promptTokens": 10400,
  "completionTokens": 520,
  "lastCallCompletionTokens": 160,
  "outputBuffer": 4096,
  "result": {
    "metadata": {
      "promptTokens": 10400,
      "outputTokens": 160
    }
  }
}
```

`promptTokens` 保留最近一次调用的输入，`completionTokens` 保留响应模型得到的累计输出，`lastCallCompletionTokens` 在最后一次输出单独可知时写入。把 10,400 和 160 相加得到末次调用的 10,560。把三次输入相加得到 27,600，再加累计输出 520，才得到这三次调用合计的 28,120。

如果只留下上面的 JSON，前两次输入就无法分别求出。将 10,400 和 520 相加虽然能得到 10,920，这个数混合了末次输入和累计输出，不能表示三次调用中的任何一次，也无法表示整次请求的消耗。离线统计可以如实写成「末次输入 10,400，累计输出 520，前序输入未知」。

[响应模型累计用量时](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L1896-L1928)，会处理同一次调用多次上报的情况。第一次报告给出输入和输出，稍后的报告补充上下文构成或费用。如果前后两次上报的输入数、输出数、输出缓冲量都相同，后来的补充通常不会再次增加输出计数。由此也有一个限制。恰好连续两次调用的这三个数完全一样时，模型可能把后一次当成前一次的补充。保存的累计值适合说明产品记录到的用量，不能据此恢复一张无遗漏的逐次调用清单。

[旧记录的恢复过程](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L3513-L3526)还区分了能否单独确认末次输出。缺少 `lastCallCompletionTokens` 时，编辑器在部分路径下会暂用累计输出初始化内部对象，同时保留末次值未知的标记。读者在原文件中遇到缺失值，应延续这种区分。

### 上下文占用

`outputBuffer` 在这条本地调用路径上来自模型端点的 `maxOutputTokens`。示例中为生成输出预留的量是 4,096，实际最后一次只输出 160。将预留量当成实际产生的文本，会显著放大输出统计。

`promptTokenDetails` 将提示内容按类别和标签拆开。每项的 `percentageOfPrompt` 表示该部分占提示的百分比。下面用两个自拟标签说明读法，省略其他类别。

```json
{
  "promptTokens": 10400,
  "promptTokenDetails": [
    { "category": "System", "label": "系统指令", "percentageOfPrompt": 12 },
    { "category": "System", "label": "工具说明", "percentageOfPrompt": 18 }
  ]
}
```

以末次输入为基数，工具说明约占 1,872 个 Token。这是由百分比反推的估计。统计口径与舍入都会影响结果。样本里 536 组明细中，330 组相加刚好为 100，112 组低于 100，94 组高于 100。保留原始数字可以让读者检查偏差。把每组都强制换算到 100，会掩盖明细没有完整覆盖输入的可能性。

[用量接口](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/chatService/chatService.ts#L171-L219)还允许提供 `contextUsage.currentTokens` 和 `contextUsage.tokenLimit`。如果某次报告分别给出 12,000 和 48,000，便可得到 25% 的窗口占用率。这里的分母是上下文容量，前面两个标签的分母是提示内容。一次摘要可以降低当前占用，同时产生新的模型调用费用。窗口占用下降与累计用量增长可以同时发生。

### 子代理与模型汇总

假设主智能体委派子代理查找其他免运费入口。子代理也会调用模型，可能使用与主任务不同的模型。把父请求的输出和所有子任务的输出一律相加，会遇到两种不同的统计口径。

在上述本地工具调用循环中，子代理走单独的上报路径。扩展可以把它的累计额度传给子代理工具，同时在该次报告中把两个 Token 数填为零，让父请求的上下文显示保持独立。这里的零说明这份报告只传递费用信息。不能据此断言子代理没有处理文本。

另一种会话提供方可以通过 `modelTotals` 直接报告整次请求按模型划分的用量。下例根据官方接口改写，专门用来说明汇总规则。本批本地样本没有出现这个字段。

```json
{
  "modelTotals": [
    { "model": "model-a", "inputTokens": 27600, "cachedTokens": 6000, "outputTokens": 520 },
    { "model": "model-b", "inputTokens": 3200, "cachedTokens": 500, "outputTokens": 110 }
  ]
}
```

这个分支的定义已经把子代理调用纳入整次请求。按模型相加得到输入 30,800、输出 630，缓存量单独列为 6,500。响应模型优先采用各模型的输出合计。如果请求上已有 `completionTokens: 630`，再加子代理的 110 就会重复。`latestModelCall` 描述最近一次调用，它甚至可能来自子代理，适合解释单次行为。

`copilotCredits` 记录产品上报的使用额度，单位与 Token 不同。当前请求费用、子代理费用和会话累计费用还可能互相包含。[会话费用的计算](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L3102-L3125)比较各请求费用之和、已上报的会话累计值中的最大值和会话费用信息，取三者的较大值。若请求依次保存了会话累计值 2、5、7，最后一项已经覆盖先前的累计值，三项相加得到的 14 没有对应的计费范围。

### 时间戳与时长

工具卡片 `toolInvocationSerialized` 的 `startedAt` 和 `completedAt` 记录执行的起止时刻。只有两者都有效且完成时间不早于开始时间时，才显示耗时。同一请求中，模型提议能唯一匹配到一张工具卡片且调用信息一致时，提议行复用卡片的计时，时间轴和统计只计一次执行。缺少匹配时保留空值。

模型轮次的 `toolCallRounds[].timestamp` 只提供记录时刻。下一轮之前还可能执行工具或等待用户输入，因此不使用相邻轮次的间隔推算耗时。

时间戳把事件放在时间线上，时长表示两个时点之间的间隔。两者都可以用毫秒表示。以下另设一个包含等待时段的计时例子，字段取自本地操作日志的结构，时间戳为合成数据。

```json
{
  "requestId": "request-timing",
  "timestamp": 1780000000000,
  "responseTimestamp": 1780000000120,
  "modelState": { "value": 1, "completedAt": 1780000014120 },
  "timeSpentWaiting": 1780000000120,
  "elapsedMs": 11000,
  "result": {
    "timings": {
      "firstProgress": 850,
      "totalElapsed": 13800
    }
  }
}
```

请求时间与响应对象的起始时间相差 120 毫秒。从响应起点到 `modelState.completedAt` 相差 14,000 毫秒。从请求起点到完成则相差 14,120 毫秒。`responseTimestamp` 可以很接近请求创建时间，因为响应对象先建立，文字和工具事件随后才陆续到达。

`elapsedMs` 是工作台记录的经过时间。若已有显式提供的时长，保存时优先使用。否则在有完成时间的情况下，用完成时点减去经过确认等待调整的响应起点，结果最小取零。[等待时间的累计逻辑](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L1752-L1769)在等待用户确认结束后，把这段等待加到调整后的起点上。示例的 11,000 毫秒与自然经过的 14,000 毫秒相差 3,000 毫秒。这个差值与一次三秒确认等待相容，单凭差值还无法确定原因。

### 两种写入路径

这里需要专门核对 `timeSpentWaiting`。固定版本的[聊天操作日志适配器](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionOperationLog.ts#L151-L177)中有下面两行，省略了中间的其他字段。

```typescript
responseTimestamp: Adapt.v(m => m.response?.timestamp),
timeSpentWaiting: Adapt.v(m => m.response?.timestamp),
```

两个字段取自同一个时间戳。例中的 `1780000000120` 表示时点，把它从经过时间中扣除会产生一个巨大的负数。本地 557 条请求无一例外地满足这两个值相等。因此，不能用这一批日志中的 `timeSpentWaiting` 计算用户等待总时长。遇到其他版本或其他来源的 JSON，应重新核实写入代码。

[响应对象直接转成 JSON 的路径](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatModel.ts#L2081-L2103)则会把已经累计的等待时长与仍在进行的确认等待相加。它还会把尚在进行或等待输入的状态转成带有当下时间的取消状态。操作日志适配器读取的是响应当时的 `stateT`。[响应状态枚举](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/chatService/chatService.ts#L1968-L1974)中 0 到 4 依次表示进行中、完成、取消、失败和需要输入。示例的 1 表示完成。若在另一份序列化材料中读到 2，还应核对保存时任务所处的阶段，避免把状态转换直接解释为用户主动取消。

### 首次进度

`result.timings` 来自扩展宿主的另一只计时器。[响应流创建时](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/api/common/extHostChatAgents2.ts#L44-L69)开始计时，读取结果时给出 `totalElapsed`。[首次进度的条件](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/api/common/extHostChatAgents2.ts#L117-L121)包含普通 Markdown 内容、带漏洞信息的 Markdown 内容和开始调用工具。若智能体先启动读取工具，`firstProgress` 可以早于第一段可见答案。

示例中的 850 毫秒表示扩展响应流第一次报告符合条件的进度。13,800 毫秒表示这只计时器读出的总经过时间。它们都以流创建为起点，不能再把 850 加到 13,800 上。模型服务若单独报告 `latestModelCall.timeToFirstTokenMs`，该值只说明相应模型调用的首个 Token 延迟。

### 核对练习

对一份本地会话，先按请求列出末次输入、累计输出和末次输出，缺失项留空。再分别记录响应起止时点、`elapsedMs` 和扩展的 `totalElapsed`。最后统计每列有多少条可用记录。这样可以避免用缺失字段补出的零拉低平均值。

样本中的 557 条请求包含 16 条标为 `isSystemInitiated` 的请求。536 条同时有 `promptTokens` 和 `completionTokens`，只有 95 条提供了 `lastCallCompletionTokens`。在这 95 条中，87 条的末次输出小于累计输出，8 条相等。另有 508 条可以同时比较请求和 `result.metadata` 中的两组数字，输入数全部相等，输出数只有 35 条相等。两个位置的数字应分别保留，不能作为两笔消耗相加。

耗时方面，556 条有 `elapsedMs`，549 条有 `totalElapsed`，532 条有 `firstProgress`。能同时比较完成时点与 `elapsedMs` 的 552 条中，461 条的 `elapsedMs` 等于完成时点减响应起点。其余 91 条仍要保留各自的计时口径。读者用上面的合成请求演算，会得到一条存在差值的记录，同时发现没有可信的独立等待时长可以解释这个差值。

## 第十五章　会话类型与运行环境

### 会话列表

开发者在 VS Code 中看到三项工作。第一项是上周在聊天视图里完成的运费修复。第二项来自昨晚在终端中打开的 Copilot CLI。第三项在云端准备配送服务的修改。三项工作都能出现在会话列表中，点击后也都可以看到提问和回答。

列表负责发现和打开这些工作。为了定位原始数据，可以为每项工作分别记下四个方面。

| 观察方面 | 书店项目中的一种取值 | 可以帮助判断的内容 |
| --- | --- | --- |
| 查看入口 | VS Code 聊天视图 | 从哪个界面读到这段历史 |
| 会话类型 | `local` | 工作台应采用哪一类会话处理机制 |
| 工作环境 | 本机 `D:\Projects\bookshop` | 文件读取、修改和终端命令作用在哪里 |
| 模型选择 | 请求的 `modelId` | 这次请求记录的模型选择 |

查看入口可以改变。根据 [VS Code 会话管理说明](https://code.visualstudio.com/docs/agents/run/sessions/manage-sessions)，受到支持的会话可以在编辑器和 Agents 窗口之间切换。同一项工作在两个窗口出现，可以仍然只有一个会话身份。相反，在同一个窗口新建两项工作，即使模型、标题和目录完全一致，也可能拥有不同的身份。

### 类型标识

在固定版本的 [`SessionType` 定义](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/chatSessionsService.ts#L417-L455)中，可以找到下面几组字符串。这里摘出其中四项，保留命名空间内的常量写法。

```typescript
export const Local = 'local';
export const CopilotCLI = 'copilotcli';
export const AgentHostCopilot = 'agent-host-copilotcli';
export const CopilotCloud = 'copilot-cloud-agent';
```

资源 URI 中存放类型的位置与所用协议有关。[`getChatSessionType`](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatUri.ts#L96-L121)将 `vscode-chat-editor` 归入本地类型。遇到 `vscode-chat-session` 时，它读 authority，缺少该值时回退到 `local`。对其他资源，它取协议名。这个分类步骤本身不会校验目标文件存在，也不会把所有路径都当作 Base64 解码。

| 类型值 | 识别线索 | 接下来核对的材料 |
| --- | --- | --- |
| `local` | 工作台本地会话 | 对照工作区索引和本地正文，检查请求的参与者 |
| `copilotcli` | Copilot CLI 会话类型 | 核实 CLI 使用的数据目录、会话标识和事件文件 |
| `agent-host-copilotcli` | Agent Host 承载的 Copilot | 确认宿主所在环境及其管理的会话资源 |
| `copilot-cloud-agent` | Copilot 云端提供方标识 | 查找远端任务及其记录 |
| `cloud-sandbox` | 云端沙箱目标 | 识别沙箱工作区及可重新连接的任务 |
| `agent-host-claude` | Agent Host 承载的 Claude | 核对 Claude 运行环境和该会话的来源 |
| `agent-host-codex` | Agent Host 承载的 Codex | 核对内置集成与宿主管理的会话 |
| `openai-codex` | Codex 扩展对应的类型 | 核对扩展提供的会话资源 |

这些字符串属于这个版本的实现。远程宿主还可以构造带 `remote-` 前缀、含目标地址和提供方的标识。遇到不在表中的值应原样保留。当前代码声明了某个类型，也不保证特定用户的选择器中一定有这个选项。

### 两个空的外部条目

前面的工作区核对留下 5 个未匹配到本地正文的索引项。其中 3 个属于本地空项。再看另 2 个，两者都带有 `isExternal` 和 `isEmpty`，资源的协议名都是 `agent-host-copilotcli`，路径都以 `/untitled-` 开头。将真实标识替换后，其中一项具有下面的形状。

```json
{
  "sessionId": "agent-host-copilotcli:/untitled-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "isExternal": true,
  "isEmpty": true
}
```

[索引生成代码](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatSessionStore.ts#L870-L895)根据资源能否解出本地会话标识来设置 `isExternal`。再看 [`getNewChatSessionResource`](https://github.com/microsoft/vscode/blob/661626d0e72f97806550790a98fb87116c9db825/src/vs/workbench/contrib/chat/common/model/chatUri.ts#L108-L121)，非本地类型可以先得到一条临时的未命名资源。于是这两项能够说明工作台为 Copilot 宿主保留过空白项，尚无依据据此增加两次已提交的对话。

这个例子也解释了排查顺序。若先截下 URI 最后的 UUID，立刻去 `chatSessions` 里找同名文件，找不到时很容易误报丢失。先看类型和未命名标志，就能把这两项从需要寻找工作台正文的集合中划出去。

### Copilot CLI

Copilot CLI 是可以在终端中独立使用的命令行程序。集成终端嵌在 VS Code 窗口中，里面启动的命令仍可以维护自己的历史。以 CLI 的[配置目录说明](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference)为准，用户级根目录通常是 `~/.copilot`，环境变量 `COPILOT_HOME` 可以改变它。读取时应以启动该程序的用户和环境为准。

在同一台 Windows 电脑的默认目录里，实际看到了三个会话子目录，其中两个有 `workspace.yaml`，三个目录的直接子项中都没有 `events.jsonl`。下例只列出核对过的层次，目录名已经替换。未列出文件的目录仍可能含有其他材料。

```text
C:\Users\demo\.copilot\
├── session-store.db
└── session-state\
    ├── bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb\
    │   └── workspace.yaml
    ├── cccccccc-cccc-4ccc-8ccc-cccccccccccc\
    │   └── workspace.yaml
    └── dddddddd-dddd-4ddd-8ddd-dddddddddddd\
```

GitHub 将 `session-state/<会话标识>/events.jsonl` 描述为保存会话事件的位置，也列出了跨会话使用的 SQLite 数据库 `session-store.db`。在这批本地材料中，只读查询该数据库的 `sessions` 表得到 2 行，`turns` 表得到 0 行。把 `sessions.id` 与三个目录名精确比较，没有一个相同。与工作台两条 `untitled-` 路径的末段也没有匹配。

同样的数字 2 在文件目录、数据库和工作台里各出现了一次。标识核对没有建立联系，应分别报告这三组结果。缺少事件文件的原因也不能从目录树确定。若在另一台机器上找到 `events.jsonl`，先查看首条记录的字段与事件格式。仅凭 `.jsonl` 后缀，无法推断它接受本地聊天文件的 Initial、Set、Push 和 Delete 四种操作。

### 后台会话与宿主

后台运行描述任务在开发者切换到其他工作后仍能继续。普通 Local 会话的执行依赖编辑器窗口。根据 [Agent Host 的体系结构](https://code.visualstudio.com/docs/agents/concepts/agent-host)，支持独立宿主的运行机制可以把任务交给另一个进程。只要相应的宿主还在运行，关闭一个显示该任务的窗口后，工作仍有机会继续。

宿主可以在本机、远程计算机或开发容器里。假设在本机编辑器中看到了 `npm test -- price`，工作区实际打开在容器中。测试读取的是容器环境中的目录和依赖。此时本机终端里的 Node.js 版本、当前分支和工作目录都不能直接用来解释测试结果。应先确定命令执行环境，再核对那里的代码和工具版本。

有些任务还会单独创建 Git 工作树（worktree）。工作树允许同一仓库的几组工作文件分别保留修改。智能体在独立工作树里改好了价格函数，开发者原先打开的目录仍可能保留旧条件。核对结果时，仓库地址相同只能说明它们有关联，还需要工作树路径、分支或提交等信息。

### 云端任务

新版 VS Code 中，Cloud 可以作为 Copilot 的执行目标。任务在托管环境中的工作区处理，开发者从客户端观察进度。[运行方式比较](https://code.visualstudio.com/docs/agents/run/agent-harnesses)将这一点与本机执行分开说明。历史资料中还可能出现由云端智能体处理的仓库任务。应按实际资源识别它们，保留相应的任务地址和远端标识。

例如开发者提交了「调整配送规则」的云端任务，本地只保存了描述、一个任务链接和返回的修改摘要。可以确认任务被引用。要证明远端实际运行了测试，应查看任务日志中给出的命令和结果。要确认某项修改已进入目标分支，还要核对最终提交与合并记录。本机没有 `chatEditingSessions` 快照，不能据此否定远端发生过编辑。

### Claude 与 Codex

模型、运行机制和查看入口的差别，在 Claude 与 Codex 上尤其明显。在 Copilot 请求中选用一个 Claude 模型，可以得到带有该模型名称的请求。通过 Claude 运行机制启动任务，则由相应的智能体实现组织工具与历史。把请求中的模型名称直接当作会话类型，会把这两种情况合在一起。

同样，内置 Codex 集成与 OpenAI Codex 扩展可以有不同的类型值。VS Code 还可以[发现其他客户端已有的会话](https://code.visualstudio.com/docs/agents/run/sessions/manage-sessions)。若一段 Codex 历史先在终端创建，后来在编辑器打开，调查笔记应分别记录创建依据和查看入口。存在可核实的原生会话标识时，才适合把两处材料关联起来。

切换界面、继续原会话和交接任务也需要分别处理。交接可以将已有的对话内容带到目标会话，因此目的地的开头可能再次出现原来的运费要求。先保存双方的标识和交接证据，再判断哪些是继承的上下文，哪些是在目的地新发出的请求。重复文字只能用来寻找候选关系。

### 调试材料

聊天历史的主要用途是恢复工作。调查单次模型调用时，可以另外查看 [Agent Debug Log](https://code.visualstudio.com/docs/agents/agent-troubleshooting/chat-debug-view) 提供的调试信息。可用内容取决于运行机制、记录设置和保留情况。尤其是需要预先开启的记录，事后打开开关无法补回之前的详细输入。

调试材料可能含有完整提示、源代码、文件路径、终端输出和工具参数。做统计时只保留必要的计数与关联关系。编写公开实例时应同时替换路径、请求标识、派生 URI 和工具参数中的同一份内容，并重新计算受影响的摘要。下面的综合练习即采用这种处理方式。

## 第十六章　综合解析实例

### 一份 272 行的会话

先读一份真实文件的匿名统计。文件占 5,591,060 字节，共 272 条记录。其中 1 条是初始快照，171 条是属性赋值，100 条是数组操作。下文保留原始行号、操作顺序和数量，省去任务文字、路径、标识以及所有工具参数。

第 1 行的请求数组为空。第 17、173、199 行各加入一个请求。这三个位置首次出现时，响应已经分别有 9、1、6 个片段。若只检查专门以 `response` 为目标的后续操作，一开始就会漏掉 16 个片段。

取第一轮工作的一小段。表中「保留」列是应用 `i` 后、追加 `v` 前的长度。未提供 `i` 时保留全部原有元素。

| 文件行 | 原长度 | `i` | 保留 | 加入 | 新长度 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 24 | 9 | 省略 | 9 | 17 | 26 |
| 25 | 26 | 省略 | 26 | 10 | 36 |
| 26 | 36 | 省略 | 36 | 10 | 46 |
| 27 | 46 | 省略 | 46 | 5 | 51 |
| 28 | 51 | 省略 | 51 | 15 | 66 |
| 29 | 66 | 省略 | 66 | 5 | 71 |
| 33 | 71 | 9 | 9 | 69 | 78 |
| 37 | 78 | 72 | 72 | 13 | 85 |

第 33 行一次带来了 69 个片段，响应只增长了 7 个位置。计算时，先从 71 退回到 9，原有的 62 个位置被替换，再接上 69 个。到第 37 行，又有 6 个位置被替换，净增长仍是 7。省去的行没有改变这段表中使用的响应长度。

把这项运算推广到三个请求，专门写入响应数组的操作一共送入 1,605 个片段，尾部替换一共去掉 711 个。连同三个请求创建时已有的 16 个，最终得到 `16 + 1,605 - 711 = 910` 个片段。去掉的 711 是数组位置的累计数，同一个位置可以被多次改写。

### 状态变化

第一个请求在第 17 行进入进行中状态。第 82 行需要输入，第 84 行回到进行中，第 154 行完成。第二个请求从第 173 行的进行中到第 193 行的完成。第三个请求从第 199 行开始，在第 224、226 行又出现了一次等待输入和恢复，最后在第 268 行完成。

这些位置可以标出保存顺序。第 82 行到第 84 行之间相隔两行，无法据此推算用户等了几秒。进一步观察文件末尾，还会发现完成状态出现之后仍有四条记录。

| 行号 | 第三个请求中的目标 | 读到的变化 |
| ---: | --- | --- |
| 265 | `result` | 保存结果及元数据 |
| 266 | `responseMarkdownInfo` | 更新 Markdown 代码块相关信息 |
| 267 | `followups` | 更新后续建议 |
| 268 | `modelState` | 状态值变为 1 |
| 269 | `completionTokens` | 保存输出数 |
| 270 | `promptTokens` | 保存输入数 |
| 271 | `elapsedMs` | 保存经过时间 |
| 272 | `response` | 保留前 271 项，重新写入最后一项 |

最后一行执行前后，第三个请求的响应长度都是 272。这里与文件总行数相等纯属巧合。若程序第一次遇到完成标志就停止处理本轮，既会错过用量，也会漏掉最后一处内容变化。处理完整个文件，才能核对最终对象。

### 三个请求的对照

先按请求统计响应，再单独读取结果元数据。表中子工具指带 `subAgentInvocationId` 的工具卡片。委派、子工具和终端都是对已有卡片的分类，终端也可能属于某次委派。

| 请求次序 | 响应片段 | 工具卡片 | 委派 | 子工具 | 终端 | `toolCallRounds` 项 | 其中的工具调用 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 第一轮 | 606 | 341 | 8 | 239 | 59 | 42 | 101 |
| 第二轮 | 32 | 23 | 0 | 0 | 0 | 4 | 14 |
| 第三轮 | 272 | 99 | 1 | 48 | 39 | 28 | 54 |
| 合计 | 910 | 463 | 9 | 287 | 98 | 74 | 169 |

在响应数组每次新增的 `v` 中直接数工具卡片，会数到 903 张。还原后只有 463 张，其中 287 张属于子代理，另外 176 张没有子代理归属标记。主请求元数据列出的 169 项工具调用与 176 也有差异。只有继续比较调用标识、名称和结果，才能逐项判断对应关系。两列相差 7 不能证明丢了 7 次调用。

这份文件里碰巧还有另一个 169，即响应里名为 `copilot_readFile` 的卡片数。前一个 169 是三轮元数据中各种工具的合计，后一个 169 是按一种工具名称筛选的结果。两个数值相等也无法建立调用之间的对应关系。

| 请求次序 | `undoStop` | 关联的文件操作 | 摘要条数 | `promptTokens` | `completionTokens` | `elapsedMs` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 第一轮 | 53 | 78 | 0 | 153,124 | 29,281 | 3,783,038 |
| 第二轮 | 0 | 0 | 2 | 115,765 | 3,175 | 416,103 |
| 第三轮 | 38 | 49 | 0 | 154,043 | 20,566 | 1,360,074 |

编辑时间线共有 95 个检查点、34 项文件基线和 127 项操作。按请求分组，操作总数为 `78 + 0 + 49`。按操作种类分组，则是 91 次文本编辑、24 次创建和 12 次删除。两边都得到 127。响应中 91 个 `undoStop` 与 91 次文本编辑又恰好相等，二者的关联依然要通过检查点和时间线确认。

第二轮没有关联到文件操作，却留下两份摘要。两条 `toolCallRoundId` 都能定位到第二轮元数据中的第一项调用轮次。若用轮次标识建一个只允许单个摘要的字典，后写入的摘要就会遮住前一份。保留按原次序排列的列表，可以同时查看它们的结果和用量。

三轮的 `completionTokens` 字段相加得到 53,022。这个总数描述三个请求各自保存的累计输出数之和。三个 `promptTokens` 对应各请求保留下来的输入读数，缺少其间每次调用的独立用量。仅靠这两列无法计算整次任务的全部输入或还原账户账单。

### 书店练习文件

下面另建一个小型练习，复现刚才见过的几种变化。所需文件都放在同一个空目录里。保留前面保存的 `restore.py`，将以下内容分别保存为 `bookshop.jsonl` 和 `state.json`。这组数据只保留计算需要的字段，专供离线读取，无需放进 VS Code 用户数据目录。

聊天文件共 12 行。每条操作占一行，编辑器可以开启自动折行显示，保存时不要在记录中途插入换行。

```jsonl
{"kind":0,"v":{"version":3,"sessionId":"11111111-1111-4111-8111-111111111111","creationDate":1797408000000,"requests":[]}}
{"kind":2,"k":["requests"],"v":[{"requestId":"request-01","timestamp":1797408010000,"message":{"text":"修复满 100 元免运费的边界，补充测试并运行验证。"},"agent":{"id":"github.copilot.editsAgent"},"modeInfo":{"kind":"agent"},"responseId":"response-01","responseTimestamp":1797408010020,"modelState":{"value":0},"response":[{"value":"我先检查运费计算函数和已有测试。"}]}]}
{"kind":2,"k":["requests",0,"response"],"v":[{"kind":"toolInvocationSerialized","toolId":"copilot_readFile","toolCallId":"call_read_01"},{"kind":"toolInvocationSerialized","toolId":"runSubagent","toolCallId":"call_delegate_01","toolSpecificData":{"kind":"subagent","description":"核对结算页的金额单位"}},{"kind":"toolInvocationSerialized","toolId":"copilot_findTextInFiles","toolCallId":"call_search_01","subAgentInvocationId":"call_delegate_01"}]}
{"kind":2,"k":["requests",0,"response"],"v":[{"kind":"toolInvocationSerialized","toolId":"run_in_terminal","toolCallId":"call_test_01","toolSpecificData":{"kind":"terminal","commandLine":{"original":"npm test -- price"},"terminalCommandState":{"exitCode":1}}},{"kind":"toolInvocationSerialized","toolId":"copilot_readFile","toolCallId":"call_read_02","subAgentInvocationId":"call_delegate_01"}]}
{"kind":2,"k":["requests",0,"response"],"i":2,"v":[{"kind":"toolInvocationSerialized","toolId":"runSubagent","toolCallId":"call_delegate_01","toolSpecificData":{"kind":"subagent","description":"核对结算页的金额单位","result":"传入金额的单位为元。"}},{"kind":"toolInvocationSerialized","toolId":"copilot_findTextInFiles","toolCallId":"call_search_01","subAgentInvocationId":"call_delegate_01"},{"kind":"toolInvocationSerialized","toolId":"run_in_terminal","toolCallId":"call_test_01","toolSpecificData":{"kind":"terminal","commandLine":{"original":"npm test -- price"},"terminalCommandState":{"exitCode":1}}},{"kind":"toolInvocationSerialized","toolId":"copilot_readFile","toolCallId":"call_read_02","subAgentInvocationId":"call_delegate_01"}]}
{"kind":2,"k":["requests",0,"response"],"v":[{"kind":"toolInvocationSerialized","toolId":"copilot_applyPatch","toolCallId":"call_patch_01"},{"kind":"undoStop","id":"stop-01"},{"kind":"toolInvocationSerialized","toolId":"run_in_terminal","toolCallId":"call_test_02","toolSpecificData":{"kind":"terminal","commandLine":{"original":"npm test -- price"},"terminalCommandState":{"exitCode":0}}},{"value":"已修正"}]}
{"kind":1,"k":["requests",0,"modelState"],"v":{"value":1,"completedAt":1797408035000}}
{"kind":1,"k":["requests",0,"completionTokens"],"v":520}
{"kind":1,"k":["requests",0,"promptTokens"],"v":10400}
{"kind":1,"k":["requests",0,"lastCallCompletionTokens"],"v":160}
{"kind":1,"k":["requests",0,"elapsedMs"],"v":24980}
{"kind":2,"k":["requests",0,"response"],"i":9,"v":[{"value":"已修正满 100 元时的判断，相关测试均已通过。"}]}
```

第 5 行重新写入委派结果及其后面的三张卡片。此时四个旧位置被四个新位置取代，文件里第一次失败的测试命令已经出现两次。第 6 行才是重新运行测试。第 12 行补全最后一段文字，保留的 9 项包括两次终端调用。

下面的编辑状态只摘录价格函数的一行。为让练习不依赖额外的内容文件，程序会从基线和编辑操作计算修改结果，再与快照的两个摘要对照。

```json
{
  "version": 2,
  "recentSnapshot": {
    "entries": [
      {
        "resource": "file:///d%3A/Projects/bookshop/src/price.ts",
        "originalHash": "642e51f",
        "currentHash": "010e1aa",
        "state": 0
      }
    ]
  },
  "timeline": {
    "currentEpoch": 5,
    "epochCounter": 5,
    "fileBaselines": [
      ["file:///d%3A/Projects/bookshop/src/price.ts::request-01", {
        "uri": { "scheme": "file", "path": "/d:/Projects/bookshop/src/price.ts" },
        "requestId": "request-01",
        "content": "return subtotal > 100 ? 0 : 8;\n",
        "epoch": 2
      }]
    ],
    "operations": [
      {
        "type": "textEdit",
        "uri": { "scheme": "file", "path": "/d:/Projects/bookshop/src/price.ts" },
        "requestId": "request-01",
        "epoch": 3,
        "edits": [{
          "range": { "startLineNumber": 1, "startColumn": 18, "endLineNumber": 1, "endColumn": 18 },
          "text": "="
        }]
      }
    ],
    "checkpoints": [
      { "checkpointId": "cp-0", "epoch": 0 },
      { "checkpointId": "cp-1", "requestId": "request-01", "epoch": 1 },
      { "checkpointId": "cp-2", "requestId": "request-01", "undoStopId": "stop-01", "epoch": 4 }
    ]
  }
}
```

### 从会话到文件

把以下程序保存为 `inspect_bookshop.py`。它先核对会话，再检查一项文本编辑。为了让每次匹配都能验证唯一性，程序用 `[request] = ...` 等写法表示恰好预期一个结果。这个条件只适用于当前练习。遇到有多项结果的真实文件时，应先分组，保留所有候选。

```python
import json
from hashlib import sha1
from pathlib import Path
from restore import restore


def short_hash(text):
    return sha1(text.encode("utf-8")).hexdigest()[:7]


with Path("bookshop.jsonl").open(encoding="utf-8") as stream:
    session = restore(stream)
[request] = session["requests"]
rid = request["requestId"]
parts = request["response"]
tools = [p for p in parts if p.get("kind") == "toolInvocationSerialized"]
[delegation] = [t for t in tools if t["toolId"] == "runSubagent"]
children = [t for t in tools
            if t.get("subAgentInvocationId") == delegation["toolCallId"]]
assert [t["toolCallId"] for t in children] == ["call_search_01", "call_read_02"]

tests = [t for t in tools if t["toolId"] == "run_in_terminal"]
codes = [t["toolSpecificData"]["terminalCommandState"]["exitCode"] for t in tests]
assert [t["toolCallId"] for t in tests] == ["call_test_01", "call_test_02"]
assert codes == [1, 0]
assert request["modelState"]["value"] == 1
assert parts[-1]["value"].endswith("相关测试均已通过。")
print(rid, "片段", len(parts), "工具", len(tools), "子工具", len(children))
print("测试退出码", codes)

edit = json.loads(Path("state.json").read_text(encoding="utf-8"))
assert edit["version"] == 2
timeline = edit["timeline"]
[stop] = [p for p in parts if p.get("kind") == "undoStop"]
[point] = [c for c in timeline["checkpoints"]
           if c.get("requestId") == rid and c.get("undoStopId") == stop["id"]]
[snapshot] = edit["recentSnapshot"]["entries"]
[base] = [b for key, b in timeline["fileBaselines"]
          if key == snapshot["resource"] + "::" + rid and b["requestId"] == rid]
[op] = [o for o in timeline["operations"]
        if o["requestId"] == rid and o["uri"] == base["uri"]]
assert base["epoch"] < op["epoch"] < point["epoch"] < timeline["currentEpoch"]
assert op["type"] == "textEdit"

[change] = op["edits"]
span = change["range"]
before = base["content"]
assert before.isascii() and len(before.splitlines()) == 1
assert span["startLineNumber"] == span["endLineNumber"] == 1
left, right = span["startColumn"] - 1, span["endColumn"] - 1
assert 0 <= left <= right <= len(before.rstrip("\n"))
after = before[:left] + change["text"] + before[right:]
assert short_hash(before) == snapshot["originalHash"]
assert short_hash(after) == snapshot["currentHash"]
print(point["checkpointId"], short_hash(before), "->", short_hash(after))
print(after.rstrip())
print("末次输入", request["promptTokens"], "累计输出", request["completionTokens"],
      "末次输出", request["lastCallCompletionTokens"])
print("经过时间", request["elapsedMs"], "毫秒")
```

在练习目录执行 `python inspect_bookshop.py`，可以得到以下结果。

```text
request-01 片段 10 工具 7 子工具 2
测试退出码 [1, 0]
cp-2 642e51f -> 010e1aa
return subtotal >= 100 ? 0 : 8;
末次输入 10400 累计输出 520 末次输出 160
经过时间 24980 毫秒
```

十个片段中有两段文字、七张工具卡片和一个停止点。七张卡片包括一次委派和两张归属于这次委派的卡片。两次测试的标识不同，退出码依次为 1、0。程序没有运行测试命令，它读到的是已保存的结果。

文件部分又做了一次独立检查。`request-01` 和 `stop-01` 一起确定 `cp-2`，快照中的 URI 加上请求标识确定基线，操作在基线之后、停止点之前生效。在第 18 列插入等号以后，正文的摘要从 `642e51f` 变成 `010e1aa`，与快照相符。这里只有一行 ASCII 文本，Python 字符下标与 UTF-16 码元下标恰好一致。若一行前部含有表情等占两个 UTF-16 码元的字符，需要先换算坐标，不能直接沿用这一段切片。

将改后的表达式再代入 99、100、101，得到 8、0、0。这个计算验证了保存下来的变化符合开头的运费规则。至于测试程序实际运行了哪些断言，还需要测试源码和输出。最近快照的 `state` 为 0，不能据此宣称开发者已经接受修改或把它合入主分支。

### 三项复查

可以只在练习副本上分别改变一个条件，观察哪些证据会随之变化。每次复查前先恢复原始练习数据。

1. 去掉聊天文件第 5 行的 `"i":2,`。旧的四张卡片不再被替换，响应增长到十项，随后又加入四项。第 12 行仍将长度截回 9 再加入一个片段。最终长度仍为 10，却有两张委派卡片，程序在要求唯一委派时停止。只验证数组长度会漏掉这个错误。
2. 把编辑状态中的 `currentEpoch` 从 5 改成 3。操作仍保存在数组中，编号 3 却不在当前游标的可见范围内。程序检查先后关系时会停止。此时应先说明当前游标的位置，再讨论哪些操作生效。
3. 把聊天文件第 10 行删去。其余内容仍能还原，程序可以打印文件变化，读取末次输出时却找不到字段。改用 `request.get("lastCallCompletionTokens")` 可以把它保留为未知值。即使累计输出仍为 520，也无法据此推导末次输出。

### 解析结论

一份可复核的会话说明要同时给出材料范围、识别依据和计算方法。对于本章的实测文件，可以报告从 272 条保存记录还原出 3 个请求、910 个响应片段和 463 张工具卡片，再由同一会话的编辑时间线核实 127 项文件操作。其中 9 次委派和 287 张子工具卡片都已计入工具总数。

对于书店练习，结论可以具体到一行代码。智能体收到一次修复要求，检查了调用方传入的金额单位，记录中先后出现两次返回不同退出码的测试。编辑基线、插入位置和快照摘要共同表明，免运费条件由严格大于 100 改为大于等于 100。金额恰好为 100 的订单因此少收 8 元。用户是否接受、仓库是否提交以及线上是否生效，留给相应的审阅、版本控制和部署记录来证实。
