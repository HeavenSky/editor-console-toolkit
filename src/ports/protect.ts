import { runChecked } from "./scan/exec";
import type { RunCommand } from "./types";

/**
 * 编辑器自身的进程保护。
 *
 * 从扩展宿主进程 (`process.pid`) 沿父进程链一路上溯, 得到的祖先集合就是"绝不可终止"的
 * 名单 —— 里面必然包含编辑器主进程。刻意不按进程名匹配: 名单式判定对 VS Code, Cursor,
 * Windsurf 等各种衍生编辑器都要逐个维护, 而祖先链对所有衍生版天然成立。
 */

/** 防御成环或异常深的链; 正常情况下深度个位数。 */
const MAX_DEPTH = 16;

/**
 * 解析父进程 ID。
 *
 * POSIX 的 `ps -o ppid=` 与 Windows 的 PowerShell 都只输出一个数字, 所以同一个解析函数
 * 通用: 取输出里的第一个整数。
 */
export function parsePpid(stdout: string): number | null {
	const match = /^(\d+)$/.exec(stdout.trim());
	if (!match) return null;
	const ppid = Number(match[1]);
	return Number.isSafeInteger(ppid) ? ppid : null;
}

/** 查询单个进程的父进程; Windows 没有 `ps`, 走 PowerShell。 */
function ppidCommand(pid: number, platform: NodeJS.Platform): [string, string[]] {
	if (platform === "win32") {
		return [
			"powershell.exe",
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`$ErrorActionPreference = 'Stop'; (Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').ParentProcessId`,
			],
		];
	}
	return ["ps", ["-o", "ppid=", "-p", String(pid)]];
}

/**
 * 收集 `pid` 自身与它的全部祖先。
 *
 * 查询中断时保留已经确认的祖先, 但在链补齐前禁止发信号。
 */
export async function collectAncestors(
	pid: number,
	run: RunCommand,
	platform: NodeJS.Platform = process.platform
): Promise<{ pids: ReadonlySet<number>; complete: boolean }> {
	const pids = new Set<number>([pid]);
	let current = pid;

	for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
		let ppid: number | null;
		try {
			const [file, args] = ppidCommand(current, platform);
			const { stdout } = await runChecked(run, file, args);
			ppid = parsePpid(stdout);
		} catch {
			return { pids, complete: false };
		}

		if (ppid === null || pids.has(ppid)) return { pids, complete: false };
		if (ppid === 0 || (platform !== "win32" && ppid === 1)) return { pids, complete: true };
		pids.add(ppid);
		current = ppid;
	}

	return { pids, complete: false };
}
