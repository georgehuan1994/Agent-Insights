import { parentPort, workerData } from "node:worker_threads";
import { tsImport } from "tsx/esm/api";

// 逐窗口传递小型会话索引，不把整份协议日志复制给主线程
const { indexWindow } = await tsImport("./catalog.ts", import.meta.url);
for (const log of workerData.logs) parentPort.postMessage(indexWindow(workerData.home, log));
