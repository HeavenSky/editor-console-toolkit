import { isStageOwner, WINDOWS_STAGE_ACL } from "./windowsStage";

export const LOCK_NAME = ".ect-checksums.lock";
export const PACKAGE_NAME = "package.json";

export interface ManualWrite {
	root: string;
	backupName: string;
	staged: string;
	stageOwnerSid?: string;
	operation: "apply" | "restore";
	packageDigest: string;
	productDigest: string;
	stagedDigest: string;
}

const shQuote = (value: string): string => "'" + value.replaceAll("'", "'\\''") + "'";

// 校验安装目录中的候选文件, 之后原子替换时使用同一份文件。
const POSIX_WRITE = [
	"set -eu; PATH=/usr/bin:/bin:/usr/sbin:/sbin; export PATH; umask 077;",
	'fail() { printf "%s\\n" "$1" >&2; exit 1; };',
	'regular() { [ -f "$1" ] && [ ! -L "$1" ]; };',
	'digest() { if command -v sha256sum >/dev/null; then sum=$(sha256sum < "$1"); else sum=$(shasum -a 256 < "$1"); fi; printf "%s" "${sum%% *}"; };',
	'check() { regular "$1" && [ "$(digest "$1")" = "$2" ] || fail "File changed. Generate a new checksum command."; };',
	"root=$1; backup=$root/$2; stage=$3; operation=$4; product=$root/product.json;",
	`lock=$root/${LOCK_NAME}; meta=$root/${PACKAGE_NAME};`,
	'[ "$(cd -P -- "$root" && pwd -P)" = "$root" ] || fail "Installation path changed.";',
	'[ ! -e "$lock" ] && [ ! -L "$lock" ] && (set -C; : > "$lock") || fail "Could not acquire the checksum lock."; temp=;',
	'cleanup() { if [ -n "$temp" ]; then rm -f -- "$temp/next" "$temp/first"; rmdir -- "$temp" || :; fi; rm -f -- "$lock"; };',
	"trap cleanup EXIT; trap 'exit 1' HUP INT TERM;",
	'check "$meta" "$5"; check "$product" "$6"; check "$stage" "$7";',
	'if [ "$operation" = restore ]; then check "$backup" "$7"; fi;',
	'temp=$(mktemp -d "$root/.ect-checksums-XXXXXX");',
	'cp -p -- "$product" "$temp/next"; cat -- "$stage" > "$temp/next"; check "$temp/next" "$7";',
	'check "$meta" "$5"; check "$product" "$6";',
	'if [ "$operation" = apply ]; then',
	'if [ -e "$backup" ] || [ -L "$backup" ]; then regular "$backup" || fail "Invalid checksum backup."; else',
	'cp -p -- "$product" "$temp/first"; check "$temp/first" "$6"; ln -- "$temp/first" "$backup"; fi;',
	'else check "$backup" "$7"; fi;',
	'mv -f -- "$temp/next" "$product";',
	'if [ "$operation" = restore ]; then rm -- "$backup"; fi;',
].join(" ");

function powerShellCommand(plan: ManualWrite): string {
	if (!isStageOwner(plan.stageOwnerSid))
		throw new Error("Windows staging owner could not be verified.");
	const encoded = Buffer.from(JSON.stringify(plan), "utf8").toString("base64");
	return [
		"& { $ErrorActionPreference = 'Stop';",
		`$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json;`,
		WINDOWS_STAGE_ACL,
		'function Require-Regular($path) { $item = Get-Item -LiteralPath $path -Force; if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Expected a regular file." } };',
		"function Check-Hash($path, $digest) {",
		"Require-Regular $path;",
		"$sha256 = [Security.Cryptography.SHA256]::Create();",
		"try {",
		"$stream = [IO.File]::OpenRead($path);",
		"try { $actual = [BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '') } finally { $stream.Dispose() }",
		"} finally { $sha256.Dispose() };",
		'if ($actual -ne $digest) { throw "File changed. Generate a new checksum command." }',
		"};",
		`$product = [IO.Path]::Combine($p.root, 'product.json'); $meta = [IO.Path]::Combine($p.root, '${PACKAGE_NAME}');`,
		`$backup = [IO.Path]::Combine($p.root, $p.backupName); $lock = [IO.Path]::Combine($p.root, '${LOCK_NAME}');`,
		'$rootItem = Get-Item -LiteralPath $p.root -Force; if (!$rootItem.PSIsContainer -or ($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Installation path changed." };',
		'$temp = [IO.Path]::Combine($p.root, ".ect-checksums-" + [Guid]::NewGuid());',
		"$lockFile = [IO.File]::Open($lock, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None);",
		"try {",
		"Check-Hash $meta $p.packageDigest; Check-Hash $product $p.productDigest;",
		'if ($p.operation -eq "restore") { Check-Hash $backup $p.stagedDigest };',
		"$stageParent = [IO.Path]::GetDirectoryName($p.staged); Assert-StageDirectoryPath $stageParent;",
		"Assert-StageAcl $stageParent $p.stageOwnerSid $true; Assert-StageAcl $p.staged $p.stageOwnerSid $false;",
		'[void][IO.Directory]::CreateDirectory($temp); $next = [IO.Path]::Combine($temp, "next");',
		"$source = [IO.File]::Open($p.staged, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read);",
		"try {",
		"Assert-StageAcl $stageParent $p.stageOwnerSid $true;",
		"Assert-StageAccessRules (Get-StageAccessControl $source) $p.stageOwnerSid $false;",
		"$destination = [IO.File]::Open($next, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None);",
		"try { $source.CopyTo($destination) } finally { $destination.Dispose() }",
		"} finally { $source.Dispose() };",
		"Check-Hash $next $p.stagedDigest;",
		"Check-Hash $meta $p.packageDigest; Check-Hash $product $p.productDigest;",
		'if ($p.operation -eq "apply") {',
		"if (Test-Path -LiteralPath $backup) { Require-Regular $backup } else {",
		'$first = [IO.Path]::Combine($temp, "first"); [IO.File]::Copy($product, $first, $false); Check-Hash $first $p.productDigest; [IO.File]::Move($first, $backup) }',
		"} else { Check-Hash $backup $p.stagedDigest };",
		"[IO.File]::Replace($next, $product, [NullString]::Value);",
		'if ($p.operation -eq "restore") { [IO.File]::Delete($backup) };',
		"} finally {",
		"try { if ([IO.Directory]::Exists($temp)) { [IO.Directory]::Delete($temp, $true) } } finally {",
		"$lockFile.Dispose(); [IO.File]::Delete($lock)",
		"} }; }",
	].join(" ");
}

export function manualCommand(platform: string, plan: ManualWrite): string {
	if (platform === "win32") return powerShellCommand(plan);
	const args = [
		POSIX_WRITE,
		"ect-checksums",
		plan.root,
		plan.backupName,
		plan.staged,
		plan.operation,
		plan.packageDigest,
		plan.productDigest,
		plan.stagedDigest,
	];
	return "sudo /bin/sh -c " + args.map(shQuote).join(" ");
}
