/** 已核对来源的压缩原图和供列表展示的小图，均只在当前快照内复用 */
interface IImage {
	/** 服务返回的原始图片字节 */
	original: Blob;

	/** 浏览器缩小后的静态预览 */
	thumbnail: Blob;

	/** 是否读取自服务主机上的当前文件 */
	file: boolean;

	/** 点击预览后再次读取时需要核对的内容版本 */
	version: string;
}

/** 图片读取完成通知，数字为失败状态码，零表示连接失败 */
type TReceive = (result: IImage | number) => void;

/** 同一图片的共享读取任务 */
interface IRequest {
	/** 获取原图的相对地址，仅含快照内定位信息 */
	url: string;

	/** 原图在快照内的缓存键 */
	key: string;

	/** 最后一位使用者离开时取消网络读取和后续缩放 */
	controller: AbortController;

	/** 当前仍可见的预览或大图 */
	listeners: Set<TReceive>;
}

/**
 * 等比缩小一帧并释放原尺寸位图，限制列表中每张图的解码占用
 * @param source 已通过服务端格式、字节数和像素限制检查的图片
 * @param signal 所有使用者都已离开时取消剩余处理
 */
async function thumbnail(source: Blob, signal: AbortSignal) {
	const bitmap = await createImageBitmap(source);
	try {
		// 为高像素密度屏保留两倍分辨率，避免放大小图
		signal.throwIfAborted();
		const scale = Math.min(1, 320 / bitmap.width, 192 / bitmap.height);
		const canvas = document.createElement("canvas");
		canvas.width = Math.max(1, Math.round(bitmap.width * scale));
		canvas.height = Math.max(1, Math.round(bitmap.height * scale));
		const context = canvas.getContext("2d");
		if (!context) throw new Error();
		context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
		return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject()));
	} finally {
		bitmap.close();
	}
}

/** 管理单个会话快照的可见图片读取，限制同时解码的张数和已完成图片的保留量 */
export class ImageCache {
	/** 数据所属的快照标识 */
	readonly snapshot: string;

	/** 以活动和图片序号索引的近期使用记录，最久未访问的排在前面 */
	private readonly recent = new Map<string, IImage>();

	/** 包含原图和缩略图的缓存字节数 */
	private bytes = 0;

	/** 合并同一版本的在途请求，避免对话和详情重复读取 */
	private readonly pending = new Map<string, IRequest>();

	/** 按进入视口的顺序等待空闲名额的图片 */
	private readonly waiting = new Set<IRequest>();

	/** 正在下载或解码的图片数 */
	private active = 0;

	/**
	 * 为当前快照建立独立缓存，切换会话后不再共享图片
	 * @param snapshot 工作台持有的快照标识
	 */
	constructor(snapshot: string) {
		this.snapshot = snapshot;
	}

	/**
	 * 订阅图片，优先复用同一快照和同一版本的原图
	 * @param entity 图片所属的消息或工具结果标识
	 * @param index 该活动中的图片下标，从 0 开始
	 * @param receive 图片就绪或不可用时触发的回调
	 * @param version 点击大图时提供的缩略图版本，省略时读取当前内容
	 * @returns 图片离开视口或关闭大图时的取消函数
	 */
	subscribe(entity: string, index: number, receive: TReceive, version?: string) {
		const key = JSON.stringify([entity, index]);
		const cached = this.recent.get(key);
		if (cached) {
			this.recent.delete(key);
			this.recent.set(key, cached);
			receive(version && version !== cached.version ? 409 : cached);
			return;
		}

		// 版本参数确保缩略图被逐出缓存后仍能核对新读取的大图
		const params = new URLSearchParams({ snapshot: this.snapshot, entity, index: String(index) });
		if (version) params.set("version", version);
		const url = "/api/image?" + params;
		let request = this.pending.get(url);
		if (!request) {
			request = { url, key, listeners: new Set(), controller: new AbortController() };
			this.pending.set(url, request);
			this.waiting.add(request);
		}
		request.listeners.add(receive);
		this.pump();
		return () => {
			request.listeners.delete(receive);
			if (request.listeners.size || this.pending.get(url) !== request) return;
			this.waiting.delete(request);
			this.pending.delete(url);
			request.controller.abort();
		};
	}

	/** 下载和解码共享并发名额，避免长对话滚动时积压已下载的大图 */
	private pump() {
		for (const task of this.waiting) {
			if (this.active >= 3) return;
			this.waiting.delete(task);
			this.active++;
			void this.read(task).finally(() => {
				this.active--;
				if (this.pending.get(task.url) === task) this.pending.delete(task.url);
				this.pump();
			});
		}
	}

	/**
	 * 读取同源二进制响应并在浏览器内缩放，丢弃已离开视口的结果
	 * @param task 已取得并发名额的图片任务
	 */
	private async read(task: IRequest) {
		const signal = task.controller.signal;
		let result: IImage | number;
		try {
			const response = await fetch(task.url, { signal, headers: { "x-agent-insights": "1" }, redirect: "error" });
			if (!response.ok) result = response.status;
			else {
				const original = await response.blob();
				signal.throwIfAborted();
				const version = response.headers.get("x-image-version");
				if (!version) throw new Error();
				const preview = await thumbnail(original, signal);
				signal.throwIfAborted();
				result = { original, thumbnail: preview, version, file: response.headers.get("x-image-source") === "file" };
				this.remember(task.key, result);
			}
		} catch {
			result = 0;
		}
		if (!signal.aborted) for (const receive of task.listeners) receive(result);
	}

	/**
	 * 按最近访问顺序最多保留 64 张图片或 32 MiB，单张超限时仅交给当前订阅者
	 * @param key 活动和图片序号组成的缓存键
	 * @param image 已完成解码的图片
	 */
	private remember(key: string, image: IImage) {
		const budget = 32 * 1024 * 1024;
		const size = image.original.size + image.thumbnail.size;
		if (size > budget || this.recent.has(key)) return;
		this.recent.set(key, image);
		this.bytes += size;
		for (const [id, old] of this.recent) {
			if (this.recent.size <= 64 && this.bytes <= budget) break;
			this.recent.delete(id);
			this.bytes -= old.original.size + old.thumbnail.size;
		}
	}
}
