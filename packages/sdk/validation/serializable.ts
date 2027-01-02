import { isRecord, requireContract } from "./contract.js";

/** 一次来源读取中由宿主实际绑定的字段，按原对象及属性名核对 */
export type TBindings = WeakMap<object, Map<string, PropertyDescriptor>>;

/**
 * 校验跨进程值的纯数据约束，允许两处引用同一对象，拒绝当前路径中的循环
 * @param value 已去除入口函数的清单或批次数据
 */
export function validateSerializable(value: unknown): void {
	visitData(value);
}

/**
 * 为当前批次复制普通数据，只允许从同一读取任务的原始暂存位置取回长字段
 * @param value 插件交付的来源批次
 * @param bindings 本次读取登记的宿主字段，不向插件开放
 */
export function copyBatch<T>(value: T, bindings: TBindings): T {
	return visitData(value, bindings) as T;
}

/**
 * 逐项检查数据描述符，来源需要迁出长字段时在同一次遍历中创建副本
 * @param value 待验证的纯数据
 * @param bindings 提供时复制数据，缺省时仅作严格校验
 */
function visitData(value: unknown, bindings?: TBindings) {
	const active = new Set<object>();
	const copies = bindings && new WeakMap<object, object>();

	/**
	 * 检查一个数据节点，防止不受控的嵌套击穿调用栈
	 * @param node 当前递归层的值
	 */
	function visit(node: unknown): unknown {
		if (node === null || typeof node === "string" || typeof node === "boolean" || Number.isFinite(node)) return node;
		requireContract(Array.isArray(node) || isRecord(node), "serialization.value");
		requireContract(!active.has(node), "serialization.cycle");
		requireContract(active.size < 128, "serialization.depth");
		const previous = copies?.get(node);
		if (previous) return previous;
		const copy = copies && (Array.isArray(node) ? [] : {});
		if (copy) copies!.set(node, copy);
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
			requireContract(property?.enumerable, "serialization.property");

			// 禁止执行来源提供的访问器，换字段、换对象或更换任一访问器均使绑定失效
			let field: unknown;
			if ("value" in property) field = property.value;
			else {
				const saved = bindings?.get(node)?.get(key);
				requireContract(saved?.get && property.get === saved.get && property.set === saved.set, "serialization.property");
				field = saved.get();
			}

			// 用自有数据属性保留 __proto__ 等合法键，不触发继承的 setter
			const item = visit(field);
			if (copy) Object.defineProperty(copy, key, { value: item, enumerable: true, configurable: true, writable: true });
		}
		active.delete(node);
		return copy;
	}

	return visit(value);
}
