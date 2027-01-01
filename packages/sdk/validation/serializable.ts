import { isRecord, requireContract } from "./contract.js";

/**
 * 校验跨进程值的纯数据约束，允许两处引用同一对象，拒绝当前路径中的循环
 * @param value 已去除入口函数的清单或批次数据
 */
export function validateSerializable(value: unknown): void {
	const active = new Set<object>();

	/**
	 * 检查一个数据节点，防止不受控的嵌套击穿调用栈
	 * @param node 当前递归层的值
	 */
	function visit(node: unknown) {
		if (node === null || typeof node === "string" || typeof node === "boolean" || Number.isFinite(node)) return;
		requireContract(Array.isArray(node) || isRecord(node), "serialization.value");
		requireContract(!active.has(node), "serialization.cycle");
		requireContract(active.size < 128, "serialization.depth");
		active.add(node);

		// 属性必须与实际传输的字段一一对应，不允许访问器、符号属性或稀疏数组
		const keys = Reflect.ownKeys(node);
		if (Array.isArray(node)) {
			requireContract(Object.getPrototypeOf(node) === Array.prototype && keys.length === node.length + 1, "serialization.array");
			keys.pop();
		}
		for (const [index, key] of keys.entries()) {
			requireContract(typeof key === "string" && (!Array.isArray(node) || key === String(index)), "serialization.key");
			const property = Object.getOwnPropertyDescriptor(node, key);
			requireContract(property?.enumerable && "value" in property, "serialization.property");
			visit(property.value);
		}
		active.delete(node);
	}

	visit(value);
}
