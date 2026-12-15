/** 会话读取或校验失败时携带错误类别和行号的异常 */
export class ReadFailure extends Error {
	/** 出错记录的物理行号，未定位到具体行时为 0 */
	readonly line: number;

	/**
	 * 根据错误类别和出错行号创建读取异常
	 * @param reason 读取失败的错误码，如 `identity-conflict`
	 * @param line 出错行号，默认为 0
	 */
	public constructor(reason: string, line = 0) {
		// 仅传递约定的错误类别，避免将底层异常中的文件路径或原文暴露给调用方
		super(reason);
		this.line = line;
	}
}
