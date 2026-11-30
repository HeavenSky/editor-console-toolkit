import { describe, expect, it, vi } from "vitest";

import {
	killProcesses,
	matchesListeners,
	matchesTarget,
	summarizeOutcomes,
	type KillDeps,
	type KillReport,
	type KillTarget,
} from "../../src/ports/kill";
import type { ProcessEntry } from "../../src/ports/types";

const target: KillTarget = {
	pid: 41802,
	expectedCreated: "123",
	expectedCommand: "node server.js",
	name: "node",
	listeners: [
		{ protocol: "TCP", address: "127.0.0.1", port: 5173 },
		{ protocol: "UDP", address: "::1", port: 41234 },
	],
};

const entry: ProcessEntry = {
	pid: target.pid,
	ppid: null,
	name: target.name,
	user: "",
	cwd: null,
	command: target.expectedCommand,
	created: target.expectedCreated,
	etime: "",
	listeners: structuredClone(target.listeners),
	origin: "workspace",
	killable: true,
};

function harness(platform: NodeJS.Platform = "linux", exitAfter = 1) {
	let sends = 0;
	const events: string[] = [];
	const handle = {
		isAlive: vi.fn(async () => sends < exitAfter),
		send: vi.fn(async (force: boolean) => {
			events.push(force ? "force" : "term");
			sends++;
			return true;
		}),
		close: vi.fn(),
	};
	const open = vi.fn(async () => {
		events.push("open");
		return handle;
	});
	const verify = vi.fn<KillDeps["verify"]>(async () => {
		events.push("verify");
		return "valid";
	});
	const wait = vi.fn(async (_ms: number) => {});
	const deps: KillDeps = { open, verify, wait, platform, killTimeout: 450 };
	return { handle, open, verify, wait, deps, events };
}

describe("端口目标复核", () => {
	it("要求 PID、创建标识、命令行以及全部选中端点一致", () => {
		expect(matchesTarget(entry, target)).toBe(true);
		expect(matchesTarget({ ...entry, created: "456" }, target)).toBe(false);
		expect(matchesTarget({ ...entry, command: "node other.js" }, target)).toBe(false);
		expect(matchesListeners(entry, target)).toBe(true);
		expect(
			matchesListeners({ ...entry, listeners: target.listeners.slice(0, 1) }, target)
		).toBe(false);
		expect(
			matchesListeners(
				{
					...entry,
					listeners: [target.listeners[0], { ...target.listeners[1], address: "::" }],
				},
				target
			)
		).toBe(false);
	});
});

describe("通过原生句柄终止", () => {
	it("先持有句柄, 复核后发送 SIGTERM 并关闭句柄", async () => {
		const h = harness();
		const [result] = await killProcesses([target], h.deps);
		expect(result.outcome).toBe("terminated");
		expect(h.events).toEqual(["open", "verify", "term"]);
		expect(h.open).toHaveBeenCalledExactlyOnceWith(target.pid);
		expect(h.verify).toHaveBeenCalledExactlyOnceWith(target);
		expect(h.handle.close).toHaveBeenCalledOnce();
	});

	it("Linux 在同一个句柄上复核并升级, 等待不超过设定时间", async () => {
		const h = harness("linux", 2);
		const [result] = await killProcesses([target], h.deps);
		expect(result.outcome).toBe("killed");
		expect(h.events).toEqual(["open", "verify", "term", "verify", "force"]);
		expect(h.wait.mock.calls).toEqual([[200], [200], [50]]);
		expect(h.open).toHaveBeenCalledOnce();
		expect(h.handle.close).toHaveBeenCalledOnce();
	});

	it("升级前原监听消失, 即使进程仍存活也停止发送", async () => {
		const h = harness("linux", Infinity);
		h.verify.mockResolvedValueOnce("valid").mockResolvedValueOnce("changed");
		const [result] = await killProcesses([target], h.deps);
		expect(result.outcome).toBe("skipped-changed");
		expect(h.handle.send.mock.calls).toEqual([[false]]);
	});

	it.each(["changed", "unavailable"] as const)("复核结果为 %s 时释放句柄", async verification => {
		const h = harness();
		h.verify.mockResolvedValue(verification);
		const [result] = await killProcesses([target], h.deps);
		expect(result.outcome).toBe(verification === "changed" ? "skipped-changed" : "failed");
		expect(h.handle.send).not.toHaveBeenCalled();
		expect(h.handle.close).toHaveBeenCalledOnce();
	});

	it("原实例在扫描中退出时不会对复用后的 PID 发送信号", async () => {
		const h = harness();
		h.handle.isAlive.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
		const [result] = await killProcesses([target], h.deps);
		expect(h.verify).toHaveBeenCalledOnce();
		expect(result.outcome).toBe("terminated");
		expect(h.handle.send).not.toHaveBeenCalled();
	});

	it("Windows 直接使用同一进程句柄强制终止", async () => {
		const h = harness("win32");
		const [result] = await killProcesses([target], h.deps);
		expect(result.outcome).toBe("killed");
		expect(h.events).toEqual(["open", "verify", "force"]);
	});

	it("macOS、无端点和受保护 PID 不打开句柄", async () => {
		const mac = harness("darwin");
		expect((await killProcesses([target], mac.deps))[0].outcome).toBe("failed");
		const linux = harness();
		const reports = await killProcesses(
			[
				{ ...target, pid: process.pid },
				{ ...target, pid: 1 },
				{ ...target, listeners: [] },
			],
			linux.deps
		);
		expect(reports.every(report => report.outcome === "failed")).toBe(true);
		expect(mac.open).not.toHaveBeenCalled();
		expect(linux.open).not.toHaveBeenCalled();
	});

	it("句柄不可用时失败, 目标确认消失时视为结束", async () => {
		const h = harness();
		h.deps.open = vi
			.fn()
			.mockRejectedValueOnce(new Error("native helper unavailable"))
			.mockResolvedValueOnce(null);
		const reports = await killProcesses([target, target], h.deps);
		expect(reports.map(report => report.outcome)).toEqual(["failed", "terminated"]);
		expect(h.verify).not.toHaveBeenCalled();
	});

	it("发信号失败仍会释放句柄并报告失败", async () => {
		const h = harness();
		h.handle.send.mockRejectedValueOnce(new Error("access denied"));
		const [report] = await killProcesses([target], h.deps);
		expect(report).toMatchObject({ outcome: "failed", detail: "access denied" });
		expect(h.handle.close).toHaveBeenCalledOnce();
	});

	it("强制终止后仍存活时报告失败", async () => {
		const h = harness("linux", Infinity);
		const [report] = await killProcesses([target], h.deps);
		expect(report.outcome).toBe("failed");
		expect(h.handle.close).toHaveBeenCalledOnce();
	});
});

describe("summarizeOutcomes", () => {
	it("统计终止、强制终止、跳过和失败", () => {
		const report = (outcome: KillReport["outcome"]): KillReport => ({ outcome, target });
		const reports = [
			report("terminated"),
			report("killed"),
			report("skipped-changed"),
			report("failed"),
		];
		expect(summarizeOutcomes(reports)).toEqual({
			terminated: 1,
			killed: 1,
			skipped: 1,
			failed: 1,
			problems: reports.slice(2),
		});
	});
});
