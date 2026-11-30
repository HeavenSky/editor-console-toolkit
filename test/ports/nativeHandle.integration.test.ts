import { spawn } from "node:child_process";
import { once } from "node:events";

import { expect, it } from "vitest";

import { nativeTerminationAvailable, openNativeProcess } from "../../src/ports/nativeHandle";

it.runIf(process.platform === "darwin")("macOS 无原生终止入口", async () => {
	expect(await nativeTerminationAvailable()).toBe(false);
	await expect(openNativeProcess(process.pid + 100)).rejects.toThrow("unavailable");
});

it.runIf(process.platform === "linux" || process.platform === "win32")(
	"原生句柄只终止本测试创建的子进程",
	async context => {
		const available = await nativeTerminationAvailable();
		if (process.env.GITHUB_ACTIONS === "true") {
			expect(available, "CI 必须提供可用的原生句柄").toBe(true);
		}
		if (!available) {
			context.skip("当前主机缺少可用的原生句柄");
			return;
		}
		const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 200);"], {
			stdio: "ignore",
			timeout: 20_000,
			windowsHide: true,
		});
		const stopped = once(child, "exit");
		try {
			expect(child.pid).toBeTypeOf("number");
			const handle = await openNativeProcess(child.pid!);
			if (!handle) throw new Error("测试进程提前退出");
			try {
				expect(await handle.isAlive()).toBe(true);
				expect(await handle.send(process.platform === "win32")).toBe(true);
				const [code, signal] = await stopped;
				if (process.platform === "win32") expect(code).toBe(1);
				else expect(signal).toBe("SIGTERM");
				expect(await handle.isAlive()).toBe(false);
			} finally {
				handle.close();
			}
		} finally {
			if (child.exitCode === null && child.signalCode === null) child.kill();
			await stopped;
		}
	},
	45_000
);
