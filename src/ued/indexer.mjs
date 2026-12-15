import { parentPort, workerData } from "node:worker_threads";
import { tsImport } from "tsx/esm/api";

// 在索引线程内加载窗口解析函数
const { indexWindow } = await tsImport("./catalog.ts", import.meta.url);

// 逐个窗口回传会话索引，避免将协议日志正文复制到主线程
for (const log of workerData.logs) parentPort.postMessage(indexWindow(workerData.home, log));
