import { homedir, userInfo } from "node:os";

import * as vscode from "vscode";

import { CONFIG_DEFAULTS } from "../../config-defaults.generated";
import { annotateKillability, summarizeFilter } from "../filter";
import { matchesListeners, matchesTarget, type KillTarget } from "../kill";
import { nativeTerminationAvailable } from "../nativeHandle";
import { collectAncestors } from "../protect";
import { runCommand } from "../scan/exec";
import { scanPorts } from "../scan/index";
import type { ProcessEntry } from "../types";
import {
	CONTEXT_DETAIL,
	createDetailItems,
	createErrorItem,
	createProcessItem,
	createSearchItem,
	type PortItem,
} from "./item";

export interface PortsView extends vscode.Disposable {
	refresh(): void;
	setSearch(search: string): void;
	getSearch(): string;
	getCheckedTargets(): KillTarget[];
	supportsTermination(): boolean;
	canTerminate(): boolean;
	isCurrentTarget(target: KillTarget): boolean;
	clearChecked(): void;
	expandAll(): void;
	collapseAll(): void;
}

export const CONFIG_SECTION = "editorConsoleToolkit.ports";
const TERMINATION_CONTEXT = "editorConsoleToolkit.ports.canTerminate";

export function portsAvailable(): boolean {
	return vscode.env.uiKind === vscode.UIKind.Desktop && vscode.env.remoteName === undefined;
}

export function targetFor(entry: ProcessEntry | undefined): KillTarget | undefined {
	if (!entry?.killable || entry.pid === null || !entry.created) return undefined;
	return {
		pid: entry.pid,
		expectedCommand: entry.command,
		expectedCreated: entry.created,
		name: entry.name,
		listeners: entry.listeners,
	};
}

function readConfig() {
	const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
	return {
		refreshInterval: config.get<number>(
			"refreshInterval",
			CONFIG_DEFAULTS["ports.refreshInterval"]
		),
		hideSystemProcesses: config.get<boolean>(
			"hideSystemProcesses",
			CONFIG_DEFAULTS["ports.hideSystemProcesses"]
		),
		systemPortMax: config.get<number>("systemPortMax", CONFIG_DEFAULTS["ports.systemPortMax"]),
		includeUdp: config.get<boolean>("includeUdp", CONFIG_DEFAULTS["ports.includeUdp"]),
	};
}

/**
 * 监听进程视图。
 *
 * 三件需要小心的事:
 * - **勾选态必须自己存**。`checkboxState` 是 `TreeItem` 上的属性, 而每次刷新都会重建全部
 *   TreeItem; 不自己存一份并回填, 用户勾到一半就会被下一轮刷新清空。
 * - **计时器只在视图可见时跑**。这样侧边栏没打开时是真正的零开销, 尽可能保住插件原本
 *   "无后台负担"的承诺。
 * - **扫描失败渲染成列表里的一行**, 不弹通知; 轮询下每轮弹一次会把编辑器淹掉。
 */
