import assert from "node:assert/strict";
import test from "node:test";
import { redactSecrets, redactValues } from "./index.js";

const hidden = "〔内容已遮盖〕";

test("命令中的赋值、带空格的开关、请求头和地址只替换凭据值", () => {
	// 用统一前缀标记合成凭据，整串对比同时验证参数、分隔符和换行均未变化
	const command = [
		"OPENAI_API_KEY=private_key run --password 'private word' --token=private_token --project demo && echo done",
		"curl -H 'Authorization: Bearer private_access' -H \"X-API-Key: private_api\" -H 'Accept: text/plain' \\",
		"  'https://demo:private_login@example.org/a?access_token=private_query&page=2#summary' --output a.txt",
		"curl -u 'demo:private word' -H 'Cookie: sid=\"private_id\"; user=private_user' --verbose",
		"cookie=private_cookie; git status; echo ok",
		"$env:DB_PASSWORD = 'private''word'; Start-Demo -Password \"private word\" -Port 100",
		"密码：private_cn，保留说明。密钥=private_secret；命令结束",
		"<config><password>private word</password><port>8080</port></config>",
	].join("\r\n");
	const expected = command.replace(/private(?:_\w+|''word| word)/g, hidden);
	assert.equal(redactSecrets(command), expected);
	assert.equal(redactSecrets(expected), expected);
	assert.equal(redactSecrets("curl /?token=1234#details --token 1234"), "curl /?token=" + hidden + "#details --token " + hidden);
});

test("序列化参数、环境变量和认证头在插件与宿主重复处理后仍保持结构", () => {
	const input = {
		argv: ["demo", "--password", "private word", "--api-key=private_key", "--path", "a.ts"],
		env: { PATH: "/bin", LOG_LEVEL: "debug", PWD: "/demo", GITHUB_TOKEN: "private_token" },
		headers: [
			{ name: "Authorization", value: "Basic private_auth" },
			{ name: "Accept", value: "application/json" },
		],
		credentials: { username: "demo", password: 1234, clientSecret: "private_secret" },
		cookie: "theme=private_theme; session=private_id",
		"Set-Cookie": ["sid=private_cookie; Path=/; Secure; HttpOnly"],
		payload: JSON.stringify({ cmd: 'run --password "private word"\nnext', flag: true })
	};
	const cleaned = redactValues(input);
	assert.deepEqual(cleaned, {
		argv: ["demo", "--password", hidden, "--api-key=" + hidden, "--path", "a.ts"],
		env: { PATH: "/bin", LOG_LEVEL: "debug", PWD: "/demo", GITHUB_TOKEN: hidden },
		headers: [{ name: "Authorization", value: "Basic " + hidden }, input.headers[1]],
		credentials: { username: "demo", password: hidden, clientSecret: hidden },
		cookie: "theme=" + hidden + "; session=" + hidden,
		"Set-Cookie": ["sid=" + hidden + "; Path=/; Secure; HttpOnly"],
		payload: JSON.stringify({ cmd: 'run --password "' + hidden + '"\nnext', flag: true })
	});
	assert.deepEqual(redactValues(cleaned), cleaned);
	assert.deepEqual(JSON.parse(redactSecrets(JSON.stringify(input))), cleaned);
	assert.equal(input.credentials.password, 1234);
});

test("普通路径、附件、上下文、用量和分页参数不因名称或长度被隐藏", () => {
	const sample = {
		id: "task-123e4567-e89b-12d3-a456-426614174000",
		token: 1200, nextPageToken: "cursor", max_tokens: 4096, count: 1,
		role: "developer", content: "token: 1200，token=2.4k，token：3.1万，Bearer token required，Basic authentication",
		base_instructions: "<system-reminder>保留配置</system-reminder>",
		env: { HOME: "/home/demo" }, signature: "value", draft: "未提交",
		attachment: { name: "demo.png", path: "C:/Temp/demo.png" },
		inputState: { query: "x".repeat(512) }, reasoning_content: "说明",
	};
	assert.deepEqual(redactValues(sample), sample);
	const original = JSON.stringify(sample, null, 2);
	assert.equal(redactSecrets(original), original);
	const raw = '{  "name": "demo", "password" : "private value", "input_tokens": 1.0 }';
	assert.equal(redactSecrets(raw), raw.replace("private value", hidden));
});

test("多行配置、补丁和独立密钥只改变凭据所在部分", () => {
	const config = [
		"user: demo", "secret: |", "  private0", "  private1", "endpoint: localhost",
		"-password=private2", "+password=private3", "+keep=ok",
		"password=", "private4", "password:", "project: demo",
		"private_key=private5", "LOG=info",
	].join("\n");
	assert.equal(redactSecrets(config), config.replace(/private\d/g, hidden));
	const block = "-----BEGIN RSA PRIVATE KEY-----\n" + "a".repeat(64) + "\n-----END RSA PRIVATE KEY-----";
	const keys = [block, "ghp_" + "x".repeat(32), "sk-" + "y".repeat(32)];
	for (const key of keys) assert.equal(redactSecrets("前文\n" + key + "\n后文"), "前文\n" + hidden + "\n后文");
});
