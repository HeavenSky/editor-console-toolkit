import { describe, expect, it } from "vitest";

import { planEdits, planToggleAllLogs } from "../src/core/planEdits";
import { javascriptAdapter } from "../src/languages/adapters/javascript";
import { luaAdapter } from "../src/languages/adapters/lua";
import { phpAdapter } from "../src/languages/adapters/php";
import { pythonAdapter } from "../src/languages/adapters/python";

import { apply, caretIn, snap } from "./helpers";

const PREFIX = "[D]";
const js = javascriptAdapter;

describe("编辑安全边界", () => {
	it("两个切换入口只改真正拥有 ect:v1 标记的日志", () => {
		const example = "console.log('value:', value); // ect:v1";
		const text = [
			"const tpl = `",
			example,
			"`;",
			"/*",
			example,
			"*/",
			"work(); // ect:v1",
			"console.log('value:', value); work(); // ect:v1",
		].join("\n");
		const snapshot = snap(text);
		expect(planToggleAllLogs(snapshot, js).edits).toEqual([]);
		for (const line of [1, 4, 6, 7]) {
			const active = snapshot.lineAt(line).start + 4;
			const plan = planEdits(snapshot, js, PREFIX, [{ anchor: active, active }], "toggle");
			expect(plan.edits.some(edit => edit.kind === "delete")).toBe(false);
		}
	});

	it("一次删除文件末尾的连续日志, 保留前一行正文", () => {
		const text =
			"use(a);\r\nconsole.log('a:', a); // ect:v1\r\n// console.log('b:', b); // ect:v1";
		const snapshot = snap(text, "typescript", "\r\n");
		const selections = [1, 2].map(line => {
			const active = snapshot.lineAt(line).start;
			return { anchor: active, active };
		});
		const plan = planEdits(snapshot, js, PREFIX, selections, "toggle");
		expect(plan.edits).toHaveLength(1);
		expect(apply(text, plan)).toBe("use(a);");
	});

	it.each([
		"if (ready)\n  work(value);\nelse\n  fallback();",
		"if (ready) work(value);\n\n// note\nelse fallback();",
		"const f = (value) => { return value; };",
		"const f = (value) => value;",
		"const f = () => { return work(value); };",
	])("在控制流或作用域边界无法插入时保留原文", text => {
		expect(planEdits(snap(text), js, PREFIX, [caretIn(text, "value")], "insert").edits).toEqual(
			[]
		);
	});

	it("日志落在 return 前的同一作用域", () => {
		const text = "function f() {\n  return value;\n}";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "value")], "insert");
		expect(apply(text, plan)).toContain(
			"console.log('[D] value:', value); // ect:v1\n  return"
		);
	});

	it.each([
		[js, "typescriptreact", "const el = <Thing\n  prop={value}\n>children</Thing>;", "value"],
		[js, "javascript", "const str = `outer ${`inner\nvalue\n`} end`;", "value"],
		[luaAdapter, "lua", "local str = [==[\nvalue\n]==]", "value"],
		[luaAdapter, "lua", "--[=[\nvalue\n]=]", "value"],
		[phpAdapter, "php", "<?php\n# hide value", "value"],
	] as const)(
		"在适配器的多行标记、字符串与注释内跳过插入",
		(adapter, languageId, text, token) => {
			const plan = planEdits(
				snap(text, languageId),
				adapter,
				PREFIX,
				[caretIn(text, token)],
				"insert"
			);
			expect(plan.edits).toEqual([]);
		}
	);

	it("Python 块体缩进跳过空行与顶格注释", () => {
		const text = "def f(value):\n# note\n\n    return value\n";
		const plan = planEdits(
			snap(text, "python"),
			pythonAdapter,
			PREFIX,
			[caretIn(text, "value")],
			"insert"
		);
		expect(apply(text, plan)).toContain("\n    print('[D] value:', value) # ect:v1\n# note");
	});
});

