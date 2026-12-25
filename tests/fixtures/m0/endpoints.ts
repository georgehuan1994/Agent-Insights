import type { IRowEndpoint } from "../../../packages/engine/protocol.js";

/**
 * 为合成记录声明请求与其终回执的端点，两个实体分别持有自己的证据
 * @param request 请求实体标识
 * @param receipt 回执实体标识，省略时构造请求自身
 */
export function points(request: string, receipt?: string): IRowEndpoint[] {
	const id = receipt ?? request;
	return [{ entity: id, operation: request, canonical: id, fact: id, anchor: !receipt, evidence: [0],
		role: receipt ? "receipt" : "invocation", respondsTo: receipt ? request : undefined, terminal: !!receipt }];
}
