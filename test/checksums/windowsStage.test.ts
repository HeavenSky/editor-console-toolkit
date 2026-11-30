import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("node:child_process", () => ({ execFileSync: fake.run }));

import { manualCommand } from "../../src/checksums/manual";
import { createWindowsStage, WINDOWS_STAGE_ACL } from "../../src/checksums/windowsStage";
import { windowsPowerShell } from "../../src/windowsPowerShell";

describe("Windows 校验和暂存", () => {
	const bytes = new TextEncoder().encode('{"fixture":"content"}');
	const stage = {
		path: "C:\\Users\\fixture\\AppData\\Local\\editor-console-toolkit-x\\product.json",
		ownerSid: "S-1-5-21-1-2-3-1001",
	};

	it("通过 stdin 传递数据并在创建目录和文件时分别设置保护 DACL", () => {
		fake.run.mockReturnValueOnce(JSON.stringify(stage));
		expect(createWindowsStage(bytes)).toEqual(stage);
		const [file, args, options] = fake.run.mock.lastCall!;
		expect(file).toMatch(/System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
		expect(args.slice(0, -1)).toEqual([
			"-NoLogo",
			"-NoProfile",
			"-NonInteractive",
			"-EncodedCommand",
		]);
		const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
		expect(script).toContain(WINDOWS_STAGE_ACL);
		expect(script).toContain("SetAccessRuleProtection($true, $false)");
		expect(script).toContain("CreateDirectory($directory, (New-StageAcl");
		expect(script).toContain("[IO.FileMode]::CreateNew");
		expect(script).toContain("[Security.AccessControl.FileSecurity]::new()");
		expect(script).toContain("Assert-StageAcl $file $owner.Value $false");
		expect(script).toContain("Get-StageRules $owner.Value $isDirectory");
		expect(script).not.toMatch(/\b(?:Get|Set)-Acl\b/i);
		expect(Buffer.from(options.input, "base64")).toEqual(Buffer.from(bytes));
		expect(args).not.toContain(options.input);
		expect(options.timeout).toBeGreaterThan(0);
	});

	it("路径与打开的文件句柄共用权限表, 复制后仍核对摘要才替换", () => {
		const command = manualCommand("win32", {
			root: "C:\\fixture",
			backupName: "product.json.ect-orig.1.0.0",
			staged: stage.path,
			stageOwnerSid: stage.ownerSid,
			operation: "apply",
			packageDigest: "fixture-package",
			productDigest: "fixture-original",
			stagedDigest: "fixture-staged",
		});
		expect(command).toContain(WINDOWS_STAGE_ACL);
		expect(command).not.toMatch(/\b(?:Get|Set)-Acl\b/i);
		expect(WINDOWS_STAGE_ACL).toContain(
			"if ($isDirectory) { 'ReadAndExecute' } else { 'Read' }"
		);
		expect(WINDOWS_STAGE_ACL).toContain(
			"$expected[$rule.IdentityReference.Value] = $rule.FileSystemRights"
		);
		expect(WINDOWS_STAGE_ACL).toContain("$rule.FileSystemRights -ne $expected[$sid]");
		expect(WINDOWS_STAGE_ACL).toContain(
			"Assert-StageAccessRules (Get-StageAccessControl $item) $owner $isDirectory"
		);
		expect(WINDOWS_STAGE_ACL).toContain(
			"$item.GetAccessControl() } else { [IO.FileSystemAclExtensions]::GetAccessControl($item)"
		);
		const steps = [
			"Assert-StageAcl $stageParent $p.stageOwnerSid $true",
			"Assert-StageAcl $p.staged $p.stageOwnerSid $false",
			"$source = [IO.File]::Open",
			"Assert-StageAccessRules (Get-StageAccessControl $source) $p.stageOwnerSid $false",
			"$source.CopyTo($destination)",
			"Check-Hash $next $p.stagedDigest",
			"Check-Hash $meta $p.packageDigest; Check-Hash $product $p.productDigest",
			"[IO.File]::Replace",
		];
		let previous = -1;
		for (const step of steps) {
			const index = command.indexOf(step, previous + 1);
			expect(index, step).toBeGreaterThan(previous);
			previous = index;
		}
	});

	it("缺少已验证的路径或所有者时失败, 不暴露子进程异常", () => {
		for (const response of [
			{ ...stage, ownerSid: undefined },
			{ ...stage, path: "product.json" },
		]) {
			fake.run.mockReturnValueOnce(JSON.stringify(response));
			expect(() => createWindowsStage(bytes)).toThrow("could not verify");
		}
		fake.run.mockImplementationOnce(() => {
			throw new Error("internal fixture");
		});
		expect(() => createWindowsStage(bytes)).toThrow(
			/^Windows could not verify a private checksum staging directory\.$/
		);
	});
});

it.runIf(process.platform === "win32")(
	"Windows 在隔离安装中拒绝额外 ACE 和管理员写入、删除权限, 保留原有写回校验",
	async () => {
		const { execFileSync } =
			await vi.importActual<typeof import("node:child_process")>("node:child_process");
		const cache = join(process.cwd(), ".ai-ctx", "cache", "checksum-command-tests");
		mkdirSync(cache, { recursive: true });
		const work = mkdtempSync(join(cache, "windows-dacl-"));
		const encode = (value: string) => Buffer.from(value).toString("base64");
		const digest = (value: string) => createHash("sha256").update(value).digest("hex");
		const execute = (script: string) => {
			const [executable, args] = windowsPowerShell(script);
			return execFileSync(executable, args, { timeout: 10_000, stdio: "pipe" });
		};
		const aclScript = (path: string, changes: string[]) =>
			execute(
				[
					"$ErrorActionPreference = 'Stop';",
					`$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(path)}'));`,
					"$item = Get-Item -LiteralPath $path -Force; $acl = $item.GetAccessControl();",
					...changes,
					"$item.SetAccessControl($acl);",
				].join(" ")
			);
		const create = (value: string) => {
			fake.run.mockImplementationOnce((file, args, options) => {
				const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
				const realProfile =
					"$localAppData = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData);";
				const parts = script.split(realProfile);
				if (parts.length !== 2) throw new Error("无法将暂存约束至测试目录");
				const fixtureProfile = `${parts[0]}$localAppData = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(work)}'));${parts[1]}`;
				const fixtureArgs = [
					...args.slice(0, -1),
					Buffer.from(fixtureProfile, "utf16le").toString("base64"),
				];
				return execFileSync(file, fixtureArgs, {
					...options,
					env: { ...process.env, TEMP: work, TMP: work },
				});
			});
			return createWindowsStage(Buffer.from(value));
		};
		try {
			const root = join(work, "app");
			mkdirSync(root);
			const product = join(root, "product.json");
			const original = '{"fixture":"before"}';
			const patched = '{"fixture":"after"}';
			const manifest = '{"version":"1.0.0"}';
			const backupName = "product.json.ect-orig.1.0.0";
			writeFileSync(product, original);
			writeFileSync(join(root, "package.json"), manifest);
			const command = (staged: ReturnType<typeof create>) =>
				"function Get-FileHash { throw 'Get-FileHash is unavailable in this fixture.' }; " +
				manualCommand("win32", {
					root,
					backupName,
					staged: staged.path,
					stageOwnerSid: staged.ownerSid,
					operation: "apply",
					packageDigest: digest(manifest),
					productDigest: digest(original),
					stagedDigest: digest(patched),
				});
			const tampered = create(patched);
			aclScript(tampered.path, [
				"$everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0');",
				"$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone, 'Read', 'Allow'));",
			]);
			expect(() => execute(command(tampered))).toThrow("Unsafe staging ACL.");
			expect(readFileSync(product, "utf8")).toBe(original);

			for (const [permission, directory] of [
				["Write", false],
				["Delete", false],
				["DeleteSubdirectoriesAndFiles", true],
			] as const) {
				const stage = create(patched);
				aclScript(directory ? dirname(stage.path) : stage.path, [
					"$admins = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544');",
					"$current = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq $admins.Value });",
					"if ($current.Count -ne 1) { throw 'Expected one Administrators ACE.' };",
					`$rights = $current[0].FileSystemRights -bor [Security.AccessControl.FileSystemRights]::${permission};`,
					"$acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new($admins, $rights, 'Allow'));",
				]);
				expect(() => execute(command(stage)), permission).toThrow("Unsafe staging ACL.");
				expect(readFileSync(product, "utf8")).toBe(original);
			}

			const valid = command(create(patched));
			execute(valid);
			expect(() => execute(valid)).toThrow("File changed.");
			expect(readFileSync(product, "utf8")).toBe(patched);
			expect(readFileSync(join(root, backupName), "utf8")).toBe(original);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	},
	60_000
);