describe("planEdits insert", () => {
	it("在锚点行的下一行插入带标记的日志, 缩进跟随目标行", () => {
		const text = "  const user = 1;\n  next();\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "user")], "insert");
		expect(apply(text, plan)).toBe(
			"  const user = 1;\n  console.log('[D] user:', user); // ect:v1\n  next();\n"
		);
	});

	it("prefix 为空时不留前导空格", () => {
		const text = "const user = 1;\n";
		const plan = planEdits(snap(text), js, "", [caretIn(text, "user")], "insert");
		expect(apply(text, plan)).toContain("console.log('user:', user);");
	});

	it("已存在完全相同的日志时跳过, 不产生编辑", () => {
		const text = "const user = 1;\nconsole.log('[D] user:', user); // ect:v1\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "user")], "insert");
		expect(plan.edits).toEqual([]);
		expect(plan.firstReason).toBeNull();
	});

	it("无块体的 if 头安全拒绝: 不产生任何编辑", () => {
		const text = "if (ready)\n  work();\nelse\n  other();\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "ready")], "insert");
		expect(plan.edits).toEqual([]);
		expect(plan.firstReason).toBe("unbalanced-syntax");
		expect(apply(text, plan)).toBe(text);
	});

	it("开闭压在一行的函数体安全拒绝: 不产生任何编辑", () => {
		const text = "function f(value) { return value; }\nnext();\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "value")], "insert");
		expect(plan.edits).toEqual([]);
		expect(plan.firstReason).toBe("unbalanced-syntax");
		expect(apply(text, plan)).toBe(text);
	});

	it("含 $ 的标识符完整取词, 生成的日志可执行", () => {
		const text = "const $value = 1;\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "value")], "insert");
		expect(plan.edits).toHaveLength(1);
		const out = apply(text, plan);
		expect(out).toContain("console.log('[D] $value:', $value);");
	});

	it("前面一行的正则字面量不会让后面的光标被判成字符串", () => {
		const text = "const regex = /'/;\nconst value = 1;\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "value")], "insert");
		expect(plan.edits).toHaveLength(1);
		expect(plan.firstReason).toBeNull();
	});

	it.each(["count++", "count--", "/x/"])("%s 后的除法不吞掉闭括号", operand => {
		const text = `const ratio = (${operand} / total);\nconst value = 1;\n`;
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "value")], "insert");
		expect(plan.firstReason).toBeNull();
		expect(apply(text, plan)).toBe(`${text}console.log('[D] value:', value); // ect:v1\n`);
	});

	it("多个光标复用全文状态和定界符配对, 不逐个读取全文", () => {
		const text = Array.from({ length: 500 }, (_, i) => `const value${i} = call(${i});`).join(
			"\n"
		);
		const snapshot = snap(text);
		let reads = 0;
		const counted = {
			...snapshot,
			lineAt: (index: number) => {
				reads++;
				return snapshot.lineAt(index);
			},
		};
		const selections = Array.from({ length: 50 }, (_, i) => caretIn(text, `value${i * 10}`));
		const plan = planEdits(counted, js, PREFIX, selections, "insert");
		expect(plan.firstReason).toBeNull();
		expect(plan.edits).toHaveLength(selections.length);
		expect(reads).toBeLessThan(snapshot.lineCount * 3 + selections.length * 20);
	});

	it("下一行的日志内容不同时仍然插入", () => {
		const text = "const user = 1;\nconsole.log('[D] other:', other); // ect:v1\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "user")], "insert");
		expect(plan.edits).toHaveLength(1);
	});

	it("多个选区落在同一锚点时只插一条", () => {
		const text = "const user = 1;\n";
		const selections = [caretIn(text, "us"), caretIn(text, "user")];
		const plan = planEdits(snap(text), js, PREFIX, selections, "insert");
		expect(plan.edits).toHaveLength(1);
	});

	it("多个选区分别落在不同锚点时各插一条", () => {
		const text = "const a = 1;\nconst b = 2;\n";
		const plan = planEdits(
			snap(text),
			js,
			PREFIX,
			[caretIn(text, "const a"), caretIn(text, "const b")],
			"insert"
		);
		expect(plan.edits).toHaveLength(2);
		expect(apply(text, plan)).toBe(
			"const a = 1;\nconsole.log('[D] a:', a); // ect:v1\n" +
				"const b = 2;\nconsole.log('[D] b:', b); // ect:v1\n"
		);
	});

	it("解析失败时记录首个原因且不产生编辑", () => {
		const text = "// const user = 1;\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "user")], "insert");
		expect(plan.edits).toEqual([]);
		expect(plan.firstReason).toBe("cursor-in-comment");
	});

	it("不能容纳语句的块头把日志插到该语句之前", () => {
		// switch 的 case block 只能放 case, 插进去是语法错误; 判别式在进入 switch 之前就已求值。
		const text = "switch (kind) {\n  case 1:\n    run();\n}\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "kind")], "insert");
		expect(apply(text, plan)).toBe(
			"console.log('[D] kind:', kind); // ect:v1\nswitch (kind) {\n  case 1:\n    run();\n}\n"
		);
	});

	it("插到语句之前的日志同样是幂等的", () => {
		const text = "switch (kind) {\n  case 1:\n    run();\n}\n";
		const once = apply(
			text,
			planEdits(snap(text), js, PREFIX, [caretIn(text, "kind")], "insert")
		);
		const twice = apply(
			once,
			planEdits(snap(once), js, PREFIX, [caretIn(once, "switch (kind")], "insert")
		);
		expect(twice).toBe(once);
	});

	it("插到语句之前的日志能被 toggle 删掉", () => {
		const text = "switch (kind) {\n  case 1:\n    run();\n}\n";
		const once = apply(
			text,
			planEdits(snap(text), js, PREFIX, [caretIn(text, "kind")], "insert")
		);
		const plan = planEdits(snap(once), js, PREFIX, [caretIn(once, "switch (kind")], "toggle");
		expect(apply(once, plan)).toBe(text);
	});

	it("缩进跟随被插入语句所在行", () => {
		const text = "run();\n  switch (kind) {\n    case 1:\n      go();\n  }\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "kind")], "insert");
		expect(apply(text, plan)).toContain(
			"\n  console.log('[D] kind:', kind); // ect:v1\n  switch"
		);
	});

	it("使用文档的 eol 作为新行的换行符", () => {
		const text = "const user = 1;\r\n";
		const plan = planEdits(
			snap(text, "typescript", "\r\n"),
			js,
			PREFIX,
			[caretIn(text, "user")],
			"insert"
		);
		expect(plan.edits[0]).toMatchObject({ kind: "insert" });
		expect(plan.edits[0]).toHaveProperty("text", expect.stringContaining("\r\n"));
	});
});

