import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { windowsPowerShell } from "../windowsPowerShell";

const REPLY_TIMEOUT_MS = 15_000;
const SESSION_TIMEOUT_MS = 240_000;

export interface ProcessHandle {
	isAlive(): Promise<boolean>;
	send(force: boolean): Promise<boolean>;
	close(): void;
}

const LINUX_HELPER = String.raw`
import os
import select
import signal
import sys

def reply(value):
    print(value, flush=True)

try:
    request = input()
    probe_only = request == "probe"
    pid = os.getpid() if probe_only else int(request)
    if pid <= 1:
        raise ValueError("invalid PID")
    fd = os.pidfd_open(pid)
except ProcessLookupError:
    reply("absent")
    sys.exit(0)
except (AttributeError, OSError, ValueError):
    reply("error")
    sys.exit(1)

try:
    poller = select.poll()
    poller.register(fd, select.POLLIN)
    signal.pidfd_send_signal(fd, 0)
    reply("ready")
    if not probe_only:
        for raw in sys.stdin:
            action = raw.rstrip("\n")
            if poller.poll(0):
                reply("dead")
            elif action == "status":
                reply("alive")
            elif action == "term" or action == "force":
                try:
                    signal.pidfd_send_signal(fd, signal.SIGKILL if action == "force" else signal.SIGTERM)
                    reply("sent")
                except ProcessLookupError:
                    reply("dead")
            else:
                break
except ProcessLookupError:
    reply("absent")
except OSError:
    reply("error")
finally:
    os.close(fd)
`;

const WINDOWS_HELPER = String.raw`
$ErrorActionPreference = 'Stop'
function Reply($response) { [Console]::WriteLine($response); [Console]::Out.Flush() }
$handle = $null
try {
    $request = [Console]::ReadLine()
    $probeOnly = $request -ceq 'probe'
    $targetId = if ($probeOnly) { $PID } else { [int]$request }
    if ($targetId -le 1) { throw 'invalid PID' }
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class EctProcess {
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeProcessHandle handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateProcess(SafeProcessHandle handle, uint exitCode);

    public static SafeProcessHandle Open(int pid) {
        // SYNCHRONIZE | PROCESS_TERMINATE
        SafeProcessHandle handle = OpenProcess(0x00100001, false, pid);
        if (!handle.IsInvalid) return handle;
        int error = Marshal.GetLastWin32Error();
        handle.Dispose();
        if (error == 87) return null;
        throw new Win32Exception(error);
    }

    public static bool IsAlive(SafeProcessHandle handle) {
        uint result = WaitForSingleObject(handle, 0);
        if (result == 0) return false;
        if (result == 258) return true;
        throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    public static bool Stop(SafeProcessHandle handle) {
        if (!IsAlive(handle)) return false;
        if (TerminateProcess(handle, 1)) return true;
        int error = Marshal.GetLastWin32Error();
        if (!IsAlive(handle)) return false;
        throw new Win32Exception(error);
    }
}
'@
    $handle = [EctProcess]::Open($targetId)
    if ($null -eq $handle) { Reply 'absent'; return }
    if (![EctProcess]::IsAlive($handle)) { Reply 'absent'; return }
    Reply 'ready'
    if ($probeOnly) { return }
    while ($null -ne ($action = [Console]::ReadLine())) {
        if ($action -ceq 'status') {
            if ([EctProcess]::IsAlive($handle)) { Reply 'alive' } else { Reply 'dead' }
        } elseif ($action -ceq 'force') {
            if ([EctProcess]::Stop($handle)) { Reply 'sent' } else { Reply 'dead' }
        } else { break }
    }
} catch {
    Reply 'error'
} finally {
    if ($null -ne $handle) { $handle.Dispose() }
}
`;

function launchSpec(platform: NodeJS.Platform): [string, string[]] | undefined {
	if (platform === "linux") return ["/usr/bin/python3", ["-I", "-S", "-u", "-c", LINUX_HELPER]];
	if (platform === "win32") return windowsPowerShell(WINDOWS_HELPER);
	return undefined;
}

async function acquire(spec: [string, string[]], target: string): Promise<ProcessHandle | null> {
	const [file, args] = spec;
	const child = spawn(file, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
	const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
	const lines = reader[Symbol.asyncIterator]();
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		clearTimeout(lifetime);
		reader.close();
		child.stdin.end();
		// 这里只回收扩展新启动的辅助进程, 原生句柄由操作系统关闭。
		if (child.exitCode === null && child.signalCode === null) child.kill();
	};
	const lifetime = setTimeout(close, SESSION_TIMEOUT_MS);
	child.on("error", close);
	child.stdin.on("error", close);
	child.once("exit", () => clearTimeout(lifetime));

	const request = async (value: string): Promise<string> => {
		if (closed) throw new Error("Native process handle is closed.");
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			const reply = lines.next();
			child.stdin.write(value + "\n");
			const result = await Promise.race([
				reply,
				new Promise<never>((_, reject) => {
					timeout = setTimeout(
						() => reject(new Error("Native process handle timed out.")),
						REPLY_TIMEOUT_MS
					);
				}),
			]);
			if (result.done || result.value === "error")
				throw new Error("Native process handle is unavailable.");
			return result.value;
		} catch (error) {
			close();
			throw error;
		} finally {
			clearTimeout(timeout);
		}
	};

	const expectReply = async (action: string, expected: string): Promise<boolean> => {
		const reply = await request(action);
		if (reply === "dead") return false;
		if (reply === expected) return true;
		close();
		throw new Error("Unexpected response from native process handle.");
	};

	const ready = await request(target);
	if (ready !== "ready") {
		close();
		if (ready === "absent") return null;
		throw new Error("Native process handle is unavailable.");
	}
	return {
		isAlive: () => expectReply("status", "alive"),
		send: force => expectReply(force ? "force" : "term", "sent"),
		close,
	};
}

export async function openNativeProcess(
	pid: number,
	platform = process.platform
): Promise<ProcessHandle | null> {
	const spec = launchSpec(platform);
	if (!spec || !Number.isInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === process.pid) {
		throw new Error("Native process termination is unavailable.");
	}
	return acquire(spec, String(pid));
}

let availability: Promise<boolean> | undefined;
export function nativeTerminationAvailable(): Promise<boolean> {
	return (availability ??= (async () => {
		try {
			const spec = launchSpec(process.platform);
			if (!spec) return false;
			const helper = await acquire(spec, "probe");
			helper?.close();
			return helper !== null;
		} catch {
			return false;
		}
	})());
}
