import initialize, { type Sqlite3Static } from "@sqlite.org/sqlite-wasm";
import { snapshotSchema, type IDetail } from "../../../packages/engine/protocol.js";
import { SnapshotReader, type IQueryDatabase, type TBinding } from "../../../packages/engine/snapshot-reader.js";

/** 一个线程只初始化一次 SQLite，启动失败后允许重新加载 */
let runtime: Promise<Sqlite3Static> | undefined;

/**
 * 将公开数据库装入只读内存，按本地数据库的查询接口返回连接
 * @param sqlite 已初始化的 WASM 模块
 * @param bytes 已校验的站点数据库字节
 */
function connect(sqlite: Sqlite3Static, bytes: Uint8Array): IQueryDatabase {
	const { capi, wasm } = sqlite;
	const db = new sqlite.oo1.DB(":memory:");
	const pointer = wasm.allocFromTypedArray(bytes);
	try {
		// 只读缓冲区的所有权留给分配它的 WASM 模块，关闭数据库之后再释放
		db.checkRc(capi.sqlite3_deserialize(db.pointer!, "main", pointer, bytes.length, bytes.length, capi.SQLITE_DESERIALIZE_READONLY));
		db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");

		// 清单和文件可能分别命中旧缓存，拒绝按新协议解码旧索引
		if (db.selectValue("PRAGMA user_version") !== snapshotSchema ||
			db.selectValue("SELECT schema FROM snapshot_v2") !== snapshotSchema) throw new Error("demoUpdated");
	} catch (error) {
		db.close();
		wasm.dealloc(pointer);
		throw error;
	}
	return {
		// WASM 会在返回前释放语句，不含占位符的查询不能绑定空数组
		prepare: sql => ({
			get: (...values: TBinding[]) => db.selectObject(sql, values.length ? values : undefined),
			all: (...values: TBinding[]) => db.selectObjects(sql, values.length ? values : undefined),
			iterate: (...values: TBinding[]) => db.selectObjects(sql, values.length ? values : undefined)
		}),
		close: () => {
			db.close();
			wasm.dealloc(pointer);
		}
	};
}

/** 提供与本地工作区同形的公开活动、状态及跨来源关系 */
export class DemoReader extends SnapshotReader {
	/**
	 * 打开只读演示数据库，长查询在扫描批次间允许线程接收取消消息
	 * @param bytes 公开 SQLite 快照的内容
	 */
	static async open(bytes: Uint8Array) {
		runtime ??= initialize().catch(error => {
			runtime = undefined;
			throw error;
		});
		return new DemoReader(connect(await runtime, bytes), () => new Promise(resolve => setTimeout(resolve, 0)));
	}

	/**
	 * 重建活动边界状态并附带构建时核实的关联记录
	 * @param id 活动标识
	 * @param before 是否只查看活动发生前的状态
	 * @param compact 是否只读取紧凑列表所需的短属性
	 * @returns 活动详情，找不到相应活动时返回 undefined
	 */
	inspect(id: string, before: boolean, compact = false): IDetail | undefined {
		const detail = this.detail(id, before, compact);
		if (compact) return detail;
		if (!detail) return;
		const row = this.db.prepare("SELECT body FROM related WHERE id=?").get(id);
		if (row) detail.related = JSON.parse(String(row.body));
		return detail;
	}
}
