import { useRef, type ReactNode } from "react";
import { DropdownMenu, Tabs } from "radix-ui";
import { IconButton, portal } from "./display.tsx";
import { CaretRight, Check, Moon, Refresh, Sessions, Settings, Sun, Translate, X } from "./icons.ts";
import { changeLanguage, languagePreference, languages, tr } from "./i18n.ts";
import { w } from "./messages.ts";
import { openSettings, update, useApp } from "./model.ts";
import { SettingsPage, type IPreferences } from "./settings.tsx";

/**
 * 在左下角提供设置页入口和可直接执行的常用操作
 * @param props 工作台主题与布局操作
 */
export function SettingsMenu({ light, theme, reset }: IPreferences) {
	const opening = useRef(false);
	const restoring = useRef(false);
	return <DropdownMenu.Root>
		<DropdownMenu.Trigger asChild>
			<IconButton id="show-settings" label={w("settings")} icon={Settings} tipSide="right" onFocus={e => {
				if (restoring.current) e.preventDefault();
			}}/>
		</DropdownMenu.Trigger>
		<DropdownMenu.Portal container={portal()}>
			<DropdownMenu.Content className="popup menu settings-menu" side="right" align="end" sideOffset={4} collisionPadding={6}
				onCloseAutoFocus={e => {
					// 打开设置时交给搜索框接管焦点，其余操作返回齿轮并抑制提示气泡
					if (opening.current) e.preventDefault();
					opening.current = false;
					restoring.current = true;
					queueMicrotask(() => {restoring.current = false;});
				}}>
				<DropdownMenu.Item onSelect={() => {
					opening.current = true;
					openSettings();
				}}><Settings/>{w("openSettings")}</DropdownMenu.Item>
				<DropdownMenu.Separator/>
				<DropdownMenu.Item onSelect={theme}>{light ? <Moon/> : <Sun/>}{w("toggleTheme")}</DropdownMenu.Item>
				<DropdownMenu.Sub>
					<DropdownMenu.SubTrigger>
						<Translate/>{tr("web.language", "显示语言", "Display language")}<i/><CaretRight/>
					</DropdownMenu.SubTrigger>
					<DropdownMenu.Portal container={portal()}>
						<DropdownMenu.SubContent className="popup menu settings-languages" sideOffset={4} collisionPadding={6}>
							<DropdownMenu.RadioGroup value={languagePreference()} onValueChange={changeLanguage}>
								{[["auto", w("followBrowser")] as const, ...languages()].map(([id, name]) =>
									<DropdownMenu.RadioItem key={id} value={id}>
										<DropdownMenu.ItemIndicator><Check/></DropdownMenu.ItemIndicator>{name}
									</DropdownMenu.RadioItem>)}
							</DropdownMenu.RadioGroup>
						</DropdownMenu.SubContent>
					</DropdownMenu.Portal>
				</DropdownMenu.Sub>
				<DropdownMenu.Item onSelect={reset}><Refresh/>{w("resetLayout")}</DropdownMenu.Item>
			</DropdownMenu.Content>
		</DropdownMenu.Portal>
	</DropdownMenu.Root>;
}

/**
 * 在会话与设置之间切换，保留后台分析组件和两个页面的滚动位置
 * @param props 工作台操作和包含检查器的会话区域
 */
export function Workspace({ children, ...preferences }: IPreferences & {
	/** 原有分析视图、检查器及其分隔条 */
	children: ReactNode;
}) {
	const settings = useApp(s => s.settings);
	const active = !!settings?.active;

	/** 关闭设置后将键盘焦点移回会话或无会话时的入口 */
	function close() {
		update({ settings: undefined });
		requestAnimationFrame(() => {
			// 最大化时会话列表仍在文档中，优先聚焦可见的检查器按钮
			const target = document.querySelector<HTMLElement>(".maximized .inspect-resize")
				?? document.querySelector<HTMLElement>("#events[tabindex], #central .landing button")
				?? document.getElementById("query");
			(target ?? document.getElementById("show-settings"))?.focus({ preventScroll: true });
		});
	}

	// 标签切换只改变可见性，避免重新创建时间轴和虚拟列表
	return <Tabs.Root className="workspace-pages" value={active ? "settings" : "session"}
		onValueChange={value => update({ settings: { active: value === "settings" } })}>
		{settings && <div className="workspace-tabs">
			<Tabs.List aria-label={w("workspaceTabs")}>
				<Tabs.Trigger value="session"><Sessions/>{w("sessionAnalysis")}</Tabs.Trigger>
				<Tabs.Trigger value="settings"><Settings/>{w("settings")}</Tabs.Trigger>
			</Tabs.List>
			<IconButton icon={X} label={w("closeSettings")} onClick={close}/>
		</div>}
		<Tabs.Content forceMount value="session" className="workspace-page" tabIndex={-1} inert={active}>
			{children}
		</Tabs.Content>
		{settings && <Tabs.Content forceMount value="settings" className="workspace-page" tabIndex={-1} inert={!active}>
			<div id="settings-page"><SettingsPage {...settings} {...preferences}/></div>
		</Tabs.Content>}
	</Tabs.Root>;
}
