import { stripTypeScriptTypes } from "node:module";
import { parse } from "acorn";
import type { VmStateMode } from "./types.ts";

export interface TransformOptions {
	stripTypes: boolean;
	stateMode: VmStateMode;
	allowTopLevelReturn: boolean;
	existingBindings: readonly string[];
}

export type TransformResult =
	| {
			ok: true;
			code: string;
			declared: Array<{ name: string; kind: string }>;
	  }
	| {
			ok: false;
			error: string;
	  };

interface AstNode {
	type: string;
	start: number;
	end: number;
	kind?: string;
	id?: AstNode | null;
	name?: string;
	left?: AstNode;
	argument?: AstNode;
	elements?: Array<AstNode | null>;
	properties?: AstNode[];
	value?: AstNode;
	declarations?: AstNode[];
	body?: AstNode | AstNode[];
	consequent?: AstNode;
	alternate?: AstNode | null;
	init?: AstNode | null;
	block?: AstNode;
	handler?: AstNode | null;
	finalizer?: AstNode | null;
	cases?: AstNode[];
}

const IDENTIFIER = /^[$_\p{ID_Start}](?:[$_\p{ID_Continue}]|\u200C|\u200D)*$/u;

const RESERVED_IDENTIFIERS = new Set([
	"__state",
	"__publish",
	"__track",
	"__tracked",
	"arguments",
	"await",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"debugger",
	"default",
	"delete",
	"do",
	"else",
	"enum",
	"eval",
	"export",
	"extends",
	"false",
	"finally",
	"for",
	"function",
	"if",
	"implements",
	"import",
	"in",
	"instanceof",
	"interface",
	"let",
	"new",
	"null",
	"package",
	"private",
	"protected",
	"public",
	"return",
	"static",
	"super",
	"switch",
	"this",
	"throw",
	"true",
	"try",
	"typeof",
	"var",
	"void",
	"while",
	"with",
	"yield",
]);

function extractPatternNames(pattern: AstNode | null | undefined, out: string[]): void {
	if (!pattern) return;
	switch (pattern.type) {
		case "Identifier":
			if (pattern.name) out.push(pattern.name);
			break;
		case "ObjectPattern":
			for (const prop of pattern.properties ?? []) {
				if (prop.type === "Property") extractPatternNames(prop.value, out);
				else if (prop.type === "RestElement") extractPatternNames(prop.argument, out);
			}
			break;
		case "ArrayPattern":
			for (const elem of pattern.elements ?? []) {
				if (elem) extractPatternNames(elem, out);
			}
			break;
		case "AssignmentPattern":
			extractPatternNames(pattern.left, out);
			break;
		case "RestElement":
			extractPatternNames(pattern.argument, out);
			break;
	}
}

/** Collect `var` declarations hoisted to the enclosing function scope (skipping nested functions/classes). */
function collectNestedVars(node: AstNode | null | undefined, out: string[]): void {
	if (!node) return;
	if (
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression" ||
		node.type === "ClassDeclaration" ||
		node.type === "ClassExpression"
	) {
		return;
	}
	if (node.type === "VariableDeclaration" && node.kind === "var") {
		for (const decl of node.declarations ?? []) {
			extractPatternNames(decl.id, out);
		}
		return;
	}
	if (Array.isArray(node.body)) {
		for (const child of node.body) collectNestedVars(child, out);
	} else if (node.body) {
		collectNestedVars(node.body, out);
	}
	if (node.consequent) collectNestedVars(node.consequent, out);
	if (node.alternate) collectNestedVars(node.alternate, out);
	if (node.init && node.init.type === "VariableDeclaration") collectNestedVars(node.init, out);
	if (node.block) collectNestedVars(node.block, out);
	if (node.handler?.body && !Array.isArray(node.handler.body)) collectNestedVars(node.handler.body, out);
	if (node.finalizer) collectNestedVars(node.finalizer, out);
	if (node.cases) {
		for (const c of node.cases) {
			if (Array.isArray(c.consequent)) {
				for (const stmt of c.consequent) collectNestedVars(stmt, out);
			}
		}
	}
}

/**
 * Strip TypeScript types (if requested), validate syntax with Acorn, and transform the cell
 * for either `stateless` or `scoped-repl` execution inside the VM worker.
 */
