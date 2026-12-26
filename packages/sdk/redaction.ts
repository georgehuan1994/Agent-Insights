/** 值被替换后的统一标记，可重复经过插件和宿主而不改变周围文本 */
export const redactionMarker = "〔内容已遮盖〕";

/** 对应单个凭据值的字段类型 */
type TSecret = "token" | "authorization" | "cookie" | "setCookie" | "userPassword" | "secret";

// 常见的认证字段允许大小写、连字符、下划线和驼峰拼写，不因名称含 token 就隐藏分页或计量字段
const simple = /^(?:pass(?:word|wd|phrase)|pwd|secret|privatekey|apikey|xapikey|clientsecret|accesskey(?:id)?|secretaccesskey|credentials?|encryptedcontent|密码|口令|密钥|私钥|令牌)$/i;
const token = /^(?:access|refresh|auth|session|id|api|bearer|oauth|github|gitlab|csrf|xsrf|security|bot|personalaccess)token$/i;
const variable = /[_-](?:password|passwd|passphrase|secret|api[_-]?key|private[_-]?key|secret[_-]?access[_-]?key|client[_-]?secret|(?:access|refresh|auth|session)[_-]?token)$/i;
const possible = /pass|pwd|key|token|auth|secret|cookie|credential|encrypted[_-]?content|密码|口令|密钥|私钥|令牌|bearer|basic\s|sk[-_]|gh[opusr][-_]|github_pat[-_]|data:image\/|:\/\/|eyJ|\\u[\da-f]{4}|\bcurl\b/i;

/**
 * 区分敏感字段和普通业务名称，保留页码、统计、模型参数和环境变量表
 * @param name 原始字段名、环境变量名或参数名
 */
function classify(name: string): TSecret | undefined {
	// Unix 环境变量 PWD 是当前目录
	if (name === "PWD") return;
	const normalized = name.replace(/[-_]/g, "").toLowerCase();
	if (normalized === "token") return "token";
	if (normalized === "authorization" || normalized === "proxyauthorization") return "authorization";
	if (normalized === "cookie") return "cookie";
	if (normalized === "setcookie") return "setCookie";
	if (simple.test(normalized) || token.test(normalized) || variable.test(name)
		|| /^(?!.*(?:PAGE|PAGINATION|CONTINUATION|NEXT|PREVIOUS|COUNT|INPUT|OUTPUT|MAX|TOTAL)_TOKEN$)[A-Z][A-Z0-9_]*_TOKEN$/.test(name)) return "secret";
}

/**
 * 只替换 Cookie 各项的值，响应中的路径、过期时间和安全属性保留原样
 * @param text 单条 Cookie 或 Set-Cookie 头的值
 * @param single 是否只处理首个名称和值
 */
