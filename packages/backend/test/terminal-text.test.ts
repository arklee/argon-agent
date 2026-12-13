import { expect, it } from "vitest";
import { TerminalText } from "../src/terminal-text.ts";

it.each([
	["\x1b[1;32m绿🙂\x1b[0m\r\n", "绿🙂\n"],
	["0%\r50%\r100%\r\nnext\rshort", "100%\nshort"],
	["a\x1b]0;title\x07b\x1b]8;;url\x1b\\link\x1b]8;;\x1b\\", "ablink"],
	["\x1b(Ba\x1b7\x1bPignored\x1b\\b", "ab"],
])("normalizes terminal data across byte boundaries %j", (input, expected) => {
	const bytes = Buffer.from(input);
	for (let split = 0; split <= bytes.length; split++) {
		let text = "";
		const stream = new TerminalText((chunk) => {
			text += chunk.toString();
		});
		stream.append(bytes.subarray(0, split));
		stream.append(bytes.subarray(split));
		stream.flush(true);
		expect(text).toBe(expected);
	}
});