export function transformCell(source: string, options: TransformOptions): TransformResult {
	let js = source;
	if (options.stripTypes) {
		try {
			if (options.allowTopLevelReturn) {
				const prefix = "async function __argon_cell__() {\n";
				const suffix = "\n}";
				const stripped = stripTypeScriptTypes(`${prefix}${source}${suffix}`, { mode: "strip" });
				js = stripped.slice(prefix.length, stripped.length - suffix.length);
			} else {
				js = stripTypeScriptTypes(source, { mode: "strip" });
			}
		} catch (error) {
			return {
				ok: false,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	}

	let program: AstNode;
	try {
		program = parse(js, {
			ecmaVersion: "latest",
			allowAwaitOutsideFunction: true,
			allowReturnOutsideFunction: options.allowTopLevelReturn,
			sourceType: "script",
		}) as unknown as AstNode;
	} catch (error) {
		return {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		};
	}

	const body = Array.isArray(program.body) ? program.body : [];

	if (options.stateMode === "stateless") {
		return {
			ok: true,
			code: `(async function() {\n${js}\n})`,
			declared: [],
		};
	}

	const declared: Array<{ name: string; kind: string }> = [];
	const declaredSet = new Set<string>();
	const hoistedFunctions: string[] = [];
	const nestedVars: string[] = [];
	const mutableDeclared: Array<{ name: string; kind: string }> = [];
	const splices: Array<{ pos: number; text: string }> = [];

	const addDeclared = (name: string, kind: string) => {
		if (!IDENTIFIER.test(name) || RESERVED_IDENTIFIERS.has(name)) return;
		if (!declaredSet.has(name)) {
			declaredSet.add(name);
			declared.push({ name, kind });
		}
		if (kind === "let" || kind === "var") {
			if (!mutableDeclared.some((d) => d.name === name)) {
				mutableDeclared.push({ name, kind });
			}
		}
	};

	for (const stmt of body) {
		if (stmt.type === "VariableDeclaration") {
			const kind = stmt.kind ?? "let";
			const names: string[] = [];
			for (const decl of stmt.declarations ?? []) {
				extractPatternNames(decl.id, names);
			}
			const validNames = names.filter((n) => IDENTIFIER.test(n) && !RESERVED_IDENTIFIERS.has(n));
			for (const n of validNames) addDeclared(n, kind);
			if (validNames.length > 0) {
				const calls = validNames
					.map((n) =>
						kind === "let"
							? `__track(${JSON.stringify(n)}, "let", () => ${n});`
							: `__publish(${JSON.stringify(n)}, ${JSON.stringify(kind)}, ${n});`,
					)
					.join(" ");
				splices.push({ pos: stmt.end, text: `; ${calls}` });
			}
		} else if (stmt.type === "ClassDeclaration") {
			const name = stmt.id?.name;
			if (name && IDENTIFIER.test(name) && !RESERVED_IDENTIFIERS.has(name)) {
				addDeclared(name, "class");
				splices.push({ pos: stmt.end, text: `; __publish(${JSON.stringify(name)}, "class", ${name});` });
			}
		} else if (stmt.type === "FunctionDeclaration") {
			const name = stmt.id?.name;
			if (name && IDENTIFIER.test(name) && !RESERVED_IDENTIFIERS.has(name)) {
				addDeclared(name, "function");
				hoistedFunctions.push(name);
			}
		} else {
			collectNestedVars(stmt, nestedVars);
		}
	}

	for (const name of nestedVars) {
		addDeclared(name, "var");
	}

	// Apply splices from end to start so offsets remain valid.
	let splicedJs = js;
	splices.sort((a, b) => b.pos - a.pos);
	for (const splice of splices) {
		splicedJs = splicedJs.slice(0, splice.pos) + splice.text + splicedJs.slice(splice.pos);
	}

	const imported = options.existingBindings.filter(
		(name) => IDENTIFIER.test(name) && !RESERVED_IDENTIFIERS.has(name) && !declaredSet.has(name),
	);

	const importDecls = imported.map((name) => `let ${name} = __state[${JSON.stringify(name)}];`).join("\n");
	const hoistedLines = hoistedFunctions
		.map((name) => `__publish(${JSON.stringify(name)}, "function", ${name});`)
		.join("\n");

	const finallyLines: string[] = [];
	for (const name of imported) {
		finallyLines.push(`__publish(${JSON.stringify(name)}, "mutated", ${name});`);
	}
	for (const { name, kind } of mutableDeclared) {
		if (kind === "var") finallyLines.push(`try { __publish(${JSON.stringify(name)}, "var", ${name}); } catch {}`);
	}
	for (const name of nestedVars) {
		if (!mutableDeclared.some((d) => d.name === name)) {
			finallyLines.push(`try { __publish(${JSON.stringify(name)}, "var", ${name}); } catch {}`);
		}
	}

	const code = [
		"(async function(__state, __publish) {",
		"const __tracked = []; const __track = (name, kind, get) => { __tracked.push(() => __publish(name, kind, get())); };",
		importDecls,
		"try {",
		hoistedLines,
		splicedJs,
		"} finally {",
		"for (const publish of __tracked) { try { publish(); } catch {} }",
		finallyLines.join("\n"),
		"}",
		"})",
	]
		.filter(Boolean)
		.join("\n");

	return {
		ok: true,
		code,
		declared,
	};
}
