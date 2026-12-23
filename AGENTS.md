# Agent 协作指南

## Git 提交

- 仅在用户明确要求时创建提交。保留用户现有的 Git 作者身份，不修改 Git 配置。
- 用户要求「提交仓库中的改动」时，默认在独立分支上提交并推送，向默认分支创建 GitHub PR，完成后提供 PR 链接。未经明确要求，不直接推送默认分支，不合并 PR，不执行 `pnpm release`。
- 用户明确要求仅本地提交时，不推送，也不创建 PR。
- 提交消息遵循 [Conventional Commits](https://www.conventionalcommits.org/zh-hans/v1.0.0/)。标题使用 `type(scope): description`，根据改动选择 `feat`、`fix`、`docs` 等类型。用中文概括改动，保留 API 名称、技术术语和字面值的原文。

### Agent 共同署名

只为实际参与本次改动的 Agent 署名，使用各自的账号名称和关联邮箱。其他 Agent 使用其官方或用户指定的身份，无法确认时向用户核实，不猜测邮箱或借用其他 Agent 的账号。

| 参与者 | 提交消息末尾的署名 |
| --- | --- |
| Codex | `Co-authored-by: Codex <noreply@openai.com>` |
| GitHub Copilot | `Co-authored-by: Copilot <223556219+copilot@users.noreply.github.com>` |

署名区块与标题或正文之间留一行空白。多个 Agent 共同参与时，每个身份单独一行、只列一次。使用 squash merge 时，在最终提交中保留实际参与者的共同署名。

以下示例适用于仅由 Copilot 协助的提交。

```text
docs(workbench): 补充失败命令的排查步骤

Co-authored-by: Copilot <223556219+copilot@users.noreply.github.com>
```

## 源码注释规范

本规范适用于 `src/` 下的业务源码、测试、测试辅助代码和 Worker 入口，新增或修改代码时同步维护相关注释

### 声明与成员

- 使用简洁、准确的中文，所有说明性注释及 JSDoc 标签说明末尾均不加中文或英文句号
- 在每个 `interface`、`type` 和 `class` 上方用 `/** ... */` 说明它表示的数据或承担的职责，内部声明和导出声明遵循同一规则
- 为接口成员、内联及嵌套类型的字段、联合类型各分支的字段、类字段和方法分别编写 JSDoc，覆盖构造函数和私有成员
- 字段先说明含义，按需补充单位、下标起点、取值范围、缺省值或空值含义，布尔字段优先用“是否……”描述
- 说明紧贴对应声明，相邻的成员说明与上一成员之间空一行

```typescript
/** Claude Code 主会话的目录预览信息 */
interface IPreview {
	/** 会话的工作目录，如 `D:\demo`，已去除 Windows 扩展路径前缀 */
	cwd?: string;

	/** 用户自定义的会话标题 */
	custom?: string;

	/** 系统自动生成的会话标题 */
	auto?: string;

	/** 用户首次提问的文本摘要 */
	prompt?: string;
}
```

### 函数与业务步骤

- 具名函数、嵌套函数、构造函数和方法的 JSDoc 首句直接说明功能、结果或副作用，让调用者无需阅读实现就能理解用途
- 用 `@param` 说明各参数的业务含义，返回值含义不直观时用 `@returns` 解释结果及特殊返回值
- 将处理顺序、选择依据、边界条件和兼容性约束写在相应语句或语句组正上方，使用与代码同级缩进的 `//` 注释
- 每个业务步骤共用一条说明，注释前与上一组语句空一行，注释和代码之间不留空行，代码块开头无需额外空行
- 保留有价值的设计依据，省略对简单语句的逐行复述，测试注释说明验证目标和特殊样本的构造原因
- 对照实现核实每条说明，特别注意同名函数在不同产品中的行为差异

以下示例取自 Claude Code 会话目录的标题处理逻辑

```typescript
/**
 * 将候选文本转换为可供会话列表展示的简短标题
 * @param value 候选标题或用户提问
 * @returns 处理后的标题，内容不可用时返回空字符串
 */
function caption(value: unknown): string {
	// 非字符串内容无法作为会话标题
	if (typeof value !== "string") return "";

	// 将控制字符、方向控制符和连续空白替换为单个空格，并去除首尾空白
	const text = value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069\s]+/g, " ").trim();

	// 过滤疑似凭据以及命中回放遮盖规则的文本
	if (/(?:api[_-]?key|password|access_token|refresh_token|authorization|cookie)["']?\s*[:=]/i.test(text)
		|| /(?:sk|ghp|gho|github_pat)[-_][\w-]{20,}|Bearer\s+[\w.-]{16,}/i.test(text)
		|| protectLine(JSON.stringify({ text })).masked) return "";

	// 超出长度限制时截取前 99 个 UTF-16 码元，并在末尾添加省略号
	return text.length > 100 ? text.slice(0, 99) + "…" : text;
}
```

### 典型取值示例

- 先说明业务含义，再为格式不直观或容易混淆的值举例，如组合 ID、文件路径、定位表达式、协议事件和版本标记
- 优先覆盖接口字段、公共函数参数和跨模块传递的数据，类型别名、类成员及返回值有特殊格式时也可举例
- 用中文逗号衔接说明与示例，示例值用 Markdown 行内代码包裹，末尾不加句号，路径按实际取值书写
- 一种格式通常给一个短例，存在多种格式时分别标明适用场景，长路径或多种取值可分行写在同一段 JSDoc 内，保留完整的关键前缀、分隔符和后缀
- 对照生成逻辑、解析规则和调用位置核实示例，注意不同产品或处理阶段的同名字段可能取值不同
- 只使用合成数据，避免引入真实用户信息，同一场景中的 ID、路径、行号和关联键要相互对应
- 普通布尔值、含义明确的数字、常规对象、回调函数和已有明确字面量联合类型的字段通常省略示例，测试侧重特殊样本格式和构造参数，避免重复测试数据

以下示例分别说明分支的两种定位方式，以及查找 Codex 会话时使用的目录和逻辑线程 ID

```typescript
/** 可通过本机文件打开的原生会话分支 */
export interface IFileBranch {
	/** 分支来源类别 */
	kind: "file";

	/** 文件分支标识，Codex 物理 ID 如 `123e4567-e89b-12d3-a456-426614174001` */
	id: string;

	/** 经目录核验的本机文件绝对路径，如 `D:\.claude\projects\D--demo\123e4567-e89b-12d3-a456-426614174000.jsonl` */
	path: string;
}

/** 通过宿主目录键打开的会话或窗口 */
export interface IHostBranch {
	/** 分支来源类别 */
	kind: "host";

	/** 宿主目录键，会话如 `claude~demo01`，窗口如 `window~20260102T030405~window-3` */
	id: string;
}

/** 会话目录中可单独打开的分支 */
export type TBranch = IFileBranch | IHostBranch;

/**
 * 根据逻辑线程 ID 查找唯一匹配的本机会话文件路径
 * @param sessions 本机 Codex 的会话目录，如 `D:\.codex\sessions`
 * @param id 逻辑线程 ID，如 `123e4567-e89b-12d3-a456-426614174000`
 */
export function findRollout(sessions: string, id: string): string {
	return unique(scanRollouts(sessions).threads.get(id));
}
```

## 提交前检查

- 检查声明和成员是否有独立的语义说明，核实参数、返回值、业务注释位置、空行及末尾标点
- 核实示例的格式、单位和下标起点，检查关联示例能否互相对应，确认编辑器可正确解析 JSDoc 标签和行内代码
- 保留模板占位符、工具指令及其他具有程序含义的注释，避免改动字符串、正则表达式和测试样本中的内容
- 批量梳理注释时用 TypeScript 语法树检查声明覆盖情况，纯注释变更还需比对修改前后的非注释语法结构
- 运行 `git diff --check`、`pnpm check`、`pnpm test` 和 `pnpm test:web`，确认排版、类型、静态检查和现有测试均通过
