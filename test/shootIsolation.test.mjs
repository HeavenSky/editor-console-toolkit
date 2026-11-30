import { createServer } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import { debugWebSocket, launch, ownsDebugPort } from "../scripts/lib/shoot-ext.mjs";

afterEach(() => vi.unstubAllEnvs());

describe("截图实例隔离", () => {
	it("只接受期望 PID 持有的端口和本轮 profile 声明的地址", () => {
		const pathname = "/devtools/browser/25053fb6-5544-11ef-b864-0242ac120002";
		const address = "ws://127.0.0.1:9334" + pathname;
		expect(debugWebSocket(9334, address, pathname)).toBe(address);
		expect(debugWebSocket(9334, address, "/devtools/browser/0000")).toBeUndefined();
		expect(
			debugWebSocket(9334, address.replace("127.0.0.1", "example.invalid"), pathname)
		).toBeUndefined();
		expect(ownsDebugPort([15], 15)).toBe(true);
		expect(ownsDebugPort([15, 16], 15)).toBe(false);
		expect(ownsDebugPort([16], 15)).toBe(false);
	});

	it.runIf(process.platform === "darwin")("显式端口已被占用时, 在准备工作区前停止", async () => {
		const server = createServer();
		await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
		try {
			vi.stubEnv("SHOOT_PORT", String(server.address().port));
			const setup = vi.fn();
			await expect(launch({ repo: process.cwd(), id: "test", setup })).rejects.toThrow(
				"已被占用"
			);
			expect(setup).not.toHaveBeenCalled();
		} finally {
			await new Promise(resolve => server.close(resolve));
		}
	});
});
