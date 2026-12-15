import { tsImport } from "tsx/esm/api";

// Worker 有独立的 ESM 加载器，显式注册 TS 入口，避免继承服务进程或测试进程的启动参数
await tsImport("./worker.ts", import.meta.url);
