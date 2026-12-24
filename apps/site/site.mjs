const english = document.documentElement.lang === "en";
const switcher = document.querySelector(".language");

const trace = document.querySelector(".trace");
if (trace) {
	const records = trace.querySelectorAll("template");
	const calls = Array.from(trace.querySelectorAll("button[data-tool]")).sort((a, b) => a.dataset.index - b.dataset.index);
	const detail = trace.querySelector("#trace-detail");
	const scope = trace.querySelector(".scope");
	const cursor = trace.querySelector(".cursor span");
	const marks = scope.querySelectorAll(".axis div span");
	const play = trace.querySelector(".play");
	let timer;
	let paused = false;
	let current = calls.findIndex(button => button.getAttribute("aria-pressed") === "true");

	/** 小屏横向滚动到所选活动，保持文档垂直位置与键盘焦点 */
	function reveal() {
		// 避开游标读数两侧相邻的刻度文字，在不同宽度下保留其余刻度
		const box = cursor.getBoundingClientRect();
		const bounds = Array.from(marks, mark => mark.getBoundingClientRect());
		marks.forEach((mark, i) => {
			const overlaps = bounds[i].right > box.left - 4 && bounds[i].left < box.right + 4;
			mark.style.visibility = overlaps ? "hidden" : "";
		});

		const offset = box.left - scope.getBoundingClientRect().left;
		const label = scope.querySelector(".axis>span").offsetWidth;
		if (offset < label || offset + box.width > scope.clientWidth) {
			scope.scrollLeft += offset + box.width / 2 - (scope.clientWidth + label) / 2;
		}
	}

	/**
	 * 在同一时间轴上切换工具，游标、回执和完整演示入口保持同步
	 * @param index 按时间排列的调用下标，允许从端点循环
	 */
	function select(index) {
		calls[current].setAttribute("aria-pressed", "false");
		current = (index + calls.length) % calls.length;
		const button = calls[current];
		button.setAttribute("aria-pressed", "true");
		trace.style.setProperty("--cursor", button.style.getPropertyValue("--at"));
		cursor.textContent = button.dataset.time;
		detail.replaceChildren(records[current].content.cloneNode(true));
		const url = new URL(switcher.href);
		url.searchParams.set("call", current);
		switcher.href = url;
		reveal();
	}

	/** 停在当前回执，读者可以继续播放或自行选中其他工具 */
	function pause() {
		clearInterval(timer);
		paused = current < calls.length - 1;
		play.setAttribute("aria-pressed", "false");
		play.querySelector("span").textContent = paused ? (english ? "Resume" : "继续回放") : (english ? "Replay" : "逐项回放");
	}

	// 只在读者主动播放时定时切换，时间轴仍显示实际的调用起止时刻
	play.addEventListener("click", () => {
		if (play.getAttribute("aria-pressed") === "true") return pause();
		select(paused ? current + 1 : 0);
		if (current === calls.length - 1) return pause();
		play.setAttribute("aria-pressed", "true");
		play.querySelector("span").textContent = english ? "Pause" : "暂停回放";
		timer = setInterval(() => {
			select(current + 1);
			if (current === calls.length - 1) pause();
		}, 2500);
	});
	document.addEventListener("visibilitychange", () => {
		if (document.hidden && play.getAttribute("aria-pressed") === "true") pause();
	});

	/**
	 * 手动导航优先，避免下一次定时切换覆盖读者正在查看的回执
	 * @param index 在全部调用中的时间顺序
	 */
	function choose(index) {
		select(index);
		if (paused || play.getAttribute("aria-pressed") === "true") pause();
	}

	for (const [index, button] of calls.entries()) button.addEventListener("click", () => choose(index));
	for (const button of trace.querySelectorAll("[data-step]")) {
		button.addEventListener("click", () => choose(current + Number(button.dataset.step)));
	}
	scope.addEventListener("keydown", event => {
		if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
		event.preventDefault();
		choose(current + (event.key === "ArrowRight" ? 1 : -1));
		calls[current].focus({ preventScroll: true });
	});
	// 语言切换沿用选中的工具，不自动启动播放
	const selected = new URLSearchParams(location.search).get("call");
	const index = calls.findIndex(button => button.dataset.index === selected);
	if (index >= 0) select(index);
	new ResizeObserver(reveal).observe(scope);
	if (location.hash === "#install") switcher.hash = "#install";
	window.addEventListener("hashchange", () => switcher.hash = location.hash === "#install" ? "#install" : "");
}

