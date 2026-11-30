import { execFileSync } from "node:child_process";
import { win32 } from "node:path";

import { windowsPowerShell } from "../windowsPowerShell";
import type { StagedFile } from "./types";

const STAGE_TIMEOUT_MS = 10_000;
const SID = /^S-\d+(?:-\d+)+$/;
const ADMINISTRATORS = "S-1-5-32-544";
export const STAGED_FILENAME = "product.json";

export function isStageOwner(value: unknown): value is string {
	return typeof value === "string" && SID.test(value) && value !== ADMINISTRATORS;
}

// 创建和复核共用允许 ACE 构造器, 保留 .NET 自动添加的 Synchronize。
export const WINDOWS_STAGE_ACL = [
	`$ectAdmins = '${ADMINISTRATORS}';`,
	"function Get-StageRules($owner, $isDirectory) {",
	"$adminRights = if ($isDirectory) { 'ReadAndExecute' } else { 'Read' };",
	"[Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($owner), 'FullControl', 'Allow');",
	"[Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($ectAdmins), $adminRights, 'Allow')",
	"};",
	"function Assert-StageDirectoryPath($path) {",
	"if ($path -notmatch '^[A-Za-z]:' -or $path[2] -ne [IO.Path]::DirectorySeparatorChar) { throw 'Staging requires a local drive path.' };",
	"$current = [IO.DirectoryInfo]::new($path);",
	"while ($null -ne $current) {",
	"$item = Get-Item -LiteralPath $current.FullName -Force;",
	"if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid staging directory path.' };",
	"$current = $current.Parent",
	"} };",
	"function Get-StageAccessControl($item) {",
	"if ($PSVersionTable.PSEdition -eq 'Desktop') { $item.GetAccessControl() } else { [IO.FileSystemAclExtensions]::GetAccessControl($item) }",
	"};",
	"function Assert-StageAcl($path, $owner, $isDirectory) {",
	"$item = Get-Item -LiteralPath $path -Force;",
	"if ($item.PSIsContainer -ne $isDirectory -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid staging item.' };",
	"Assert-StageAccessRules (Get-StageAccessControl $item) $owner $isDirectory",
	"};",
	"function Assert-StageAccessRules($acl, $owner, $isDirectory) {",
	"$sidType = [Security.Principal.SecurityIdentifier];",
	"if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sidType).Value -ne $owner) { throw 'Unsafe staging owner or ACL.' };",
	"$rules = @($acl.GetAccessRules($true, $true, $sidType) | ForEach-Object { $_ });",
	"$expected = @{};",
	"foreach ($rule in (Get-StageRules $owner $isDirectory)) { $expected[$rule.IdentityReference.Value] = $rule.FileSystemRights };",
	"if ($rules.Count -ne $expected.Count) { throw 'Unsafe staging ACL.' };",
	"foreach ($rule in $rules) {",
	"$sid = $rule.IdentityReference.Value;",
	"if (!$expected.ContainsKey($sid) -or $rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or",
	"$rule.FileSystemRights -ne $expected[$sid] -or",
	"$rule.InheritanceFlags -ne 'None' -or $rule.PropagationFlags -ne 'None') { throw 'Unsafe staging ACL.' };",
	"[void]$expected.Remove($sid)",
	"}",
	"};",
].join(" ");

const CREATE_STAGE = [
	"$ErrorActionPreference = 'Stop';",
	"[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false);",
	WINDOWS_STAGE_ACL,
	"function New-StageAcl($acl, $owner, $isDirectory) {",
	"$acl.SetOwner($owner);",
	"$acl.SetAccessRuleProtection($true, $false);",
	"foreach ($rule in (Get-StageRules $owner.Value $isDirectory)) {",
	"$acl.SetAccessRule($rule)",
	"};",
	"return $acl",
	"};",
	"$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User;",
	"$localAppData = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData);",
	"Assert-StageDirectoryPath $localAppData;",
	"$directory = [IO.Path]::Combine($localAppData, 'editor-console-toolkit-' + [Guid]::NewGuid().ToString('N'));",
	`$file = [IO.Path]::Combine($directory, '${STAGED_FILENAME}');`,
	"if (Test-Path -LiteralPath $directory) { throw 'Private staging directory already exists.' };",
	"[void][IO.Directory]::CreateDirectory($directory, (New-StageAcl ([Security.AccessControl.DirectorySecurity]::new()) $owner $true));",
	"Assert-StageAcl $directory $owner.Value $true;",
	"try {",
	"$bytes = [Convert]::FromBase64String([Console]::In.ReadToEnd());",
	"$acl = New-StageAcl ([Security.AccessControl.FileSecurity]::new()) $owner $false;",
	"$stream = [IO.FileStream]::new($file, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $acl);",
	"try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() };",
	"Assert-StageAcl $directory $owner.Value $true; Assert-StageAcl $file $owner.Value $false;",
	"[Console]::WriteLine((@{path = $file; ownerSid = $owner.Value} | ConvertTo-Json -Compress))",
	"} catch {",
	"try { [IO.File]::Delete($file); [IO.Directory]::Delete($directory) } catch {};",
	"throw",
	"}",
].join(" ");

export function createWindowsStage(bytes: Uint8Array): StagedFile {
	const [file, args] = windowsPowerShell(CREATE_STAGE);
	try {
		const stdout = execFileSync(file, args, {
			input: Buffer.from(bytes).toString("base64"),
			encoding: "utf8",
			timeout: STAGE_TIMEOUT_MS,
			maxBuffer: 64 * 1024,
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		const staged = JSON.parse(stdout) as Partial<StagedFile> | null;
		if (
			!staged ||
			typeof staged.path !== "string" ||
			!win32.isAbsolute(staged.path) ||
			win32.basename(staged.path) !== STAGED_FILENAME ||
			!isStageOwner(staged.ownerSid)
		) {
			throw new Error("Unexpected staging response.");
		}
		return { path: staged.path, ownerSid: staged.ownerSid };
	} catch (error) {
		throw new Error("Windows could not verify a private checksum staging directory.", {
			cause: error,
		});
	}
}
