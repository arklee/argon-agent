import { StringDecoder } from "node:string_decoder";

// Hold only the unfinished line until newline or a reader needs the prompt.
// Escape state and incomplete UTF-8 survive reads as well as chunk boundaries.
export class TerminalText {
	private decoder = new StringDecoder("utf8");
	private state: "text" | "esc" | "intermediate" | "csi" | "string" | "osc" | "st" = "text";
	private line = "";
	private cr = false;
	constructor(
		private emit: (chunk: Buffer) => void,
		private limit = 1024 * 1024,
	) {}
	append(chunk: Buffer) {
		this.parse(this.decoder.write(chunk));
	}
	flush(done: boolean) {
		if (done) this.parse(this.decoder.end());
		if (this.line) this.emit(Buffer.from(this.line));
		this.line = "";
	}
	private parse(data: string) {
		let output = "";
		for (const ch of data) {
			if (this.state === "string" || this.state === "osc" || this.state === "st") {
				if (ch === "\x9c" || (this.state === "osc" && ch === "\x07") || (this.state === "st" && ch === "\\"))
					this.state = "text";
				else if (ch === "\x1b") this.state = "st";
				else if (this.state === "st") this.state = "string";
				continue;
			}
			if (ch === "\x1b") {
				this.state = "esc";
				continue;
			}
			if (this.state === "esc" || this.state === "intermediate") {
				if (this.state === "esc" && ch === "[") this.state = "csi";
				else if (this.state === "esc" && ch === "]") this.state = "osc";
				else if (this.state === "esc" && "PX^_".includes(ch)) this.state = "string";
				else this.state = ch >= " " && ch <= "/" ? "intermediate" : "text";
				continue;
			}
			if (this.state === "csi") {
				if (ch >= "@" && ch <= "~") this.state = "text";
				continue;
			}
			if (ch === "\x9b") {
				this.state = "csi";
				continue;
			}
			if (ch === "\x9d") {
				this.state = "osc";
				continue;
			}
			if (ch === "\n") {
				output += `${this.line}\n`;
				this.line = "";
				this.cr = false;
				continue;
			}
			if (ch === "\r") {
				this.cr = true;
				continue;
			}
			if (this.cr) {
				this.line = "";
				this.cr = false;
			}
			this.line += ch;
			if (this.line.length > 2 * this.limit) this.line = this.line.slice(-this.limit - 1);
		}
		if (output) this.emit(Buffer.from(output));
	}
}
