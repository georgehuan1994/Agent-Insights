import { tsImport } from "tsx/esm/api";

// 在 Worker 的独立 ESM 加载器中加载 TypeScript 入口，避免依赖主进程的启动参数
await tsImport("./worker.ts", import.meta.url);
