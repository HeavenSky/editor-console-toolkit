import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProcessEntry, ScanResult } from "../../src/ports/types";

const fake = vi.hoisted(() => {
	const callbacks: {
		visibility?: (event: { visible: boolean }) => void;
		checkbox?: (event: { items: unknown[] }) => void;
		config?: (event: { affectsConfiguration: (key: string) => boolean }) => void;
	} = {};
	const tree = {
		visible: false,
		onDidChangeVisibility: vi.fn(callback => {
			callbacks.visibility = callback;
		}),
		onDidChangeCheckboxState: vi.fn(callback => {
			callbacks.checkbox = callback;
		}),
		dispose: vi.fn(),
	};
	return {
		callbacks,
		tree,
		env: { uiKind: 1, remoteName: undefined as string | undefined },
		config: { includeUdp: false, workspaceValue: undefined as boolean | undefined },
		scan: vi.fn(),
		nativeAvailable: vi.fn(),
		protect: vi.fn(),
		createTreeView: vi.fn(() => tree),
		registerCommand: vi.fn((_name: string, _command: () => unknown) => ({ dispose: vi.fn() })),
		executeCommand: vi.fn(),
		update: vi.fn(),
	};
});

vi.mock("vscode", () => ({
	env: fake.env,
	UIKind: { Desktop: 1 },
	EventEmitter: class {
		fire() {}
		dispose() {}
	},
	TreeItem: class {},
	TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
	TreeItemCheckboxState: { Unchecked: 0, Checked: 1 },
	MarkdownString: class {
		appendMarkdown() {}
	},
	ThemeColor: class {},
	ThemeIcon: class {},
	l10n: { t: (message: string) => message },
	window: { createTreeView: fake.createTreeView },
	commands: { registerCommand: fake.registerCommand, executeCommand: fake.executeCommand },
	workspace: {
		getConfiguration: () => ({
			get: (key: string, fallback: unknown) =>
				key === "includeUdp"
					? fake.config.includeUdp
					: key === "refreshInterval"
						? 0
						: fallback,
			inspect: () => ({ workspaceValue: fake.config.workspaceValue }),
			update: fake.update,
		}),
		onDidChangeConfiguration: (callback: typeof fake.callbacks.config) => {
			fake.callbacks.config = callback;
		},
	},
	ConfigurationTarget: { Global: 1, Workspace: 2 },
}));
vi.mock("../../src/ports/protect", () => ({ collectAncestors: fake.protect }));
vi.mock("../../src/ports/nativeHandle", () => ({
	nativeTerminationAvailable: fake.nativeAvailable,
	openNativeProcess: vi.fn(),
}));
vi.mock("../../src/ports/scan/index", () => ({ scanPorts: fake.scan }));

import { registerPortCommands } from "../../src/ports/commands";
import { createPortsView } from "../../src/ports/view/provider";

const context = () => ({ subscriptions: [] }) as unknown as Parameters<typeof createPortsView>[0];
const entry: ProcessEntry = {
	pid: 41599,
	ppid: null,
	user: "",
	command: "test-node",
	name: "test-node",
	created: "start-1",
	cwd: null,
	etime: "01:00",
	origin: "other",
	listeners: [{ protocol: "TCP", address: "127.0.0.1", port: 5173 }],
	killable: true,
};
const good = { entries: [entry] };

function openView() {
	fake.tree.visible = true;
	fake.callbacks.visibility?.({ visible: true });
}

function checkEntry() {
	fake.callbacks.checkbox?.({ items: [[{ entry }, 1]] });
}

beforeEach(() => {
	vi.clearAllMocks();
	fake.tree.visible = false;
	fake.env.remoteName = undefined;
	fake.config.includeUdp = false;
	fake.config.workspaceValue = undefined;
	fake.nativeAvailable.mockReset().mockResolvedValue(true);
	fake.scan.mockReset().mockResolvedValue(good);
	fake.protect.mockReset().mockResolvedValue({ complete: true, pids: new Set([process.pid]) });
});

