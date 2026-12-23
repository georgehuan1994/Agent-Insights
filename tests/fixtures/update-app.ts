import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { appVersion } from "../../apps/cli/releases.js";
import { applicationCommand, applicationReady, applicationStatus, onApplicationRestart, prepareApplication } from "../../apps/cli/updates.js";

const home = process.env.AGENT_INSIGHTS_HOME!;
const args = process.argv.slice(2);

// 用最小工作台隔离版本切换，不读取用户会话或请求真实注册表
if (!await applicationCommand(home, args)) {
	if (process.env.TEST_BROKEN === appVersion) {
		// 模拟配置迁移中断，旧版重新启动前应拿到原样配置
		writeFileSync(join(home, "settings.json"), "broken");
		writeFileSync(join(home, "languages.json"), "broken");
		process.exit(1);
	}
	const server = createServer(async (req, res) => {
		// 模拟定时检查只准备候选的场景，交由下次启动或独立 CLI 触发切换
		if (req.url === "/prepare") await prepareApplication(home);
		res.end(JSON.stringify(applicationStatus(home)));
	});
	onApplicationRestart(() => server.close(() => process.exit(0)));
	process.on("disconnect", () => process.exit(0));
	server.listen(Number(process.env.AGENT_INSIGHTS_RESTART_PORT || args[args.indexOf("--port") + 1]), "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address !== "object") throw new Error("无法获取测试端口");
	if (process.env.TEST_TIMEOUT !== appVersion) {
		applicationReady(address.port);
		console.log("http://127.0.0.1:" + address.port + "/");
	}
}
