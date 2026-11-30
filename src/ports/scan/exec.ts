import { execFile } from "node:child_process";

import type { RunCommand } from "../types";

/**
 * 全插件唯一的子进程出口。
 *
 * 传 argv 数组, 并保留正常退出码; 超时、信号中止和超出缓冲区时一律丢弃部分输出。
 */
const TIMEOUT_MS = 5000;

/** 输出上限, 防止异常情况下把整个进程列表读进内存。 */
const MAX_BUFFER = 8 * 1024 * 1024;

export const runCommand: RunCommand = (file, args) =>
	new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{
				timeout: TIMEOUT_MS,
				maxBuffer: MAX_BUFFER,
				encoding: "utf8",
				env: process.platform === "win32" ? process.env : { ...process.env, LC_ALL: "C" },
			},
			(error, stdout, stderr) => {
				const code = error && typeof error.code === "number" ? error.code : 0;

				if (error && (error.killed || error.signal || typeof error.code !== "number")) {
					const reason =
						typeof error.code === "string"
							? error.code
							: error.killed
								? "timed out"
								: error.signal;
					reject(
						new Error(`${file}: ${reason ?? "could not execute"}`, { cause: error })
					);
					return;
				}

				resolve({ stdout, stderr, code });
			}
		);
	});

export async function runChecked(
	run: RunCommand,
	file: string,
	args: string[],
	allowNoMatch = false
): ReturnType<RunCommand> {
	const result = await run(file, args);
	if (result.code === 0) return result;
	if (allowNoMatch && result.code === 1 && !result.stdout.trim() && !result.stderr.trim())
		return result;
	throw new Error(`${file}: exit ${result.code}`);
}
