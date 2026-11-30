import { markerPatternFor } from "../core/logMarker";
import { resolveSelection } from "../core/selectionResolver";
import { createSnapshot } from "../core/snapshot";
import { classifyOffset, locateAnchor, toLexConfig } from "../core/statementScanner";
import type { ScanConfig } from "../core/statementScanner";
import type {
	DocumentSnapshot,
	ExpressionTarget,
	InsertionAnchor,
	RenderLogInput,
	RenderedLog,
	SelectionLike,
	Unsupported,
} from "../core/types";
import { escapeLiteral } from "./escape";
import type { LanguageAdapter } from "./languageAdapter";

export type RenderContext = {
	/** 已转义的可见文本, 形如 `[ECT] user:`. */
	text: string;
	/** 已转义的可见文本, 不带结尾冒号, 供 label 型 API 使用. */
	bareText: string;
	/** 原始表达式代码. */
	expr: string;
	/** 本语言生成字符串字面量时使用的引号. */
	q: string;
};

export type TemplateSpec = {
	readonly id: string;
	readonly languageIds: readonly string[];
	readonly commentPrefix: string;
	readonly quote: '"' | "'";
	/** 追加到标识符字符集的字符, 例如 PHP 的 `$`. */
	readonly identifierExtra?: string;
	readonly optionalMember?: boolean;
	/** 语言有正则字面量时开启: 词法层把 `/.../` 与除法区分开. */
	readonly regexLiterals?: boolean;
	readonly luaLongBrackets?: boolean;
	readonly phpHashComments?: boolean;
	/** 字符串定界符, 默认 `"` 与 `'`. 可以是多字符, 例如 Python 的 `'''`; 匹配时长的优先. */
	readonly stringDelimiters?: readonly string[];
	/** 块注释的开闭符; 没有块注释的语言(Python, Ruby, Elixir)不填. */
	readonly blockComment?: { open: string; close: string };
	/** 语法上不能容纳语句的块的开启关键字; 命中时日志插到该语句之前一行. */
	readonly restrictedBlockKeywords?: readonly string[];
	/** 块的语法形态, 默认花括号; Python 用 `colon-indent`, Ruby/Lua/Elixir 用 `keyword`. */
	readonly blockStyle?: "brace" | "colon-indent" | "keyword";
	/** `keyword` 形态下能开块的行首关键字. */
	readonly blockOpenKeywords?: readonly string[];
	/** 覆盖默认转义, 用于插值语言与格式串语言. */
	readonly escapeText?: (raw: string, quote: string) => string;
	readonly render: (ctx: RenderContext) => string;
	readonly legacyRender?: (ctx: RenderContext) => string;
};

const DEFAULT_DELIMITERS = ['"', "'"] as const;

function logShape(render: TemplateSpec["render"], q: string): RegExp {
	const text = "ECT_LABEL_PLACEHOLDER";
	const expr = "ECT_EXPRESSION_PLACEHOLDER";
	const template = render({ text, bareText: text, expr, q });
	return new RegExp(
		"^" +
			template
				.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
				.replace(text, `(?:\\\\.|[^\\\\${q}])*`)
				.replace(expr, "(.+)") +
			"$"
	);
}

export function createTemplateAdapter(spec: TemplateSpec): LanguageAdapter {
	const identifierExtra = spec.identifierExtra ?? "";
	const scanConfig: ScanConfig = {
		commentPrefix: spec.commentPrefix,
		stringDelimiters: spec.stringDelimiters ?? DEFAULT_DELIMITERS,
		blockComment: spec.blockComment,
		regexLiterals: spec.regexLiterals,
		luaLongBrackets: spec.luaLongBrackets,
		phpHashComments: spec.phpHashComments,
		restrictedBlockKeywords: spec.restrictedBlockKeywords,
		blockStyle: spec.blockStyle,
		blockOpenKeywords: spec.blockOpenKeywords,
	};
	const escape = spec.escapeText ?? ((raw: string, quote: string) => escapeLiteral(raw, quote));
	const lexConfig = toLexConfig(scanConfig);
	const pattern = markerPatternFor(spec.commentPrefix);
	const shapes = [logShape(spec.render, spec.quote)];
	if (spec.legacyRender) shapes.push(logShape(spec.legacyRender, spec.quote));

	return {
		id: spec.id,
		languageIds: spec.languageIds,
		commentPrefix: spec.commentPrefix,

		resolveTarget(
			snapshot: DocumentSnapshot,
			selection: SelectionLike
		): ExpressionTarget | Unsupported {
			return resolveSelection(snapshot, selection, identifierExtra, spec.optionalMember);
		},

		locateInsertion(
			snapshot: DocumentSnapshot,
			target: ExpressionTarget
		): InsertionAnchor | Unsupported {
			return locateAnchor(snapshot, target, scanConfig);
		},

		renderLog(input: RenderLogInput): RenderedLog {
			// 空 prefix 时不留前导空格, 直接以 label 开头.
			const bare = input.prefix ? `${input.prefix} ${input.label}` : input.label;
			const escapedBare = escape(bare, spec.quote);
			const escapedColon = escape(`${bare}:`, spec.quote);
			return {
				body: spec.render({
					text: escapedColon,
					bareText: escapedBare,
					expr: input.expression,
					q: spec.quote,
				}),
			};
		},

		managedLog(snapshot, index) {
			const line = snapshot.lineAt(index);
			const marker = pattern.exec(line.text);
			if (!marker) return null;

			const indent = /^[ \t]*/.exec(line.text)![0].length;
			const offset = line.start + indent;
			const rest = line.text.slice(indent);
			const commented = rest.startsWith(spec.commentPrefix)
				? spec.commentPrefix.length + Number(rest[spec.commentPrefix.length] === " ")
				: null;
			const bodyStart = indent + (commented ?? 0);
			const body = line.text.slice(bodyStart, marker.index);
			if (
				!shapes.some(shape => {
					const expression = shape.exec(body)?.[1];
					if (!expression) return false;
					return hasStandaloneExpression(
						createSnapshot(expression, snapshot.languageId, snapshot.eol),
						lexConfig
					);
				})
			)
				return null;
			if (classifyOffset(snapshot, offset, scanConfig) !== "code") return null;

			const markerStart = marker.index + marker[0].indexOf(spec.commentPrefix);
			const context =
				commented === null
					? snapshot
					: createSnapshot(line.text.slice(bodyStart), snapshot.languageId, snapshot.eol);
			const markerOffset =
				commented === null ? line.start + markerStart : markerStart - bodyStart;
			if (classifyOffset(context, markerOffset, scanConfig) !== "code") return null;

			return { offset, commented };
		},

		markerPattern(): RegExp {
			return pattern;
		},
	};
}
import { hasStandaloneExpression } from "../core/lexer";
