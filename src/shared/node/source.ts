import { lstatSync } from "node:fs";

/**
 * 根据磁盘文件的身份和元数据生成版本标识
 * @param path 待检查的本机文件路径
 * @returns 由设备号、inode、字节数、修改时间和状态变更时间组成的版本标识，两个时间均以纳秒为单位
 * 普通文件如 `1:42:1024:1767323045000000000:1767323045000000000`，路径不可访问或指向非常规文件时返回空字符串
 */
export function sourceStamp(path: string): string {
	try {
		// 只检查磁盘元数据，轮询时无需读取或解压会话正文
		const st = lstatSync(path, { bigint: true });
		if (st.isFile()) return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
	} catch {
		return "";
	}
	return "";
}