export function createPortsView(context: vscode.ExtensionContext): PortsView {
	const changeEmitter = new vscode.EventEmitter<void>();

	let entries: ProcessEntry[] = [];
	let scanError: string | undefined;
	let search = "";
	/** pid → 勾选那一刻的命令行与创建标识。 */
	const checked = new Map<number, KillTarget>();
	let protection = { pids: new Set([process.pid]) as ReadonlySet<number>, complete: false };
	let timer: ReturnType<typeof setInterval> | undefined;
	let scanning = false;
	let queued = false;
	let disposed = false;
	let ready = false;
	let supportsTermination = false;
	let publishedTermination = false;
	/**
	 * 全部展开/收起没有现成 API: 编辑器按节点 id 记住展开态, 所以换一代 id 让它丢掉旧状态,
	 * 改用这里给的初始折叠态。同一代内 id 按 PID 保持稳定, 轮询刷新不会打乱用户手动展开的行。
	 */
	let expandGeneration = 0;
	let expandAllRows = false;

	const home = homedir();
	const currentUser = (() => {
		try {
			return userInfo().username;
		} catch {
			return "";
		}
	})();

	const workspaceFolders = () =>
		(vscode.workspace.workspaceFolders ?? []).map(folder => folder.uri.fsPath);

	const provider: vscode.TreeDataProvider<PortItem> = {
		onDidChangeTreeData: changeEmitter.event,

		getTreeItem: element => element,

		getChildren: element => {
			if (element) {
				if (!element.entry || element.contextValue === CONTEXT_DETAIL) return [];
				return createDetailItems(element.entry, home);
			}

			if (!portsAvailable()) {
				return [
					createErrorItem(vscode.l10n.t("Port tools require a local desktop window.")),
				];
			}
			// 搜索行在扫描失败态也保留: 否则过滤态既看不见, 也没法就地清除。
			if (scanError) {
				return [
					createSearchItem({ search, shown: 0, total: 0 }),
					createErrorItem(scanError),
				];
			}

			const config = readConfig();
			const { visible, total } = summarizeFilter(entries, {
				workspaceFolders: workspaceFolders(),
				hideSystemProcesses: config.hideSystemProcesses,
				systemPortMax: config.systemPortMax,
				search,
				home,
			});

			return [
				createSearchItem({ search, shown: visible.length, total }),
				...visible.map((entry, index) => {
					const candidate = ready
						? entry
						: {
								...entry,
								killable: false,
								blockedReason: "identity-unavailable" as const,
							};
					const item = createProcessItem(candidate, {
						home,
						checked: entry.pid !== null && checked.has(entry.pid),
					});
					item.id = `${expandGeneration}/${entry.pid ?? `?${index}`}`;
					if (expandAllRows)
						item.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
					return item;
				}),
			];
		},
	};

	const view = vscode.window.createTreeView("editorConsoleToolkit.ports.view", {
		treeDataProvider: provider,
		manageCheckboxStateManually: true,
	});

	function canTerminate(): boolean {
		return (
			portsAvailable() &&
			supportsTermination &&
			ready &&
			protection.complete &&
			!scanError &&
			!disposed
		);
	}

	function updateTerminationContext(): void {
		const enabled = canTerminate();
		if (publishedTermination === enabled) return;
		publishedTermination = enabled;
		void vscode.commands.executeCommand("setContext", TERMINATION_CONTEXT, enabled);
	}

	function isCurrentTarget(target: KillTarget): boolean {
		if (!canTerminate()) return false;
		const entry = entries.find(candidate => matchesTarget(candidate, target));
		return !!entry?.killable && matchesListeners(entry, target);
	}

	async function scan(explicit = false): Promise<void> {
		if (disposed || !portsAvailable() || (!explicit && !view.visible)) return;
		if (scanning) {
			queued ||= explicit;
			return;
		}
		scanning = true;
		try {
			do {
				queued = false;
				const includeUdp = readConfig().includeUdp;
				const [result, currentProtection, supported] = await Promise.all([
					scanPorts({ includeUdp }),
					collectAncestors(process.pid, runCommand),
					nativeTerminationAvailable(),
				]);
				if (disposed) return;
				if (includeUdp !== readConfig().includeUdp) continue;
				scanError = result.error;
				ready = scanError === undefined;
				protection = currentProtection;
				supportsTermination = supported;
				updateTerminationContext();
				if (ready) {
					entries = annotateKillability(
						result.entries,
						protection.pids,
						currentUser,
						protection.complete,
						supportsTermination
					);
					const byPid = new Map(entries.map(entry => [entry.pid, entry]));
					for (const [pid, target] of checked) {
						const entry = byPid.get(pid);
						if (
							!entry ||
							!matchesTarget(entry, target) ||
							!matchesListeners(entry, target) ||
							(protection.complete && !entry.killable)
						) {
							checked.delete(pid);
						}
					}
				}
				changeEmitter.fire();
			} while (queued);
		} finally {
			scanning = false;
		}
	}

	function restartTimer(): void {
		if (timer !== undefined) {
			clearInterval(timer);
			timer = undefined;
		}
		const interval = readConfig().refreshInterval;
		if (!portsAvailable() || !view.visible || interval <= 0) return;
		timer = setInterval(() => void scan(), interval);
	}

	view.onDidChangeCheckboxState(({ items }) => {
		for (const [item, state] of items) {
			const entry = item.entry;
			if (!entry || entry.pid === null) continue;
			const target = targetFor(entry);
			if (
				state === vscode.TreeItemCheckboxState.Checked &&
				target &&
				isCurrentTarget(target)
			) {
				checked.set(entry.pid, target);
			} else if (
				target &&
				checked.get(entry.pid)?.expectedCreated === target.expectedCreated
			) {
				checked.delete(entry.pid);
			}
		}
		changeEmitter.fire();
	});

	view.onDidChangeVisibility(({ visible }) => {
		restartTimer();
		if (visible) void scan(true);
	});

	vscode.workspace.onDidChangeConfiguration(
		event => {
			if (!event.affectsConfiguration(CONFIG_SECTION)) return;
			restartTimer();
			if (event.affectsConfiguration(`${CONFIG_SECTION}.includeUdp`)) {
				ready = false;
				updateTerminationContext();
				if (view.visible) void scan(true);
			}
			changeEmitter.fire();
		},
		undefined,
		context.subscriptions
	);

	restartTimer();
	if (view.visible) void scan();

	return {
		refresh: () => void scan(true),
		setSearch: value => {
			search = value;
			changeEmitter.fire();
		},
		getSearch: () => search,
		getCheckedTargets: () => [...checked.values()].filter(isCurrentTarget),
		supportsTermination: () => supportsTermination,
		canTerminate,
		isCurrentTarget,
		clearChecked: () => {
			checked.clear();
			changeEmitter.fire();
		},
		expandAll: () => {
			expandGeneration++;
			expandAllRows = true;
			changeEmitter.fire();
		},
		collapseAll: () => {
			expandGeneration++;
			expandAllRows = false;
			changeEmitter.fire();
		},
		dispose: () => {
			disposed = true;
			updateTerminationContext();
			if (timer !== undefined) clearInterval(timer);
			timer = undefined;
			checked.clear();
			changeEmitter.dispose();
			view.dispose();
		},
	};
}