// 复制只取代码本身，保留多行命令的换行，不带高亮标签或提示
for (const terminal of document.querySelectorAll(".terminal")) {
	const command = terminal.querySelector("code");
	const status = terminal.querySelector("[role=status]");
	let timeout;
	terminal.querySelector("button").addEventListener("click", async () => {
		try {
			await navigator.clipboard.writeText(command.textContent);
			status.textContent = english ? "Copied" : "已复制";
		} catch {
			// 剪贴板不可用时选中原命令，读者仍可通过系统快捷键复制
			getSelection().selectAllChildren(command);
			status.textContent = english ? "Copy the selection manually" : "请复制选中的命令";
		}
		clearTimeout(timeout);
		timeout = setTimeout(() => status.textContent = "", 2200);
	});
}

const contents = document.querySelector("aside details");
if (contents) {
	const mobile = matchMedia("(max-width: 800px)");
	const header = document.querySelector("body>header");
	const sidebar = contents.parentElement;
	const links = Array.from(contents.querySelectorAll("a"));
	const sections = links.map(link => document.getElementById(link.hash.slice(1)));
	const last = sections.length - 1;
	let previous;

	/** 根据未吸顶的章节起点计算目录，末章不足一屏时以文档底部为准 */
	function highlight() {
		const top = header.getBoundingClientRect().bottom;
		const bottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2;
		const active = bottom ? last : sections.findLastIndex(section => section.getBoundingClientRect().top <= top + 2);

		// 切换语言时优先保留正在看的子标题或交互示例
		const chapter = sections[active];
		let anchor = chapter?.id ?? "";
		if (chapter && !bottom) {
			const offset = top + chapter.querySelector("h2").offsetHeight + 22;
			const blocks = Array.from(chapter.querySelectorAll("h3,figure"));
			anchor = blocks.findLast(block => block.getBoundingClientRect().top <= offset)?.id ?? anchor;
		}
		if (switcher.hash.slice(1) !== anchor) switcher.hash = anchor;

		// 只滚动目录本身，避免选中项反过来改变正文的滚动位置
		if (active === previous) return;
		sections[last].parentElement.classList.toggle("last-chapter", active === last);
		links[previous]?.removeAttribute("aria-current");
		previous = active;
		const link = links[active];
		if (!link) return;
		link.setAttribute("aria-current", "location");
		if (mobile.matches || !contents.open) return;
		const bounds = sidebar.getBoundingClientRect();
		const item = link.getBoundingClientRect();
		if (item.bottom > bounds.bottom) sidebar.scrollTop += item.bottom - bounds.bottom;
		else if (item.top < bounds.top) sidebar.scrollTop -= bounds.top - item.top;
	}

	// 窄屏目录与正文单列排布，定位后将页面宽度全部交给正文
	contents.open = !mobile.matches;
	mobile.addEventListener("change", () => contents.open = !mobile.matches);
	contents.addEventListener("click", event => {
		if (mobile.matches && event.target.closest("a")) contents.open = false;
	});

	/**
	 * 为章节内的跳转留出吸顶标题的实际高度，英文标题在窄屏上可能换行
	 * @param headings 本次需要测量的章节标题
	 */
	function measure(headings) {
		const heights = headings.map(heading => heading.offsetHeight);
		headings.forEach((heading, i) => heading.parentElement.style.setProperty("--heading-height", heights[i] + "px"));
	}

	// 浏览器可能在首次尺寸通知之前跳转到书签，此时 :target 尚未生效
	const headings = sections.map(section => section.querySelector("h2"));
	if (location.hash) measure(headings);
	const observer = new ResizeObserver(entries => {
		measure(entries.map(entry => entry.target));
		highlight();
	});
	for (const heading of headings) observer.observe(heading);
	window.addEventListener("scroll", highlight, { passive: true });
	window.addEventListener("resize", highlight);
	window.addEventListener("pageshow", highlight);
	highlight();
}
