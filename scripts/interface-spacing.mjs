/** 检查相邻接口的间隔，修复时保留接口与其前置注释的相对位置 */
export default {
	meta: {
		type: "layout",
		fixable: "whitespace",
		schema: [],
		messages: { missing: "相邻接口声明之间应留一行空行" },
	},

	/**
	 * 为当前文件创建接口声明检查器
	 * @param context ESLint 提供的源码与问题报告上下文
	 */
	create(context) {
		const source = context.sourceCode;
		const newline = source.text.match(/\r?\n/)?.[0] ?? "\n";
		let lastEnd = -1;

		return {
			/**
			 * 仅在前一个有效标记属于上一接口时检查间隔
			 * @param node 当前接口声明
			 */
			TSInterfaceDeclaration(node) {
				// 从 export 之前查找上一接口的右花括号，兼容声明末尾的可选分号
				const current = node.parent.declaration === node ? node.parent : node;
				let left = source.getTokenBefore(current);
				const closing = left?.value === ";" ? source.getTokenBefore(left) : left;
				const adjacent = closing?.range[1] === lastEnd;
				lastEnd = node.range[1];
				if (!adjacent) return;

				// 行尾注释跟随上一接口，独占一行的注释和 JSDoc 跟随下一接口
				let right = current;
				for (const comment of source.getCommentsBefore(current)) {
					if (comment.loc.start.line > left.loc.end.line || (comment.type === "Block" && comment.value.startsWith("*"))) {
						right = comment;
						break;
					}
					left = comment;
				}
				if (right.loc.start.line - left.loc.end.line > 1) return;

				// 只替换两侧之间的空白，同一行的接口拆开后沿用原行缩进
				context.report({
					node: current,
					messageId: "missing",

					/**
					 * 在下一接口及其注释前补齐空行
					 * @param fixer ESLint 提供的源码修复器
					 */
					fix(fixer) {
						const indent = source.lines[right.loc.start.line - 1].match(/^\s*/)[0];
						return fixer.replaceTextRange([left.range[1], right.range[0]], newline + newline + indent);
					},
				});
			},
		};
	},
};
