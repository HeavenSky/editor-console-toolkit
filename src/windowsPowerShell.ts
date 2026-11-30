import { win32 } from "node:path";

export function windowsPowerShell(script: string): [string, string[]] {
	const root = process.env.SystemRoot || "C:\\Windows";
	if (!/^[A-Za-z]:[\\/]/.test(root)) throw new Error("Windows PowerShell path is unavailable.");
	const executable = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	return [
		executable,
		[
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
			Buffer.from(script, "utf16le").toString("base64"),
		],
	];
}
