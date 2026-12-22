import { Fragment, useMemo } from "react";
import { parsePatch } from "diff";
import { Decoration, Diff, Hunk, parseDiff } from "react-diff-view";
import "react-diff-view/style/index.css";

/**
 * 按修改前后的行号展示只读补丁，格式不完整时保留全部原文
 * @param props 完整文件头和差异片段
 */
export default function DiffView({ text }: {
	/** Git 补丁或标准统一差异，如 `--- a/before\n+++ b/after\n@@ -1 +1 @@\n-A\n+B\n` */
	text: string;
}) {
	const files = useMemo(() => {
		try {
			// 解析器可能跳过无法识别的行，用原始补丁的片段数和行数核对其输出
			const source = parsePatch(text);
			const parsed = parseDiff(text);
			if (!parsed.length || parsed.length !== source.length) return;
			for (const [index, file] of parsed.entries()) {
				const hunks = source[index]!.hunks;
				if (!hunks.length || file.hunks.length !== hunks.length) return;
				for (const [i, hunk] of file.hunks.entries()) {
					const lines = hunks[i]!.lines.filter(line => !line.startsWith("\\"));
					if (hunk.changes.length !== lines.length) return;
				}
			}
			return parsed;
		} catch {
			// 不修补来源中的缺失行号，也不把不完整的差异当作两份历史版本
			return;
		}
	}, [text]);
	if (!files) return <pre className="raw-patch">{text}</pre>;

	return <div className="patch-view">{files.map((file, index) => <Fragment key={index}>
		{files.length > 1 && <h3 className="mono">{file.newPath || file.oldPath}</h3>}
		<Diff viewType="unified" diffType={file.type} hunks={file.hunks}>
			{hunks => hunks.map((hunk, i) => <Fragment key={i}>
				{(i > 0 || hunk.oldStart > 1 || hunk.newStart > 1) && <Decoration>{hunk.content}</Decoration>}
				<Hunk hunk={hunk}/>
			</Fragment>)}
		</Diff>
	</Fragment>)}</div>;
}
