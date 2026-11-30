import { runChecked } from "./scan/exec";
import { parseJsonArray } from "./scan/win32";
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
 * POSIX 的 `ps -o ppid=` 只输出一个数字。
 */
export function parsePpid(stdout: string): number | null {
	const match = /^(\d+)$/.exec(stdout.trim());
	if (!match) return null;
	const ppid = Number(match[1]);
	return Number.isSafeInteger(ppid) ? ppid : null;
}

type Protection = { pids: ReadonlySet<number>; complete: boolean };

const WINDOWS_PARENTS = [
	"$ErrorActionPreference = 'Stop';",
	"Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object {",
	"$created = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().Ticks.ToString([cultureinfo]::InvariantCulture) }",
	"[pscustomobject]@{ pid = $_.ProcessId; parent = $_.ParentProcessId; created = $created }",
	"} | ConvertTo-Json -Compress",
].join("\n");

async function collectWindowsAncestors(pid: number, run: RunCommand): Promise<Protection> {
	const pids = new Set([pid]);
	try {
		const { stdout } = await runChecked(run, "powershell.exe", [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			WINDOWS_PARENTS,
		]);
		const rows = parseJsonArray<{ pid: number; parent: number; created: string | null }>(
			stdout
		);
		const snapshot = new Map(rows.map(row => [row.pid, row]));
		let current = snapshot.get(pid);
		for (let depth = 0; depth < MAX_DEPTH && current; depth++) {
			if (
				typeof current.created !== "string" ||
				!/^\d+$/.test(current.created) ||
				!Number.isInteger(current.parent) ||
				current.parent < 0 ||
				pids.has(current.parent)
			)
				break;
			if (current.parent === 0) return { pids, complete: true };
			const parent = snapshot.get(current.parent);
			if (!parent) return { pids, complete: true };
			if (typeof parent.created !== "string" || !/^\d+$/.test(parent.created)) break;
			// 父 PID 指向更晚创建的实例时, 旧父进程已退出。
			if (BigInt(parent.created) > BigInt(current.created)) return { pids, complete: true };
			pids.add(parent.pid);
			current = parent;
		}
	} catch {
		// 查询失败时保留已经识别的 PID, 暂停终止。
	}
	return { pids, complete: false };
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
): Promise<Protection> {
	if (platform === "win32") return collectWindowsAncestors(pid, run);
	const pids = new Set<number>([pid]);
	let current = pid;

	for (let depth = 0; depth < MAX_DEPTH; depth += 1) {
		let ppid: number | null;
		try {
			const { stdout } = await runChecked(run, "ps", ["-o", "ppid=", "-p", String(current)]);
			ppid = parsePpid(stdout);
		} catch {
			return { pids, complete: false };
		}

		if (ppid === null || pids.has(ppid)) return { pids, complete: false };
		if (ppid === 0 || ppid === 1) return { pids, complete: true };
		pids.add(ppid);
		current = ppid;
	}

	return { pids, complete: false };
}
