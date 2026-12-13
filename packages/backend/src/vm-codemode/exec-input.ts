// pi maps grammar input to the one required string property (`code`). Other providers
// receive the unchanged object schema, including both optional budget fields.
export const EXEC_GRAMMAR = String.raw`start: options_source | plain_source
options_source: OPTIONS_LINE NEWLINE SOURCE
plain_source: SOURCE
OPTIONS_LINE: /[ \t]*\/\/ @exec:[^\r\n]*/
NEWLINE: /\r?\n/
SOURCE: /[\s\S]+/`;

export const MAX_EXEC_YIELD_MS = 120_000;
export const MAX_WAIT_YIELD_MS = 1_800_000;
export const MAX_OUTPUT_TOKENS = 100_000;

export function checkBudget(field: string, value: unknown, maximum: number): asserts value is number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > maximum) {
		throw new Error(`${field} must be an integer from 0 to ${maximum}`);
	}
}

interface ExecInput {
	code: string;
	yield_time_ms?: number;
	max_output_tokens?: number;
}

export function parseExecInput(input: ExecInput): ExecInput {
	if (input.yield_time_ms !== undefined) checkBudget("exec: yield_time_ms", input.yield_time_ms, MAX_EXEC_YIELD_MS);
	if (input.max_output_tokens !== undefined)
		checkBudget("exec: max_output_tokens", input.max_output_tokens, MAX_OUTPUT_TOKENS);
	const header = /^[ \t]*\/\/ @exec:([^\r\n]*)(?:\r?\n|$)/.exec(input.code);
	if (!header) return input;
	let options: unknown;
	try {
		options = JSON.parse(header[1]!);
	} catch {
		throw new Error("@exec: expected a JSON object");
	}
	if (!options || typeof options !== "object" || Array.isArray(options)) {
		throw new Error("@exec: expected a JSON object");
	}
	const result = { ...input, code: input.code.slice(header[0].length) };
	if (!result.code.trim()) throw new Error("@exec: expected JavaScript after the options line");
	for (const [key, value] of Object.entries(options)) {
		if (key !== "yield_time_ms" && key !== "max_output_tokens") throw new Error(`@exec: unsupported field ${key}`);
		checkBudget(`@exec: ${key}`, value, key === "yield_time_ms" ? MAX_EXEC_YIELD_MS : MAX_OUTPUT_TOKENS);
		if (input[key] !== undefined) throw new Error(`@exec: duplicate field ${key}`);
		result[key] = value;
	}
	return result;
}
