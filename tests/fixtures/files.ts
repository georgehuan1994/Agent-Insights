import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/**
 * 在独占创建的临时目录运行来源测试，失败时同样释放文件
 * @param files 根内的合成文件和 UTF-8 正文
 * @param run 接收临时根目录的读取任务
 */
export async function withFiles<T>(files: Readonly<Record<string, string>>, run: (root: string) => Promise<T>): Promise<T> {
	const root = mkdtempSync(join(tmpdir(), "ainsights-fixture-"));
	try {
		// 只接受根内的普通相对路径，禁止绝对路径、父目录、驱动器和同名文件覆盖
		for (const [key, text] of Object.entries(files)) {
			if (/[\\:\0]/.test(key) || key.split("/").some(part => !part || part === "." || part === "..")) {
				throw new Error("合成文件需要根内相对路径");
			}
			const file = join(root, key);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, text, { flag: "wx" });
		}

		// 保持真实的目录发现和证据定位，禁止用预制 trace 绕开来源解析
		return await run(root);
	} finally {
		rmSync(root, { recursive: true, force: true, maxRetries: 3 });
	}
}
