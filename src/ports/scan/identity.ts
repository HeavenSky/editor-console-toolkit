import { readFile } from "node:fs/promises";

export function parseLinuxStart(stat: string): string | null {
	const endOfName = stat.lastIndexOf(") ");
	if (endOfName < 0) return null;
	// 进程名可包含空格和右括号. 括号后的首项是字段 3, starttime 是字段 22。
	const field = stat
		.slice(endOfName + 2)
		.trim()
		.split(/\s+/)[19];
	return field && /^\d+$/.test(field) ? field : null;
}

export async function readLinuxStart(pid: number): Promise<string | null> {
	try {
		return parseLinuxStart(await readFile(`/proc/${pid}/stat`, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

const PS_IDENTITY = /^\s*(\w{3}\s+\w{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4})\s+(\S.*)$/;

export function parsePsIdentity(row: string): { created: string; command: string } | null {
	const match = PS_IDENTITY.exec(row.trim());
	return match ? { created: match[1], command: match[2] } : null;
}
