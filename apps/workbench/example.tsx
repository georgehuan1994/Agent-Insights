import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { Tooltip } from "radix-ui";
import { embedded } from "./host.ts";
import { tr, useLanguageVersion } from "./i18n.ts";
import { localizedContributions, w } from "./messages.ts";
import { Dialog, IconButton, ROW_HEIGHT } from "./display.tsx";
import { ExternalLink, Refresh, Sidebar, X } from "./icons.ts";
import { demoLink, inspect, select, startDemo, update, useApp } from "./model.ts";
import { Browser } from "./events.tsx";
import { Inspector } from "./inspector.tsx";
import { axisFor } from "./timeline.tsx";
import "./example.css";

/** 在独立文档中挂载活动搜索或检查器，与完整工作台共用会话索引和查询逻辑 */
export function Example() {
	const { at, catalog, data, busy, drawer, error, notice } = useApp();
	const language = useLanguageVersion();
	const [target, setTarget] = useState("");
	const search = embedded === "taa-search";
	const selected = !data ? "" : search ? target : at.selected;
	const session = catalog.sessions.find(row => row.entries.some(item => item.id === at.entry));
	const source = catalog.plugins.find(plugin => plugin.id === session?.plugin);
	const extensions = useMemo(() => localizedContributions(source), [source, language]);
	const axis = useMemo(() => search && data ? axisFor(data, at.clock) : undefined, [search, data, at.clock]);

	// 快捷键只在当前实例有焦点时生效，检查器弹出期间由模态面板接管
	useEffect(() => {
		if (!search || drawer) return;

		/**
		 * 将工作台的查找快捷键交给嵌入的活动搜索框
		 * @param event 当前示例文档收到的按键
		 */
		function focusQuery(event: KeyboardEvent) {
			if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "f") return;
			const query = document.getElementById("query");
			if (!query) return;
			event.preventDefault();
			query.focus({ preventScroll: true });
		}
		window.addEventListener("keydown", focusQuery);
		return () => window.removeEventListener("keydown", focusQuery);
	}, [search, drawer]);

	/** 在窄屏也允许显式查看命中，普通单击只改变事件列表的选择 */
	function showDetail() {
		if (!selected) return;
		if (at.selected !== selected) select(selected, true);
		inspect();
	}

	// 关闭临时检查器时不卸载列表，保留搜索、折叠状态和滚动位置
	const inspector = data && <Inspector data={data} extensions={extensions} large={false}/>;
	return <Tooltip.Provider delayDuration={450} disableHoverableContent>
		<div className="shell example" data-embed={embedded} style={{ "--row-height": ROW_HEIGHT + "px" } as CSSProperties}>
			<div className="bar example-actions">
				{search ? <button onClick={showDetail} disabled={!selected}><Sidebar/>{tr("web.demo.details", "查看详情", "View details")}</button> :
					session && <small className="truncate" title={session.title}>{session.agent} · {session.title}</small>}
				<button disabled={busy} onClick={() => void startDemo()}><Refresh/>{error ? tr("web.demo.retry", "重试", "Retry") :
					tr("web.demo.reset", "恢复示例", "Reset example")}</button>
				<a href={demoLink(selected)} target="_blank" rel="noopener">{tr("web.demo.open", "打开完整演示", "Open full demo")}<ExternalLink/></a>
			</div>
			{!data ? <div className="empty" role="status">{error?.() || w("loading")}</div> :
				axis ? <Browser data={data} axis={axis} extensions={extensions} selectEvent={select} onTarget={setTarget}/> : inspector}
			{notice && <div className="notice row" role="status">
				<span>{notice()}</span><IconButton label={w("dismiss")} icon={X} onClick={() => update({ notice: undefined })}/>
			</div>}
			{search && drawer === "inspect" && <Dialog title={w("inspector")} onClose={() => update({ drawer: undefined })}>
				{inspector}
			</Dialog>}
		</div>
	</Tooltip.Provider>;
}
