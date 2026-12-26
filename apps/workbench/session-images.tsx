import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ISnapshot } from "../../packages/engine/protocol.ts";
import { Dialog } from "./display.tsx";
import { pagesMode } from "./host.ts";
import { ImageCache } from "./image-cache.ts";
import { tr } from "./i18n.ts";
import { w } from "./messages.ts";
import "./session-images.css";

/** 一张图片在当前快照中的展示位置 */
interface IPosition {
	/** 消息或工具结果的标识 */
	entity: string;

	/** 活动内的图片下标，从 0 开始 */
	index: number;
}

/** 大图弹窗的定位信息，独立于可能被虚拟列表回收的缩略图 */
interface IPreview extends IPosition {
	/** 打开时的缓存，重新读取同一快照后失效 */
	cache: ImageCache;

	/** 用户点击时缩略图对应的内容版本 */
	version: string;
}

/** 工作台中共享同一快照的图片缓存和查看入口 */
interface IImages {
	/** 只在当前快照生命周期内复用的图片 */
	cache: ImageCache;

	/** 从缩略图打开对应版本的大图 */
	open: (preview: IPreview) => void;
}

/** 仅供当前组件渲染的图片资源 */
interface IView {
	/** 按可见性创建和释放的浏览器对象地址 */
	url: string;

	/** 是否来自服务主机的当前文件 */
	file: boolean;

	/** 用于验证大图与缩略图一致的版本 */
	version: string;
}

const Images = createContext<IImages | undefined>(undefined);

/**
 * 按视口订阅图片，离屏、关闭或切换快照时释放浏览器对象地址
 * @param cache 当前快照的图片缓存
 * @param position 活动和图片的定位信息
 * @param version 仅大图传入缩略图版本，未传入时等待缩略图进入视口
 */
function useImage(cache: ImageCache, { entity, index }: IPosition, version?: string) {
	const anchor = useRef<HTMLDivElement>(null);
	const [view, setView] = useState<IView | number>();
	useLayoutEffect(() => {
		// 同一快照重读后可能复用列表节点，在绘制前清除旧文件的预览
		setView(undefined);
		let url: string | undefined;
		let cancel: (() => void) | undefined;
		let visible = false;

		/** 订阅当前图片，缩略图只保留小图地址，原图由缓存统一管理 */
		function show() {
			if (visible) return;
			visible = true;
			cancel = cache.subscribe(entity, index, result => {
				if (typeof result === "number") return setView(result);
				url = URL.createObjectURL(version ? result.original : result.thumbnail);
				setView({ url, version: result.version, file: result.file });
			}, version);
		}

		/** 取消等待中的下载或释放不再展示的图片 */
		function release() {
			visible = false;
			cancel?.();
			if (url) URL.revokeObjectURL(url);
			url = undefined;
		}

		// 大图由用户主动打开，立即复用当前版本
		if (version) {
			show();
			return release;
		}

		// 虚拟列表还会挂载上下方的预备行，等滚动容器和窗口都能看到图片时再读取
		const observer = new IntersectionObserver(entries => {
			const entry = entries.at(-1);
			if (entry && entry.intersectionRatio > 0) show();
			else if (visible) {
				release();
				setView(undefined);
			}
		}, { threshold: 0.001 });
		observer.observe(anchor.current!);
		return () => {
			// 快速收起工具组时，丢弃尚未送达的入屏通知，避免离开后又启动请求
			observer.disconnect();
			observer.takeRecords();
			release();
		};
	}, [cache, entity, index, version]);
	return { anchor, view };
}

/**
 * 使用独立于路径和响应正文的失败提示
 * @param status 失败状态码，未收到结果时省略
 */
function placeholder(status?: number) {
	switch (status) {
		case undefined: return w("loading");
		case 403: return tr("web.imageRestricted", "图片目录未授权", "Image folder not authorized");
		case 409: case 410: return tr("web.imageChanged", "内容已变化，请重新读取会话", "Content changed. Reload the session.");
		case 413: return tr("web.imageLimit", "图片过大", "Image too large");
		case 415: return tr("web.imageFormat", "不支持此图片格式", "Unsupported image format");
		default: return tr("web.imageUnavailable", "图片不可用", "Image unavailable");
	}
}

