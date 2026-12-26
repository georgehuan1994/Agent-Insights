import { withDemoTiming } from "./claude-timing.mjs";

// 从构建目录加载同包的正式插件，演示适配层只补充合成时钟，不复制解码和语义映射
const { default: claude } = await import(new URL("./plugins/claude-code.mjs", import.meta.url).href);
export default withDemoTiming(claude);