describe("planEdits toggle", () => {
	it("光标在日志行上直接删掉该行", () => {
		const text = "const user = 1;\nconsole.log('[D] user:', user); // ect:v1\nnext();\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "'[D] user")], "toggle");
		expect(apply(text, plan)).toBe("const user = 1;\nnext();\n");
	});

	it("锚点下一行是日志时删掉它", () => {
		const text = "const user = 1;\nconsole.log('[D] user:', user); // ect:v1\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "const user")], "toggle");
		expect(apply(text, plan)).toBe("const user = 1;\n");
	});

	it("下一行不是日志时插入", () => {
		const text = "const user = 1;\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "user")], "toggle");
		expect(apply(text, plan)).toBe(
			"const user = 1;\nconsole.log('[D] user:', user); // ect:v1\n"
		);
	});

	it("内容不同的日志也被删除 (toggle 只看标记, 不比内容)", () => {
		const text = "const user = 1;\nconsole.log('OLD user:', user); // ect:v1\n";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "const user")], "toggle");
		expect(apply(text, plan)).toBe("const user = 1;\n");
	});

	it("删除末行日志时吃掉它前面的换行符, 不留空行", () => {
		const text = "const user = 1;\nconsole.log('[D] user:', user); // ect:v1";
		const plan = planEdits(snap(text), js, PREFIX, [caretIn(text, "const user")], "toggle");
		expect(apply(text, plan)).toBe("const user = 1;");
	});

	it("同一行被多个选区命中时只删一次", () => {
		const text = "const a = 1;\nconsole.log('[D] a:', a); // ect:v1\n";
		const logLine = text.indexOf("console.log");
		const selections = [
			{ anchor: logLine, active: logLine },
			{ anchor: logLine + 3, active: logLine + 3 },
		];
		const plan = planEdits(snap(text), js, PREFIX, selections, "toggle");
		expect(plan.edits).toHaveLength(1);
	});
});

