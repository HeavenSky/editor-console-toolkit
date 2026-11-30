import type { ProcessHandle } from "./nativeHandle";
import { listenerKey } from "./scan/address";
import type { Listener, ProcessEntry } from "./types";

const POLL_INTERVAL_MS = 200;
const MAX_WAIT_MS = 60_000;
const WINDOWS_EXIT_WAIT_MS = 3_000;

export interface KillTarget {
	pid: number;
	expectedCommand: string;
	expectedCreated: string;
	name: string;
	listeners: Listener[];
}

export type KillOutcome = "terminated" | "killed" | "skipped-changed" | "failed";

export interface KillReport {
	target: KillTarget;
	outcome: KillOutcome;
	detail?: string;
}

export interface KillDeps {
	open: (pid: number) => Promise<ProcessHandle | null>;
	verify: (target: KillTarget) => Promise<"valid" | "changed" | "unavailable">;
	wait: (ms: number) => Promise<void>;
	platform: NodeJS.Platform;
	killTimeout: number;
}

export function matchesTarget(entry: ProcessEntry, target: KillTarget): boolean {
	return (
		entry.pid === target.pid &&
		entry.created === target.expectedCreated &&
		entry.command === target.expectedCommand
	);
}

export function matchesListeners(entry: ProcessEntry, target: KillTarget): boolean {
	const keys = new Set(entry.listeners.map(listenerKey));
	return (
		target.listeners.length > 0 &&
		target.listeners.every(listener => keys.has(listenerKey(listener)))
	);
}

async function waitForExit(
	handle: ProcessHandle,
	timeoutMs: number,
	wait: KillDeps["wait"]
): Promise<boolean> {
	for (let elapsed = 0; elapsed < timeoutMs;) {
		if (!(await handle.isAlive())) return true;
		const delay = Math.min(POLL_INTERVAL_MS, timeoutMs - elapsed);
		await wait(delay);
		elapsed += delay;
	}
	return !(await handle.isAlive());
}

async function stop(
	handle: ProcessHandle,
	target: KillTarget,
	deps: KillDeps,
	force: boolean
): Promise<KillOutcome | "still-alive"> {
	if (!(await handle.isAlive())) return "terminated";
	const verified = await deps.verify(target);
	// 只有持有的实例在扫描后仍存活, 才能把按 PID 采样的端点归到这个句柄。
	if (!(await handle.isAlive())) return "terminated";
	if (verified === "changed") return "skipped-changed";
	if (verified === "unavailable") return "failed";
	if (!(await handle.send(force))) return "terminated";

	const timeout =
		deps.platform === "win32"
			? WINDOWS_EXIT_WAIT_MS
			: Math.min(MAX_WAIT_MS, Math.max(0, Number(deps.killTimeout) || 0));
	if (await waitForExit(handle, timeout, deps.wait)) return force ? "killed" : "terminated";
	return "still-alive";
}

async function killOne(target: KillTarget, deps: KillDeps): Promise<KillReport> {
	if (deps.platform !== "linux" && deps.platform !== "win32")
		return { target, outcome: "failed" };
	if (
		!Number.isInteger(target.pid) ||
		target.pid <= 1 ||
		target.pid > 0x7fffffff ||
		target.pid === process.pid ||
		target.listeners.length === 0
	)
		return { target, outcome: "failed" };

	let handle: ProcessHandle | null = null;
	try {
		handle = await deps.open(target.pid);
		if (!handle) return { target, outcome: "terminated" };
		const force = deps.platform === "win32";
		let outcome = await stop(handle, target, deps, force);
		if (!force && outcome === "still-alive") outcome = await stop(handle, target, deps, true);
		return { target, outcome: outcome === "still-alive" ? "failed" : outcome };
	} catch (error) {
		return {
			target,
			outcome: "failed",
			detail: error instanceof Error ? error.message : String(error),
		};
	} finally {
		handle?.close();
	}
}

export async function killProcesses(targets: KillTarget[], deps: KillDeps): Promise<KillReport[]> {
	const reports: KillReport[] = [];
	for (const target of targets) reports.push(await killOne(target, deps));
	return reports;
}

export interface KillSummary {
	terminated: number;
	killed: number;
	skipped: number;
	failed: number;
	/** 未能终止或被跳过的条目, 供上层展示明细。 */
	problems: KillReport[];
}

export function summarizeOutcomes(reports: KillReport[]): KillSummary {
	const summary: KillSummary = { terminated: 0, killed: 0, skipped: 0, failed: 0, problems: [] };

	for (const report of reports) {
		switch (report.outcome) {
			case "terminated":
				summary.terminated += 1;
				break;
			case "killed":
				summary.killed += 1;
				break;
			case "skipped-changed":
				summary.skipped += 1;
				summary.problems.push(report);
				break;
			case "failed":
				summary.failed += 1;
				summary.problems.push(report);
				break;
		}
	}

	return summary;
}

/** 真实等待; 测试注入假实现。 */
export const realWait = (ms: number): Promise<void> =>
	new Promise(resolve => {
		setTimeout(resolve, ms);
	});
