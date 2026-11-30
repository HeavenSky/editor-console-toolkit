import { unsupported } from "./types";
import type { DocumentSnapshot, ExpressionTarget, SelectionLike, Unsupported } from "./types";

function toTarget(snapshot: DocumentSnapshot, start: number, end: number): ExpressionTarget {
	const expression = snapshot.text.slice(start, end);
	return {
		kind: "target",
		expression,
		label: expression.replace(/\s+/g, " "),
		sourceRange: { start, end },
		sourceLine: snapshot.lineOf(start),
	};
}

/**
 * 解析一个选区对应的日志目标.
 *
 * - 显式非空选择: 必须落在同一行, 两端 trim 后作为表达式原样使用.
 * - 空选择: 以光标为中心按标识符字符集向两侧扩展, 再向左吸收连续的 `.ident` 属性链.
 *   只向左吸收, 因此光标停在 `user.name` 的 `user` 上得到 `user`, 停在 `name` 上得到 `user.name`.
 */
export function resolveSelection(
	snapshot: DocumentSnapshot,
	selection: SelectionLike,
	identifierExtra: string,
	optionalMember = false
): ExpressionTarget | Unsupported {
	const from = Math.min(selection.anchor, selection.active);
	const to = Math.max(selection.anchor, selection.active);

	if (from !== to) {
		if (snapshot.lineOf(from) !== snapshot.lineOf(to)) {
			return unsupported("multiline-selection");
		}
		let start = from;
		let end = to;
		while (start < end && /\s/.test(snapshot.text[start])) {
			start++;
		}
		while (end > start && /\s/.test(snapshot.text[end - 1])) {
			end--;
		}
		return start === end ? unsupported("empty-target") : toTarget(snapshot, start, end);
	}

	const line = snapshot.lineAt(snapshot.lineOf(from));
	const extra = identifierExtra.replace(/[\]\\^-]/g, "\\$&");
	const words = [
		...line.text.matchAll(new RegExp(`[\\p{ID_Continue}\\u200c\\u200d${extra}]+`, "gu")),
	];
	const column = from - line.start;
	let index = words.findIndex(
		word => word.index <= column && column <= word.index + word[0].length
	);
	if (index === -1) return unsupported("empty-target");

	let start = words[index].index;
	const end = start + words[index][0].length;
	while (index > 0) {
		const previous = words[index - 1];
		const between = line.text.slice(previous.index + previous[0].length, start).trim();
		if (between !== "." && !(optionalMember && between === "?.")) break;
		index--;
		start = previous.index;
	}

	if (
		/(?:\.#|\.|->|::|@|\\u\{?)$/.test(line.text.slice(0, start).trimEnd()) ||
		(snapshot.languageId === "lua" && line.text.slice(0, start).trimEnd().endsWith(":"))
	) {
		return unsupported("empty-target");
	}
	return toTarget(snapshot, line.start + start, line.start + end);
}