describe("planToggleAllLogs", () => {
	const text =
		"const a = 1;\n" +
		"console.log('[D] a:', a); // ect:v1\n" +
		"const b = 2;\n" +
		"  console.log('[D] b:', b); // ect:v1\n";

	it("全部未注释时一次性注释掉全部, 缩进不变", () => {
		const plan = planToggleAllLogs(snap(text), js);
		expect(apply(text, plan)).toBe(
			"const a = 1;\n" +
				"// console.log('[D] a:', a); // ect:v1\n" +
				"const b = 2;\n" +
				"  // console.log('[D] b:', b); // ect:v1\n"
		);
	});

	it("全部已注释时全部恢复", () => {
		const commented = apply(text, planToggleAllLogs(snap(text), js));
		expect(apply(commented, planToggleAllLogs(snap(commented), js))).toBe(text);
	});

	it("混合状态一次收敛为全部注释", () => {
		const mixed =
			"const a = 1;\n" +
			"// console.log('[D] a:', a); // ect:v1\n" +
			"const b = 2;\n" +
			"console.log('[D] b:', b); // ect:v1\n";
		const plan = planToggleAllLogs(snap(mixed), js);
		expect(plan.edits).toHaveLength(1);
		expect(apply(mixed, plan)).toBe(
			"const a = 1;\n" +
				"// console.log('[D] a:', a); // ect:v1\n" +
				"const b = 2;\n" +
				"// console.log('[D] b:', b); // ect:v1\n"
		);
	});

	it("恢复时注释符后至多吃掉一个空格", () => {
		const noSpace = "const a = 1;\n//console.log('[D] a:', a); // ect:v1\n";
		expect(apply(noSpace, planToggleAllLogs(snap(noSpace), js))).toBe(
			"const a = 1;\nconsole.log('[D] a:', a); // ect:v1\n"
		);
	});

	it("文件里没有受管日志时报 no-managed-logs", () => {
		const plan = planToggleAllLogs(snap("const a = 1;\nconsole.log(a);\n"), js);
		expect(plan.edits).toEqual([]);
		expect(plan.firstReason).toBe("no-managed-logs");
	});

	it("注释符跟随语言 (Python 用 #)", () => {
		const py = "value = 1\nprint('[D] value:', value) # ect:v1\n";
		expect(apply(py, planToggleAllLogs(snap(py, "python"), pythonAdapter))).toBe(
			"value = 1\n# print('[D] value:', value) # ect:v1\n"
		);
	});

	it("行尾标记在注释后仍然完整, 之后仍能被单条 toggle 识别", () => {
		const commented = apply(text, planToggleAllLogs(snap(text), js));
		const plan = planEdits(
			snap(commented),
			js,
			PREFIX,
			[caretIn(commented, "const a")],
			"toggle"
		);
		expect(plan.edits).toHaveLength(1);
		expect(plan.edits[0]).toMatchObject({ kind: "delete" });
	});
});
