import type { Listener, ProcessEntry, RunCommand, ScanOptions } from "../types";
import { runChecked } from "./exec";
import { mergeListeners, parseEndpoint } from "./address";
import { parsePsIdentity } from "./identity";

/**
 * macOS 采集。取得候选 PID 后, 用两次身份采样确认第二次端点扫描时仍是同一进程。
 */
const PID_CHUNK = 256;

interface LsofProcess {
	pid: number;
	ppid: number | null;
	user: string;
	name: string;
	listeners: Listener[];
}

/**
 * 解析 `lsof -F` 的机器可读输出。
 *
 * 每行是"单字符字段名 + 值"。`p` 开一个进程段, `f` 开一个文件段, 进程级字段 (`R`/`c`/`L`)
 * 出现在 `p` 之后, 文件级字段 (`P`/`n`) 出现在 `f` 之后。
 */
export function parseLsofListeners(stdout: string): LsofProcess[] {
	const processes: LsofProcess[] = [];
	let current: LsofProcess | null = null;
	let protocol: "TCP" | "UDP" | null = null;
	let ipv6 = false;

	for (const line of stdout.split("\n")) {
		if (line === "") continue;
		const field = line[0];
		const value = line.slice(1);

		switch (field) {
			case "p": {
				const pid = Number(value);
				current = Number.isInteger(pid)
					? { pid, ppid: null, user: "", name: "", listeners: [] }
					: null;
				if (current) processes.push(current);
				protocol = null;
				ipv6 = false;
				break;
			}
			case "R":
				if (current) current.ppid = Number.isInteger(Number(value)) ? Number(value) : null;
				break;
			case "c":
				if (current) current.name = value;
				break;
			case "L":
				if (current) current.user = value;
				break;
			case "f":
				protocol = null;
				ipv6 = false;
				break;
			case "t":
				ipv6 = value === "IPv6";
				break;
			case "P":
				protocol = value === "UDP" ? "UDP" : "TCP";
				break;
			case "n": {
				if (!current || !protocol) break;
				const endpoint = parseEndpoint(value);
				if (endpoint) {
					const address = ipv6 && value.startsWith("*:") ? "::" : endpoint.address;
					current.listeners.push({ protocol, port: endpoint.port, address });
				}
				break;
			}
			default:
				break;
		}
	}

	return processes.filter(process => process.listeners.length > 0);
}

/** 同一条 ps 记录同时提供创建时间和命令行。 */
export function parsePsDetails(
	stdout: string
): Map<number, { etime: string; command: string; created: string }> {
	const details = new Map<number, { etime: string; command: string; created: string }>();

	for (const line of stdout.split("\n")) {
		const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
		if (!match) continue;
		const identity = parsePsIdentity(match[3]);
		if (identity) details.set(Number(match[1]), { etime: match[2], ...identity });
	}

	return details;
}

/** 解析 `lsof -d cwd -Fpn`; `n` 紧跟在 `fcwd` 之后。 */
export function parseLsofCwd(stdout: string): Map<number, string> {
	const cwds = new Map<number, string>();
	let pid: number | null = null;

	for (const line of stdout.split("\n")) {
		if (line === "") continue;
		if (line[0] === "p") {
			const parsed = Number(line.slice(1));
			pid = Number.isInteger(parsed) ? parsed : null;
		} else if (line[0] === "n" && pid !== null) {
			cwds.set(pid, line.slice(1));
		}
	}

	return cwds;
}

function chunk<T>(items: T[], size: number): T[][] {
	const chunks: T[][] = [];
	for (let index = 0; index < items.length; index += size) {
		chunks.push(items.slice(index, index + size));
	}
	return chunks;
}

export async function scanDarwin(run: RunCommand, options: ScanOptions): Promise<ProcessEntry[]> {
	const args = ["-nP", "-iTCP", "-sTCP:LISTEN"];
	if (options.includeUdp) args.push("-iUDP");
	args.push("-FpcnLRPt");

	const { stdout } = await runChecked(run, "lsof", args, true);
	let processes = parseLsofListeners(stdout);
	if (processes.length === 0) return [];

	const pids = processes.map(process => process.pid);
	const groups = chunk(pids, PID_CHUNK).map(group => group.join(","));
	const details: ReturnType<typeof parsePsDetails> = new Map();
	const cwds = new Map<number, string>();
	const readDetails = async (list: string) =>
		parsePsDetails(
			(
				await runChecked(
					run,
					"ps",
					["-ww", "-o", "pid=,etime=,lstart=,args=", "-p", list],
					true
				)
			).stdout
		);
	for (const list of groups) {
		for (const [pid, detail] of await readDetails(list)) details.set(pid, detail);

		const cwd = await runChecked(run, "lsof", ["-a", "-p", list, "-d", "cwd", "-Fpn"], true);
		for (const [pid, path] of parseLsofCwd(cwd.stdout)) cwds.set(pid, path);
	}
	if (details.size) {
		processes = parseLsofListeners((await runChecked(run, "lsof", args, true)).stdout);
		for (const list of groups) {
			const current = await readDetails(list);
			for (const pid of list.split(",").map(Number)) {
				const first = details.get(pid);
				const second = current.get(pid);
				if (first?.created !== second?.created || first?.command !== second?.command) {
					details.delete(pid);
					cwds.delete(pid);
				}
			}
		}
	}

	return processes.map(process => {
		const detail = details.get(process.pid);
		return {
			pid: process.pid,
			ppid: process.ppid,
			user: process.user,
			name: process.name,
			command: detail?.command ?? process.name,
			created: detail?.created ?? null,
			cwd: cwds.get(process.pid) ?? null,
			etime: detail?.etime ?? "",
			listeners: mergeListeners(process.listeners),
			origin: "other",
			killable: true,
		};
	});
}