/** 标识当前文件，提醒用户图片可能和会话记录时不同 */
function FileLabel() {
	return <span className="image-source" title={tr("web.imageCurrentHint", "文件内容可能与会话当时不同", "The file may have changed since this session.")}>
		{tr("web.imageCurrent", "当前文件", "Current file")}
	</span>;
}

/**
 * 在固定空间显示可点击的缩略图或不可用提示，点击图片不改变当前活动选择
 * @param props 所属活动与图片下标
 */
function Thumbnail(props: IPosition) {
	const { cache, open } = useContext(Images)!;
	const { anchor, view } = useImage(cache, props);
	const label = tr("web.imageOpen", "查看第 {index} 张图片", "View image {index}", { index: props.index + 1 });
	return <div className="session-thumbnail" ref={anchor}>
		{typeof view === "object" ? <button type="button" aria-label={label} aria-haspopup="dialog" onClick={event => {
			event.stopPropagation();
			event.currentTarget.focus({ preventScroll: true });
			open({ ...props, cache, version: view.version });
		}}>
			<img src={view.url} alt=""/>
			{view.file && <FileLabel/>}
		</button> : <span role="status">{placeholder(view)}</span>}
	</div>;
}

/**
 * 按记录顺序展示归属于该活动的图片，静态站点不访问服务接口
 * @param props 活动标识和该活动直接拥有的图片数量
 */
export function SessionImages({ entity, count }: {
	/** 图片所属的活动标识 */
	entity: string;

	/** 已识别的图片数，未携带附件时省略 */
	count?: number;
}) {
	const images = useContext(Images);
	if (!images || !count || pagesMode) return null;
	return <div className="session-images">
		{Array.from({ length: count }, (_, index) =>
			<Thumbnail key={JSON.stringify([images.cache.snapshot, entity, index])} entity={entity} index={index}/>)}
	</div>;
}

/**
 * 默认按窗口查看完整图片，切换到原始尺寸后可以滚动检查截图细节
 * @param props 打开图片时的活动定位和缩略图版本
 */
function Viewer(props: IPreview) {
	const { view } = useImage(props.cache, props, props.version);
	const [original, setOriginal] = useState(false);
	return <div className="image-viewer">
		{typeof view === "object" ? <>
			<div className="bar">
				{view.file && <FileLabel/>}<i/>
				<button type="button" onClick={() => setOriginal(!original)}>
					{original ? tr("web.imageFit", "适应窗口", "Fit to window") : tr("web.imageActual", "原始尺寸", "Actual size")}
				</button>
			</div>
			<div className="image-surface" data-original={original} tabIndex={0}>
				<img src={view.url} alt={tr("web.imageNumber", "图片 {index}", "Image {index}", { index: props.index + 1 })}/>
			</div>
		</> : <p className="empty" role="status">{placeholder(view)}</p>}
	</div>;
}

/**
 * 在列表之外保留大图弹窗，切换快照时销毁旧缓存并关闭预览
 * @param props 当前快照和共享图片的工作台界面
 */
export function ImageProvider({ snapshot, children }: {
	/** 工作台已载入的快照，空白页省略 */
	snapshot?: ISnapshot;

	/** 共用图片数据的会话与详情面板 */
	children: ReactNode;
}) {
	const [preview, setPreview] = useState<IPreview>();

	// 服务可能复用索引标识，但重读后本机图片可能变化，只在翻页等复用同一快照对象时沿用缓存
	const images = useMemo(() => snapshot && !pagesMode ? { cache: new ImageCache(snapshot.id), open: setPreview } : undefined, [snapshot]);
	useEffect(() => { setPreview(undefined); }, [snapshot]);
	return <Images.Provider value={images}>
		{children}
		{preview && preview.cache === images?.cache && <Dialog title={tr("web.imagePreview", "查看图片", "Image preview")} onClose={() => setPreview(undefined)}>
			<Viewer {...preview}/>
		</Dialog>}
	</Images.Provider>;
}
