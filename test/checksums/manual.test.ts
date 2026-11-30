import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { LOCK_NAME, manualCommand } from "../../src/checksums/manual";

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

describe("管理员校验和命令", () => {
	it("PowerShell 的参数包按字面值往返", () => {
		const plan = {
			root: "C:\\Editor [QA] ’ $ 目录",
			backupName: "backup",
			staged: "C:\\Users\\O'Brien\\stage",
			stageOwnerSid: "S-1-5-21-1-2-3-1001",
			operation: "apply" as const,
			productDigest: digest("old"),
			packageDigest: digest("version"),
			stagedDigest: digest("new"),
		};
		const command = manualCommand("win32", plan);
		const encoded = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(command)?.[1];
		expect(encoded).toBeDefined();
		expect(JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"))).toEqual(plan);
		expect(command).not.toMatch(/\bGet-FileHash\b/i);
		expect(command).toContain("[Security.Cryptography.SHA256]::Create()");
		expect(command).toContain("[IO.File]::OpenRead($path)");
		expect(command).toContain(
			"[BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '')"
		);
		expect(command).toContain("finally { $stream.Dispose() } } finally { $sha256.Dispose() }");
		expect(command).toContain("[IO.File]::Replace");
		expect(command).toContain("Assert-StageAcl $p.staged $p.stageOwnerSid $false");
		expect(command.indexOf("Assert-StageAcl $p.staged")).toBeLessThan(
			command.indexOf("$source.CopyTo")
		);
		expect(() => manualCommand("win32", { ...plan, stageOwnerSid: undefined })).toThrow(
			"owner"
		);
	});

	it.skipIf(process.platform === "win32")(
		"POSIX 保留字面路径, 拒绝旧命令、变更的暂存文件和已被占用的锁",
		() => {
			const cache = join(process.cwd(), ".ai-ctx", "cache", "checksum-command-tests");
			mkdirSync(cache, { recursive: true });
			const work = mkdtempSync(join(realpathSync(cache), "case-"));
			try {
				const root = join(work, "Editor's $ build");
				mkdirSync(root);
				const staged = join(work, "staged file's $");
				const product = join(root, "product.json");
				const manifest = join(root, "package.json");
				const lock = join(root, LOCK_NAME);
				const backupName = "product.json.ect-orig.1.0";
				const backup = join(root, backupName);
				const originalText = '{"release":"before"}';
				const patchedText = '{"release":"after"}';
				writeFileSync(manifest, '{"version":"1.0"}');
				writeFileSync(product, originalText);
				writeFileSync(staged, patchedText);

				const plan = {
					root,
					backupName,
					staged,
					operation: "apply" as const,
					productDigest: digest(originalText),
					packageDigest: digest('{"version":"1.0"}'),
					stagedDigest: digest(patchedText),
				};
				const run = (command: string) =>
					spawnSync("/bin/sh", ["-c", 'sudo() { "$@"; }; ' + command], {
						timeout: 3000,
						encoding: "utf8",
					});
				const apply = manualCommand("darwin", plan);
				writeFileSync(lock, "another operation");
				expect(run(apply).status).toBe(1);
				expect(readFileSync(lock, "utf8")).toBe("another operation");
				rmSync(lock);
				writeFileSync(staged, "different");
				expect(run(apply).status).toBe(1);
				expect(existsSync(backup)).toBe(false);
				writeFileSync(staged, patchedText);
				writeFileSync(manifest, '{"version":"1.1"}');
				expect(run(apply).status).toBe(1);
				expect(readFileSync(product, "utf8")).toBe(originalText);
				writeFileSync(manifest, '{"version":"1.0"}');
				const applied = run(apply);
				expect(applied.stderr).toBe("");
				expect(applied.status).toBe(0);
				expect(readFileSync(backup, "utf8")).toBe(originalText);
				expect(readFileSync(product, "utf8")).toBe(patchedText);
				expect(run(apply).status).toBe(1);

				writeFileSync(staged, originalText);
				const restore = manualCommand("darwin", {
					...plan,
					operation: "restore",
					productDigest: digest(patchedText),
					stagedDigest: digest(originalText),
				});
				expect(run(restore).status).toBe(0);
				expect(readFileSync(product, "utf8")).toBe(originalText);
				expect(existsSync(backup)).toBe(false);
				expect(existsSync(lock)).toBe(false);
			} finally {
				rmSync(work, { recursive: true, force: true });
			}
		}
	);
});