function cookies(text: string, single: boolean): string {
	return text.split(";").map((part, index) => {
		if (single && index || !part.trim()) return part;
		const at = part.indexOf("=");
		if (at < 0 && index) return part;
		const prefix = part.slice(0, at + 1);
		return prefix + part.slice(at + 1).replace(/^(\s*)(["']?)(.*?)\2(\s*)$/, (_, space, quote, data, end) =>
			space + quote + (data ? redactionMarker : "") + quote + end);
	}).join(";");
}

/**
 * 保留凭据的协议名称及非敏感的数字用量
 * @param kind 匹配的凭据类型
 * @param value 值本身，不含外围引号
 */
function mask(kind: TSecret, value: string): string {
	if (!value || value === redactionMarker) return value;
	if (kind === "userPassword") return value.replace(/^([^:\r\n]+:).+$/, "$1" + redactionMarker);
	if (kind === "token" && /^\d+(?:\.\d+)?(?:[kmb万亿])?$/i.test(value)) return value;
	if (kind === "cookie" || kind === "setCookie") return cookies(value, kind === "setCookie");
	if (kind === "authorization") return (/^(?:Bearer|Basic|Token)[ \t]+/i.exec(value)?.[0] ?? "") + redactionMarker;
	return redactionMarker;
}

/**
 * 查找与起始引号同层的结束引号，兼容 JSON 字符串里再次序列化的参数
 * @param text 原始正文
 * @param start 引号后的首个字符位置
 * @param quote 引号与所属转义层的反斜杠
 */
function closingQuote(text: string, start: number, quote: string): number {
	const char = quote.at(-1)!;
	for (let pos = text.indexOf(char, start); pos >= 0; pos = text.indexOf(char, pos + 1)) {
		let first = pos;
		while (first > start && text[first - 1] === "\\") first--;
		if ((pos - first + 1) % (quote.length * 2) === quote.length) {
			// PowerShell 单引号值中的连续两个单引号表示一个字面引号
			if (quote === "'" && text[pos + 1] === "'") pos++;
			else return pos + 1 - quote.length;
		}
	}
	return -1;
}

/**
 * 在命令、配置或输出中识别凭据赋值，替换时沿用原始分隔符和剩余参数
 * @param text 含赋值、请求头、查询参数或命令行开关的文本
 */
function assignments(text: string): string {
	const fields = /(?<![\w-])(?:(--?)([a-z][\w-]{0,127})(?:[ \t]*[:=][ \t]*|[ \t]+)|([a-z_][\w-]{0,127}|密码|口令|密钥|私钥|令牌)(?:\\*["'])?[ \t]*[:=：][ \t]*)/gi;
	let result = "", cursor = 0;
	let match;
	while ((match = fields.exec(text))) {
		const name = match[2] ?? match[3]!;
		// 仅 curl 的用户选项含有明确的用户名和密码对，保留其他程序同名参数的业务含义
		const kind = match[1] && /^(?:u|user|proxy-user)$/.test(name) && /\bcurl(?:\.exe)?\b/i.test(text.slice(text.lastIndexOf("\n", match.index) + 1, match.index))
			? "userPassword" : classify(name);
		if (!kind) continue;
		const query = /[?&]/.test(text[match.index - 1] ?? "");

		// 多行配置只处理当前缩进的值，后续同级键仍保留
		let start = fields.lastIndex;
		const block = /^(?:[|>][+-]?[ \t]*)?\r?\n([ \t]*)/.exec(text.slice(start));
		if (block) {
			start += block[0].length;
			if (!block[1] && /^[\w.-]+[ \t]*[:=]/.test(text.slice(start))) continue;
			if (block[1] && /^[|>]/.test(block[0])) {
				const indent = block[1];
				let end = start;
				do {
					const line = text.indexOf("\n", end);
					end = line < 0 ? text.length : line + 1;
				} while (text.startsWith(indent, end));
				result += text.slice(cursor, start) + text.slice(start, end).replace(/[^ \t\r\n][^\r\n]*/g, redactionMarker);
				cursor = fields.lastIndex = end;
				continue;
			}
		}

		// 包含空格的引号值按完整值替换。保留后面的参数、查询项及同一行中的普通说明
		const quote = /^(?:\\*["']|\x60)/.exec(text.slice(start))?.[0];
		let end = -1;
		if (quote) {
			start += quote.length;
			end = closingQuote(text, start, quote);
		}
		if (end < 0) {
			const rest = text.slice(start);
			const scheme = kind === "authorization" ? /^(?:Bearer|Basic|Token)[ \t]+/i.exec(rest)?.[0] ?? "" : "";
			// 只有请求头里的分号分隔多个 Cookie，命令中的 cookie=... 到分号就结束
			const header = (kind === "cookie" || kind === "setCookie") && match[0].includes(":");
			const pairs = header && /^[^=;\s"']+=(?:"[^"\r\n]*"|[^\s;"'|&]*)(?:;[ \t]*[^=;\s"']+=(?:"[^"\r\n]*"|[^\s;"'|&]*))*/.exec(rest);
			const part = pairs && pairs[0] || /^(?:\\[ \t]|[^\s"'，。；、,;&|<>{}\x60\])])+/u.exec(rest.slice(scheme.length))?.[0];
			if (!part || /^--[a-z]/i.test(part) && match[1]) continue;
			end = start + scheme.length + part.length;
			// 地址的片段标识属于页面定位，保留井号及后续内容
			if (query) {
				const hash = part.indexOf("#");
				if (hash >= 0) end = start + scheme.length + hash;
			}
		}
		if (end <= start) continue;
		const value = text.slice(start, end);
		const replacement = mask((match[1] || query) && kind === "token" ? "secret" : kind, value);
		if (replacement !== value) {
			result += text.slice(cursor, start) + replacement;
			cursor = end;
		}
		fields.lastIndex = end + (quote && text.startsWith(quote, end) ? quote.length : 0);
	}
	return cursor ? result + text.slice(cursor) : text;
}

/**
 * 处理非结构化文本中可独立识别的凭据，以及带名称的赋值和参数
 * @param text 命令、代码片段或普通日志
 */
function redactText(text: string): string {
	// 先定位有明确边界的多行私钥和认证地址，避免把整份补丁或整行命令替换掉
	const normalized = text
		.replace(/-----BEGIN (?:[\w ]+ )?PRIVATE KEY-----(?:[\s\S]*?-----END (?:[\w ]+ )?PRIVATE KEY-----|(?:\r?\n[ \t]*[a-zA-Z0-9+/]{16,}={0,2})*)/g, redactionMarker)
		.replace(/(\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]+:)[^@\s/]+@/gi, "$1" + redactionMarker + "@")
		.replace(/<([a-z_][\w-]{0,127})>([^<>]+)<\/\1>/gi, (whole, name, content) => {
			const kind = classify(name);
			return kind ? "<" + name + ">" + mask(kind, content) + "</" + name + ">" : whole;
		})
		.replace(/(data:image\/[\w.+-]+;base64,)[a-z0-9+/]+=*/gi, "$1" + redactionMarker);

	// 令牌也可能单独出现在日志或普通字段中，不依赖它恰好位于一条赋值语句里
	return assignments(normalized)
		.replace(/\b(?:sk|gh[opusr]|github_pat)[-_][\w-]{20,}/gi, redactionMarker)
		.replace(/(\bBearer[ \t]+)[\w.+/~-]{12,}=*/gi, "$1" + redactionMarker)
		.replace(/(\bBasic[ \t]+)(?=[a-z0-9+/]*[\d+/=])[a-z0-9+/]{12,}={0,2}/gi, "$1" + redactionMarker)
		.replace(/\beyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]+/g, redactionMarker);
}

/**
 * 遮盖正文中的凭据值，保留命令、普通参数、文件路径、换行和前后文
 * @param text 日志保存的可读文本，包括命令、代码片段和序列化对象
 */
export function redactSecrets(text: string): string {
	if (!possible.test(text)) return text;
	if (!/^\s*[{[]/.test(text)) return redactText(text);

	// 完整 JSON 先按字段处理，覆盖嵌套的参数数组、转义键和字符串中的多行命令
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch {
		return redactText(text);
	}
	const cleaned = JSON.stringify(data, replaceValue);
	if (cleaned === JSON.stringify(data)) return text;

	// 文本就地替换和结构化结果一致时，保留原始空白、数字精度和转义方式
	const inline = redactText(text);
	try {
		if (JSON.stringify(JSON.parse(inline)) === cleaned) return inline;
	} catch {
		// 数值密码替换为字符串等情况需要重新编码
	}
	return cleaned;
}

/**
 * 对单个结构化字段或命令参数应用与正文相同的替换规则
 * @param parent 持有该字段的原始对象或参数数组
 * @param key 字段名或数组下标
 * @param value 原始值
 */
export function redactField(parent: Record<string, unknown>, key: string, value: unknown): unknown {
	if (value == null || typeof value === "boolean" || typeof value === "object" && !Array.isArray(value)) return value;

	// 数组参数和环境变量条目可能将名称与值分开保存
	const previous = Array.isArray(parent) ? parent[Number(key) - 1] : undefined;
	const flag = typeof previous === "string" && /^--?[\w-]+$/.test(previous);
	const label = parent.name ?? parent.key;
	const name = flag ? previous.replace(/^--?/, "") : key === "value" && typeof label === "string" ? label : key;
	const kind = flag && /^(?:u|user|proxy-user)$/.test(name) && /\bcurl(?:\.exe)?$/i.test(String(parent[0]))
		? "userPassword" : classify(name);
	if (kind && value !== "") {
		if (Array.isArray(value)) return value.map(item => typeof item === "string" ? mask(kind, item) : item);
		if (flag && typeof value === "string" && /^--[a-z]/i.test(value)) return redactSecrets(value);
		if (kind === "token" && typeof value === "number" && !flag) return value;
		return mask(flag && kind === "token" ? "secret" : kind, String(value));
	}
	return typeof value === "string" ? redactSecrets(value) : value;
}

/**
 * 在 JSON 遍历时取到参数数组或字段所在的对象
 * @param key 字段名或数组下标
 * @param current 当前字段值
 */
function replaceValue(this: Record<string, unknown>, key: string, current: unknown): unknown {
	return redactField(this, key, current);
}

/**
 * 逐字段遮盖可序列化对象中的凭据，保留结构和各个数组位置
 * @param value 显示用的消息、工具输入、输出或其他记录
 */
export function redactValues<T>(value: T): T {
	if (value == null) return value;
	if (typeof value === "string") return redactSecrets(value) as T;
	return JSON.parse(JSON.stringify(value, replaceValue));
}
