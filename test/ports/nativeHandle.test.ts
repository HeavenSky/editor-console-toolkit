import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: fake.spawn }));

import { openNativeProcess } from "../../src/ports/nativeHandle";

function helper(replies: string[]) {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		exitCode: null,
		signalCode: null,
		kill: vi.fn(),
	});
	const requests: string[] = [];
	child.stdin.setEncoding("utf8");
	child.stdin.on("data", (data: string) => {
		requests.push(data.trim());
		child.stdout.write(replies.shift() + "\n");
	});
	fake.spawn.mockReturnValueOnce(child);
	return { child, requests };
}

describe("原生句柄辅助进程", () => {
	it("Linux 使用同一个 pidfd 处理状态和信号请求", async () => {
		const h = helper(["ready", "alive", "sent", "dead"]);
		const safePid = 42426;
		const handle = await openNativeProcess(safePid, "linux");
		expect(await handle?.isAlive()).toBe(true);
		expect(await handle?.send(false)).toBe(true);
		expect(await handle?.isAlive()).toBe(false);
		handle?.close();
		handle?.close();
		expect(h.requests).toEqual([String(safePid), "status", "term", "status"]);
		expect(h.child.kill).toHaveBeenCalledOnce();
		const [file, args, options] = fake.spawn.mock.lastCall!;
		expect(file).toBe("/usr/bin/python3");
		expect(args.slice(0, 4)).toEqual(["-I", "-S", "-u", "-c"]);
		expect(args[4]).toContain("signal.pidfd_send_signal(fd");
		expect(options.stdio).toEqual(["pipe", "pipe", "ignore"]);
	});

	it("Windows 使用进程句柄查询和终止, PID 只通过 stdin 传递", async () => {
		const h = helper(["ready", "sent"]);
		const handle = await openNativeProcess(42426, "win32");
		expect(await handle?.send(true)).toBe(true);
		handle?.close();
		expect(h.requests).toEqual(["42426", "force"]);
		const [file, args] = fake.spawn.mock.lastCall!;
		const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
		expect(file).toMatch(/System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
		expect(script).toContain("SafeProcessHandle OpenProcess");
		expect(script).toContain("TerminateProcess(handle");
		expect(script).toContain("WaitForSingleObject(handle");
		expect(script).not.toContain("42426");
	});

	it("明确区分实例已退出与辅助进程故障", async () => {
		const absent = helper(["absent"]);
		expect(await openNativeProcess(42426, "linux")).toBeNull();
		expect(absent.child.kill).toHaveBeenCalledOnce();
		const broken = helper(["ready", "unexpected"]);
		const handle = await openNativeProcess(42426, "linux");
		await expect(handle?.send(true)).rejects.toThrow("Unexpected response");
		expect(broken.child.kill).toHaveBeenCalledOnce();
	});
});