describe("端口视图入口", () => {
	it("原生句柄不可用的环境仍采集端口并隐藏终止操作", async () => {
		fake.nativeAvailable.mockResolvedValue(false);
		const view = createPortsView(context());
		try {
			openView();
			await vi.waitFor(() => expect(fake.scan).toHaveBeenCalledOnce());
			expect(view.supportsTermination()).toBe(false);
			expect(view.canTerminate()).toBe(false);
			expect(fake.executeCommand).not.toHaveBeenCalledWith(
				"setContext",
				"editorConsoleToolkit.ports.canTerminate",
				true
			);
		} finally {
			view.dispose();
		}
	});

	it("只在本机桌面视图可见时开始自动采集", async () => {
		const view = createPortsView(context());
		try {
			expect(fake.scan).not.toHaveBeenCalled();
			fake.env.remoteName = "ssh-remote";
			openView();
			view.refresh();
			expect(fake.scan).not.toHaveBeenCalled();
			expect(view.canTerminate()).toBe(false);
			fake.env.remoteName = undefined;
			openView();
			await vi.waitFor(() => expect(view.canTerminate()).toBe(true));
			expect(fake.scan).toHaveBeenCalledWith({ includeUdp: false });
		} finally {
			view.dispose();
		}
	});

	it("合并进行中收到的手动刷新并在采集配置改变后重新扫描", async () => {
		let complete: (result: ScanResult) => void = () => {};
		fake.scan.mockImplementationOnce(
			() =>
				new Promise<ScanResult>(resolve => {
					complete = resolve;
				})
		);
		const view = createPortsView(context());
		try {
			openView();
			view.refresh();
			view.refresh();
			fake.config.includeUdp = true;
			fake.callbacks.config?.({
				affectsConfiguration: key => key.startsWith("editorConsoleToolkit.ports"),
			});
			expect(fake.scan).toHaveBeenCalledTimes(1);
			complete(good);
			await vi.waitFor(() => expect(view.canTerminate()).toBe(true));
			expect(fake.scan.mock.calls).toEqual([[{ includeUdp: false }], [{ includeUdp: true }]]);
		} finally {
			view.dispose();
		}
	});

	it("扫描失败保留勾选并暂停终止, 恢复后按创建标识对账", async () => {
		const view = createPortsView(context());
		try {
			openView();
			await vi.waitFor(() => expect(view.canTerminate()).toBe(true));
			checkEntry();
			expect(view.getCheckedTargets()).toHaveLength(1);
			fake.scan.mockResolvedValueOnce({ entries: [], error: "unavailable" });
			view.refresh();
			await vi.waitFor(() => expect(view.canTerminate()).toBe(false));
			expect(view.getCheckedTargets()).toEqual([]);
			view.refresh();
			await vi.waitFor(() => expect(view.getCheckedTargets()).toHaveLength(1));

			fake.scan.mockResolvedValueOnce({ entries: [{ ...entry, created: "start-2" }] });
			view.refresh();
			await vi.waitFor(() => expect(view.getCheckedTargets()).toEqual([]));
			checkEntry();
			expect(view.getCheckedTargets()).toEqual([]);
		} finally {
			view.dispose();
		}
	});

	it("用覆盖当前值的工作区配置层切换系统进程", async () => {
		const view = createPortsView(context());
		try {
			registerPortCommands(context(), view);
			const show = fake.registerCommand.mock.calls.find(
				([name]) => name === "editorConsoleToolkit.ports.showSystemProcesses"
			)?.[1];
			expect(show).toBeTypeOf("function");
			fake.config.workspaceValue = true;
			await show!();
			expect(fake.update).toHaveBeenLastCalledWith("hideSystemProcesses", false, 2);
			fake.config.workspaceValue = undefined;
			await show!();
			expect(fake.update).toHaveBeenLastCalledWith("hideSystemProcesses", false, 1);
		} finally {
			view.dispose();
		}
	});
});
