import type { LanguageAdapter } from "../languages/languageAdapter";
import { buildMarkerSuffix, stripMarker } from "./logMarker";
import type {
	DocumentSnapshot,
	EditPlan,
	InsertionAnchor,
	OffsetRange,
	PlannedEdit,
	SelectionLike,
	UnsupportedCode,
} from "./types";

/** 逐 selection 工作的模式. */
export type SelectionMode = "insert" | "toggle";

/** 全部命令模式; `toggle-all` 作用于整个文件, 不看 selection. */
export type CommandMode = SelectionMode | "toggle-all";

/** 删除整行时连同它的换行符一起去掉; 末行没有后继换行, 就吃掉它前面的那个. */
function deleteRangeForLines(snapshot: DocumentSnapshot, first: number, last: number): OffsetRange {
	const start = snapshot.lineAt(first).start;
	if (last + 1 < snapshot.lineCount) {
		return { start, end: snapshot.lineAt(last + 1).start };
	}
	return {
		start: first > 0 ? snapshot.lineAt(first - 1).end : start,
		end: snapshot.lineAt(last).end,
	};
}

/**
 * 为一次命令生成编辑计划.
 *
 * Toggle: 光标在日志行上直接删该行; 否则解析目标, 锚点相邻行是日志就删, 不是就插.
 * Insert: 解析目标后, 锚点相邻行已有内容完全相同的日志则跳过, 否则插入.
 *
 * "相邻"的方向由锚点的 placement 决定: 大多数情形是锚点行的下一行, 而 switch/class 这类不能
 * 容纳语句的块头, 日志插在该语句之前, 相邻行就是上一行.
 *
 * 全部 offset 都基于同一份原文档快照, 由调用方在一次 TextEditor.edit 中提交.
 */
export function planEdits(
	snapshot: DocumentSnapshot,
	adapter: LanguageAdapter,
	prefix: string,
	selections: readonly SelectionLike[],
	mode: SelectionMode
): EditPlan {
	const pattern = adapter.markerPattern();
	const markerSuffix = buildMarkerSuffix(adapter.commentPrefix);
	const edits: PlannedEdit[] = [];
	const deletedLines = new Set<number>();
	const usedAnchors = new Set<number>();
	let firstReason: UnsupportedCode | null = null;

	const noteReason = (code: UnsupportedCode): void => {
		firstReason ??= code;
	};

	/**
	 * 锚点相邻的那一行如果已经是日志行, 返回它的行号.
	 *
	 * 方向跟着 placement 走: 日志插在锚点行之后时看下一行, 插在之前时看上一行. 方向错了
	 * toggle 就删不掉自己刚插的那条, 而是又插一条新的.
	 */
	const adjacentLogLine = (anchor: InsertionAnchor): number | null => {
		const adjacent = anchor.placement === "before-line" ? anchor.line - 1 : anchor.line + 1;
		if (adjacent < 0 || adjacent >= snapshot.lineCount) {
			return null;
		}
		return adapter.managedLog(snapshot, adjacent) ? adjacent : null;
	};

	for (const selection of selections) {
		if (mode === "toggle") {
			const cursorLine = snapshot.lineOf(selection.active);
			if (adapter.managedLog(snapshot, cursorLine)) {
				deletedLines.add(cursorLine);
				continue;
			}
		}

		const target = adapter.resolveTarget(snapshot, selection);
		if (target.kind === "unsupported") {
			noteReason(target.code);
			continue;
		}

		const anchor = adapter.locateInsertion(snapshot, target);
		if (anchor.kind === "unsupported") {
			noteReason(anchor.code);
			continue;
		}

		if (usedAnchors.has(anchor.offset)) {
			continue;
		}

		const existingLog = adjacentLogLine(anchor);
		if (mode === "toggle" && existingLog !== null) {
			usedAnchors.add(anchor.offset);
			deletedLines.add(existingLog);
			continue;
		}

		const body = adapter.renderLog({
			prefix,
			label: target.label,
			expression: target.expression,
		}).body;

		if (
			mode === "insert" &&
			existingLog !== null &&
			stripMarker(snapshot.lineAt(existingLog).text, pattern) === body
		) {
			usedAnchors.add(anchor.offset);
			continue;
		}

		usedAnchors.add(anchor.offset);
		// 插在行尾时换行符在前(新起一行), 插在行首时换行符在后(把原行推下去).
		edits.push({
			kind: "insert",
			offset: anchor.offset,
			text:
				anchor.placement === "before-line"
					? `${anchor.indent}${body}${markerSuffix}${snapshot.eol}`
					: `${snapshot.eol}${anchor.indent}${body}${markerSuffix}`,
		});
	}

	const ordered = [...deletedLines].sort((a, b) => a - b);
	for (let index = 0; index < ordered.length; index++) {
		const first = ordered[index];
		while (ordered[index + 1] === ordered[index] + 1) index++;
		edits.push({ kind: "delete", range: deleteRangeForLines(snapshot, first, ordered[index]) });
	}
	return { edits, firstReason };
}

/**
 * 注释或取消注释当前文件里全部带 marker 的日志, 不删除任何行.
 *
 * 只要还有一条未注释, 就把未注释的全部注释掉(混合状态一次收敛为全部注释);
 * 全部已注释时则全部恢复. 注释符加在缩进之后, 因此缩进保持不变,
 * 行尾 marker 不受影响, 之后仍能被单条 Toggle 识别.
 */
export function planToggleAllLogs(snapshot: DocumentSnapshot, adapter: LanguageAdapter): EditPlan {
	const commentPrefix = adapter.commentPrefix;
	const targets: { offset: number; commented: number | null }[] = [];

	for (let index = 0; index < snapshot.lineCount; index++) {
		const target = adapter.managedLog(snapshot, index);
		if (target) targets.push(target);
	}

	if (targets.length === 0) {
		return { edits: [], firstReason: "no-managed-logs" };
	}

	const edits: PlannedEdit[] = [];
	const hasActive = targets.some(target => target.commented === null);
	for (const target of targets) {
		if (hasActive) {
			if (target.commented === null) {
				edits.push({ kind: "insert", offset: target.offset, text: `${commentPrefix} ` });
			}
		} else {
			edits.push({
				kind: "delete",
				range: { start: target.offset, end: target.offset + target.commented! },
			});
		}
	}

	return { edits, firstReason: null };
}
