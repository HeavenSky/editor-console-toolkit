import { createHash } from "node:crypto";
import { join } from "node:path";

import { backupName, computeChecksum, planApply, staleBackups } from "./core";
import { LOCK_NAME, manualCommand, PACKAGE_NAME, type ManualWrite } from "./manual";
import type { Outcome, RunContext } from "./types";

const PERMISSION_CODES = new Set(["EACCES", "EPERM", "EROFS"]);

type Operation = ManualWrite["operation"];

interface Installation {
	root: string;
	product: string;
	backup: string;
	lock: string;
	meta: string;
}

const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function isPermissionError(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code === "string" && PERMISSION_CODES.has(code);
}

function result(kind: Outcome["kind"], fields: Partial<Outcome> = {}): Outcome {
	return { kind, changed: 0, missing: 0, cleaned: 0, ...fields };
}

function failure(kind: "read-failed" | "write-failed", error: unknown, missing = 0): Outcome {
	const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0];
	return result(kind, { detail, missing });
}

function cleanup(action: () => void): boolean {
	try {
		action();
		return true;
	} catch {
		return false;
	}
}

function cleanupStaleBackups(ctx: RunContext, root: string): number {
	let cleaned = 0;
	cleanup(() => {
		for (const name of staleBackups(ctx.fs.list(root), ctx.version)) {
			if (cleanup(() => ctx.fs.remove(join(root, name)))) cleaned++;
		}
	});
	return cleaned;
}

function stageForManualRun(
	ctx: RunContext,
	install: Installation,
	operation: Operation,
	original: Uint8Array,
	bytes: Uint8Array,
	packageDigest: string,
	missing: number
): Outcome {
	let directory: string | undefined;
	let staged: string | undefined;
	try {
		directory = ctx.fs.privateStagingDir(ctx.stagingDir);
		staged = join(directory, "product.json");
		ctx.fs.writeBytes(staged, bytes, 0o600);
		return result("permission-denied", {
			missing,
			stagedPath: staged,
			command: manualCommand(ctx.platform, {
				root: install.root,
				backupName: backupName(ctx.version),
				staged,
				operation,
				packageDigest,
				productDigest: digest(original),
				stagedDigest: digest(bytes),
			}),
		});
	} catch (error) {
		const abandoned = { staged, directory };
		cleanup(() => {
			if (abandoned.staged !== undefined) ctx.fs.remove(abandoned.staged);
		});
		cleanup(() => {
			if (abandoned.directory !== undefined) ctx.fs.removeDir(abandoned.directory);
		});
		return failure("write-failed", error, missing);
	}
}

function readRegular(ctx: RunContext, path: string): Uint8Array {
	ctx.fs.mode(path);
	return ctx.fs.readBytes(path);
}

function lookupChecksum(ctx: RunContext, root: string, relativePath: string): string | undefined {
	const file = join(root, "out", ...relativePath.split("/"));
	return ctx.fs.exists(file) ? computeChecksum(ctx.fs.readBytes(file)) : undefined;
}

function checkState(
	ctx: RunContext,
	install: Installation,
	packageDigest: string,
	original: Uint8Array
): void {
	if (
		digest(readRegular(ctx, install.meta)) !== packageDigest ||
		digest(readRegular(ctx, install.product)) !== digest(original)
	) {
		throw new Error("The editor installation changed. Run the checksum command again.");
	}
}

function commit(
	ctx: RunContext,
	install: Installation,
	operation: Operation,
	original: Uint8Array,
	next: Uint8Array,
	packageDigest: string
): void {
	const dir = ctx.fs.temporaryDir(install.root, ".ect-checksums-");
	const replacement = join(dir, "product.json");
	const first = join(dir, "first.json");
	try {
		const mode = ctx.fs.mode(install.product);
		ctx.fs.writeBytes(replacement, next, mode);
		checkState(ctx, install, packageDigest, original);
		if (operation === "apply") {
			if (ctx.fs.exists(install.backup)) {
				ctx.fs.mode(install.backup);
			} else {
				ctx.fs.writeBytes(first, original, mode);
				ctx.fs.link(first, install.backup);
			}
		} else if (digest(readRegular(ctx, install.backup)) !== digest(next)) {
			throw new Error("The checksum backup changed. Run the restore command again.");
		}
		ctx.fs.rename(replacement, install.product);
		if (operation === "restore") cleanup(() => ctx.fs.remove(install.backup));
	} finally {
		cleanup(() => ctx.fs.remove(first));
		cleanup(() => ctx.fs.remove(replacement));
		cleanup(() => ctx.fs.removeDir(dir));
	}
}

function run(ctx: RunContext, operation: Operation): Outcome {
	let root: string;
	try {
		root = ctx.fs.resolve(ctx.appRoot);
	} catch (error) {
		return failure("read-failed", error);
	}

	const install: Installation = {
		root,
		product: join(root, "product.json"),
		backup: join(root, backupName(ctx.version)),
		lock: join(root, LOCK_NAME),
		meta: join(root, PACKAGE_NAME),
	};

	let locked = false;
	try {
		ctx.fs.acquireLock(install.lock);
		locked = true;
	} catch (error) {
		if (!isPermissionError(error)) {
			if ((error as { code?: string }).code === "EEXIST") {
				return failure(
					"write-failed",
					"A checksum operation is running or its lock remains after interruption."
				);
			}
			return failure("write-failed", error);
		}
	}

	const complete = (outcome: Outcome): Outcome =>
		locked ? { ...outcome, cleaned: cleanupStaleBackups(ctx, root) } : outcome;

	try {
		if (operation === "restore" && !ctx.fs.exists(install.backup))
			return complete(result("no-backup"));

		let original: Uint8Array;
		let next: Uint8Array;
		let packageDigest: string;
		let changed = 0;
		let missing = 0;
		try {
			original = readRegular(ctx, install.product);
			packageDigest = digest(readRegular(ctx, install.meta));
			if (operation === "apply") {
				const plan = planApply(Buffer.from(original).toString("utf8"), path =>
					lookupChecksum(ctx, root, path)
				);
				missing = plan.missing.length;
				changed = plan.changes.length;
				if (plan.kind === "no-checksums") return complete(result(plan.kind, { missing }));
				if (plan.nextText === null) return complete(result("unchanged", { missing }));
				next = Buffer.from(plan.nextText);
			} else {
				next = readRegular(ctx, install.backup);
			}
		} catch (error) {
			return failure("read-failed", error, missing);
		}

		if (!locked)
			return stageForManualRun(
				ctx,
				install,
				operation,
				original,
				next,
				packageDigest,
				missing
			);
		try {
			commit(ctx, install, operation, original, next, packageDigest);
		} catch (error) {
			if (!isPermissionError(error)) return failure("write-failed", error, missing);
			return stageForManualRun(
				ctx,
				install,
				operation,
				original,
				next,
				packageDigest,
				missing
			);
		}

		return complete(
			result(operation === "apply" ? "applied" : "restored", { changed, missing })
		);
	} finally {
		if (locked) cleanup(() => ctx.fs.remove(install.lock));
	}
}

export function applyChecksums(ctx: RunContext): Outcome {
	return run(ctx, "apply");
}

export function restoreChecksums(ctx: RunContext): Outcome {
	return run(ctx, "restore");
}
