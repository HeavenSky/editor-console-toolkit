import {
	existsSync,
	chmodSync,
	closeSync,
	linkSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { FsSeam } from "./types";
import { createWindowsStage, STAGED_FILENAME } from "./windowsStage";

/**
 * 本功能域唯一的磁盘出口。
 *
 * 错误一律原样抛出 —— 编排层要靠 `error.code` 区分"没权限"和"真的坏了", 包一层就把这个
 * 信息丢了。
 */
export const realFs: FsSeam = {
	exists: path => existsSync(path),
	readBytes: path => readFileSync(path),
	writeBytes: (path, bytes, mode) => {
		writeFileSync(path, bytes, { flag: "wx", mode });
		if (process.platform !== "win32") chmodSync(path, mode);
	},
	link: (from, to) => linkSync(from, to),
	rename: (from, to) => {
		renameSync(from, to);
	},
	remove: path => {
		unlinkSync(path);
	},
	list: dir => readdirSync(dir),
	mode: path => {
		const stat = lstatSync(path);
		if (!stat.isFile()) throw new Error("Expected a regular file");
		return stat.mode & 0o777;
	},
	resolve: path => realpathSync(path),
	acquireLock: path => {
		closeSync(openSync(path, "wx", 0o600));
	},
	removeDir: path => {
		rmdirSync(path);
	},
	temporaryDir: (parent, prefix) => mkdtempSync(join(realpathSync(parent), prefix)),
	stageFile: (parent, bytes) => {
		if (process.platform === "win32") return createWindowsStage(bytes);
		const root = realpathSync(parent);
		const stat = lstatSync(root);
		if (
			!stat.isDirectory() ||
			(process.getuid !== undefined &&
				((stat.uid !== 0 && stat.uid !== process.getuid()) ||
					((stat.mode & 0o022) !== 0 && (stat.mode & 0o1000) === 0)))
		) {
			throw new Error("The temporary folder has unsafe ownership or permissions.");
		}
		const directory = mkdtempSync(join(root, "editor-console-toolkit-"));
		const path = join(directory, STAGED_FILENAME);
		try {
			writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
			return { path };
		} catch (error) {
			try {
				if (existsSync(path)) unlinkSync(path);
				rmdirSync(directory);
			} catch {
				// 只清理本次创建的暂存目录。保留原始写入错误。
			}
			throw error;
		}
	},
};

export const stagingDir = tmpdir();
