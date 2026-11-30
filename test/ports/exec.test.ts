import { describe, expect, it, vi } from "vitest";

type Failure = Error & { code?: number | string; killed?: boolean; signal?: string };
type Callback = (error: Failure | null, stdout: string, stderr: string) => void;
const child = vi.hoisted(() =>
	vi.fn<(file: string, args: string[], options: object, callback: Callback) => void>()
);
vi.mock("node:child_process", () => ({ execFile: child }));

import { runChecked, runCommand } from "../../src/ports/scan/exec";

describe("子进程结果契约", () => {
	it.each([
		[{ killed: true, signal: "SIGTERM" }, "timed out"],
		[{ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }, "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"],
		[{ signal: "SIGTERM" }, "SIGTERM"],
	] as const)("超时、缓冲区溢出或信号停止时丢弃部分输出", async (failure, reason) => {
		child.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(Object.assign(new Error("execution failed"), failure), "partial", "");
		});
		await expect(runCommand("fixture-tool", [])).rejects.toThrow(reason);
	});

	it("只在允许的命令明确无匹配且无输出时接受退出码 1", async () => {
		const run = vi.fn().mockResolvedValue({ stdout: "", stderr: "", code: 1 });
		await expect(runChecked(run, "lsof", [], true)).resolves.toMatchObject({ stdout: "" });
		await expect(runChecked(run, "lsof", [])).rejects.toThrow("exit 1");
		run.mockResolvedValueOnce({ stdout: "partial", stderr: "", code: 1 });
		await expect(runChecked(run, "lsof", [], true)).rejects.toThrow("exit 1");
	});
});
