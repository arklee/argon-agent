import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ParsedSshHostPreview } from "@argon/shared";
import { readSshHosts } from "./ssh.ts";

export class SshSpecError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SshSpecError";
	}
}

export interface ParsedSshSpec {
	alias: string;
	defaultAlias: string;
	hostname: string;
	user?: string;
	port?: number;
	identityFile?: string;
	proxyJump?: string;
}

const VALID_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function hasControlOrLineBreak(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 32 || code === 127) return true;
	}
	return false;
}

/** Pure lexical tokenizer (never invokes a shell). Rejects unclosed quotes. */
export function tokenizeCommand(input: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let quote: "'" | '"' | null = null;
	let escaped = false;
	for (const char of input.trim()) {
		if (escaped) {
			current += char;
			escaped = false;
			inToken = true;
			continue;
		}
		if (char === "\\" && quote !== "'") {
			escaped = true;
			inToken = true;
			continue;
		}
		if (quote) {
			if (char === quote) quote = null;
			else current += char;
			inToken = true;
			continue;
		}
		if (char === "'" || char === '"') {
			quote = char;
			inToken = true;
			continue;
		}
		if (/\s/.test(char)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			continue;
		}
		current += char;
		inToken = true;
	}
	if (escaped || quote) throw new SshSpecError("Unclosed quote in SSH command");
	if (inToken) tokens.push(current);
	return tokens;
}

function parsePortNumber(raw: string): number {
	if (!/^\d+$/.test(raw)) throw new SshSpecError(`Invalid SSH port: ${raw}`);
	const port = Number(raw);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new SshSpecError(`SSH port out of range (1–65535): ${raw}`);
	}
	return port;
}

function parseDestination(raw: string): { user?: string; hostname: string; port?: number } {
	let target = raw.trim();
	if (!target) throw new SshSpecError("Enter an SSH host or command");
	if (target.startsWith("ssh://")) {
		let parsed: URL;
		try {
			parsed = new URL(target);
		} catch {
			throw new SshSpecError("Invalid ssh:// URL");
		}
		if (parsed.pathname && parsed.pathname !== "/") {
			throw new SshSpecError("Unexpected path in ssh:// URL");
		}
		const hostname =
			parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]") ? parsed.hostname.slice(1, -1) : parsed.hostname;
		if (!hostname) throw new SshSpecError("Missing SSH hostname");
		return {
			hostname,
			...(parsed.username ? { user: decodeURIComponent(parsed.username) } : {}),
			...(parsed.port ? { port: parsePortNumber(parsed.port) } : {}),
		};
	}

	let user: string | undefined;
	const at = target.lastIndexOf("@");
	if (at === 0) throw new SshSpecError("Invalid SSH username before '@'");
	if (at > 0) {
		user = target.slice(0, at);
		target = target.slice(at + 1);
	}
	if (!target) throw new SshSpecError("Missing SSH hostname");

	let hostname = target;
	let port: number | undefined;
	if (target.startsWith("[")) {
		const close = target.indexOf("]");
		if (close <= 1) throw new SshSpecError("Invalid IPv6 SSH host");
		hostname = target.slice(1, close);
		const rest = target.slice(close + 1);
		if (rest) {
			if (!rest.startsWith(":")) throw new SshSpecError("Invalid characters after IPv6 address");
			port = parsePortNumber(rest.slice(1));
		}
	} else {
		const firstColon = target.indexOf(":");
		const lastColon = target.lastIndexOf(":");
		if (firstColon > 0 && firstColon === lastColon) {
			// Single colon is `host:port` (bare IPv6 always has at least two colons).
			hostname = target.slice(0, firstColon);
			port = parsePortNumber(target.slice(firstColon + 1));
		}
	}
	return { hostname, ...(user ? { user } : {}), ...(port !== undefined ? { port } : {}) };
}

export function deriveDefaultAlias(hostname: string, port?: number): string {
	let base = hostname.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	if (!base) base = "ssh-host";
	if (!/^[A-Za-z0-9]/.test(base)) base = `host-${base}`;
	return port && port !== 22 ? `${base}-${port}` : base;
}

function validateSafeField(name: string, value: string, allowSpaces = false): void {
	if (!value || hasControlOrLineBreak(value) || (!allowSpaces && /\s/.test(value))) {
		throw new SshSpecError(`Invalid ${name}`);
	}
	if (value.startsWith("-") && name !== "IdentityFile") {
		throw new SshSpecError(`Invalid ${name}: must not start with '-'`);
	}
	if (value.includes('"')) {
		throw new SshSpecError(`Invalid ${name}: double quotes are not allowed`);
	}
}

/**
 * Parse a user-supplied SSH host shorthand or `ssh ...` command using a strict flag allowlist
 * (`-p`, `-l`, `-i`, `-J` only). Rejects `-o`, `-F`, forwarding flags, and remote commands.
 */
export function parseSshSpec(spec: string, customAlias?: string): ParsedSshSpec {
	if (hasControlOrLineBreak(spec)) throw new SshSpecError("SSH input must be a single line");
	const tokens = tokenizeCommand(spec);
	if (tokens.length === 0) throw new SshSpecError("Enter an SSH host or command");

	let index = tokens[0] === "ssh" ? 1 : 0;
	let flagPort: number | undefined;
	let flagUser: string | undefined;
	let identityFile: string | undefined;
	let proxyJump: string | undefined;
	let destinationToken: string | undefined;

	while (index < tokens.length) {
		const token = tokens[index]!;
		if (token === "--") {
			throw new SshSpecError("Unsupported SSH option: --");
		}
		if (token.startsWith("-") && token.length > 1) {
			const flag = token.slice(0, 2);
			const inline = token.slice(2);
			const nextValue = () => {
				if (inline) return inline;
				index++;
				const next = tokens[index];
				if (!next) throw new SshSpecError(`Missing value for ${flag}`);
				return next;
			};
			if (flag === "-p") {
				flagPort = parsePortNumber(nextValue());
			} else if (flag === "-l") {
				flagUser = nextValue();
			} else if (flag === "-i") {
				identityFile = nextValue();
			} else if (flag === "-J") {
				proxyJump = nextValue();
			} else {
				const shown = token.startsWith("-o") ? "-o" : token.split("=")[0]!;
				throw new SshSpecError(
					`Unsupported SSH option: ${shown} (only -p, -l, -i, and -J are supported here; add advanced options in ~/.ssh/config)`,
				);
			}
			index++;
			continue;
		}
		if (destinationToken !== undefined) {
			throw new SshSpecError("Unexpected extra arguments (enter only the SSH host, without a remote command)");
		}
		destinationToken = token;
		index++;
	}

	if (!destinationToken) throw new SshSpecError("Missing SSH host");
	const dest = parseDestination(destinationToken);
	const hostname = dest.hostname;
	const user = dest.user ?? flagUser;
	const port = dest.port ?? flagPort;

	validateSafeField("hostname", hostname);
	if (user !== undefined) validateSafeField("username", user);
	if (proxyJump !== undefined) validateSafeField("ProxyJump", proxyJump);
	if (identityFile !== undefined) validateSafeField("IdentityFile", identityFile, true);

	const defaultAlias = deriveDefaultAlias(hostname, port);
	const trimmedAlias = customAlias?.trim();
	const alias = trimmedAlias || defaultAlias;
	if (!VALID_ALIAS.test(alias)) {
		throw new SshSpecError(
			"Alias may only contain letters, digits, '.', '_', and '-', and must start with a letter or digit",
		);
	}

	return {
		alias,
		defaultAlias,
		hostname,
		...(user ? { user } : {}),
		...(port !== undefined ? { port } : {}),
		...(identityFile ? { identityFile } : {}),
		...(proxyJump ? { proxyJump } : {}),
	};
}

export async function previewSshHost(
	configPath: string,
	spec: string,
	customAlias?: string,
	existingConnectionAliases: ReadonlySet<string> = new Set(),
): Promise<ParsedSshHostPreview> {
	const parsed = parseSshSpec(spec, customAlias);
	const hosts = await readSshHosts(configPath, dirname(configPath));
	const byAlias = new Map(hosts.map((h) => [h.alias, h]));
	const existing = byAlias.get(parsed.alias);
	let conflict: ParsedSshHostPreview["conflict"];
	let suggestedAlias: string | undefined;
	if (existing) {
		const existingHost = existing.hostname ?? existing.alias;
		const existingPort = existing.port ?? 22;
		const nextPort = parsed.port ?? 22;
		const sameUser = (existing.user ?? "") === (parsed.user ?? "");
		if (existingHost === parsed.hostname && existingPort === nextPort && sameUser) {
			conflict = "same_target";
		} else {
			conflict = "different_target";
			let suffix = 2;
			while (byAlias.has(`${parsed.alias}-${suffix}`) || existingConnectionAliases.has(`${parsed.alias}-${suffix}`)) {
				suffix++;
			}
			suggestedAlias = `${parsed.alias}-${suffix}`;
		}
	}
	return {
		...parsed,
		...(conflict ? { conflict } : {}),
		...(suggestedAlias ? { suggestedAlias } : {}),
		...(existingConnectionAliases.has(parsed.alias) ? { alreadyAdded: true } : {}),
	};
}

function formatConfigValue(value: string): string {
	return /\s/.test(value) ? `"${value}"` : value;
}

export function formatHostBlock(entry: {
	alias: string;
	hostname: string;
	user?: string;
	port?: number;
	identityFile?: string;
	proxyJump?: string;
}): string {
	const lines = ["# Added by Argon", `Host ${entry.alias}`, `  HostName ${entry.hostname}`];
	if (entry.user) lines.push(`  User ${entry.user}`);
	if (entry.port !== undefined) lines.push(`  Port ${entry.port}`);
	if (entry.identityFile) lines.push(`  IdentityFile ${formatConfigValue(entry.identityFile)}`);
	if (entry.proxyJump) lines.push(`  ProxyJump ${entry.proxyJump}`);
	return `${lines.join("\n")}\n`;
}

function tokenizeConfigWords(line: string): string[] {
	const words: string[] = [];
	let current = "";
	let quote = "";
	let escaped = false;
	for (const char of line) {
		if (escaped) {
			current += char;
			escaped = false;
		} else if (char === "\\") escaped = true;
		else if (quote) {
			if (char === quote) quote = "";
			else current += char;
		} else if (char === '"' || char === "'") quote = char;
		else if (char === "#") break;
		else if (/\s|=/.test(char)) {
			if (current) words.push(current);
			current = "";
		} else current += char;
	}
	if (current) words.push(current);
	return words;
}

interface ConfigSection {
	startLine: number;
	endLine: number;
	kind: "preamble" | "host" | "match";
	patterns: string[];
}

function splitConfigSections(lines: string[]): ConfigSection[] {
	const sections: ConfigSection[] = [];
	let current: ConfigSection = { startLine: 0, endLine: 0, kind: "preamble", patterns: [] };
	for (let i = 0; i < lines.length; i++) {
		const [raw, ...rest] = tokenizeConfigWords(lines[i]!);
		const key = raw?.toLowerCase();
		if (key === "host" || key === "match") {
			// Attach an immediately preceding `# Added by Argon` comment to its Host block.
			let blockStart = i;
			if (key === "host" && i > current.startLine && lines[i - 1]?.trim() === "# Added by Argon") {
				blockStart = i - 1;
			}
			current.endLine = blockStart;
			if (current.endLine > current.startLine) sections.push(current);
			current = {
				startLine: blockStart,
				endLine: i + 1,
				kind: key,
				patterns: key === "host" ? rest : [],
			};
		} else {
			current.endLine = i + 1;
		}
	}
	current.endLine = lines.length;
	if (current.endLine > current.startLine) sections.push(current);
	return sections;
}

function findInsertLine(lines: string[], sections: ConfigSection[]): number {
	for (const section of sections) {
		if (section.kind === "match") return section.startLine;
		if (section.kind === "host" && section.patterns.some((p) => /[*?!]/.test(p))) {
			return section.startLine;
		}
	}
	return lines.length;
}

async function resolveWritableConfigPath(configPath: string): Promise<{
	targetPath: string;
	existed: boolean;
	originalContent?: string;
	mode: number;
}> {
	let targetPath = configPath;
	try {
		const info = await lstat(configPath);
		if (info.isSymbolicLink()) {
			targetPath = await realpath(configPath);
		}
		const targetStat = await lstat(targetPath);
		const originalContent = await readFile(targetPath, "utf8");
		return {
			targetPath,
			existed: true,
			originalContent,
			mode: targetStat.mode & 0o777 || 0o600,
		};
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
		return { targetPath, existed: false, mode: 0o600 };
	}
}

async function atomicWriteFile(path: string, content: string, mode: number): Promise<void> {
	await mkdir(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, content, { mode, flag: "wx" });
		await chmod(temp, mode);
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

async function writeAndValidate(
	state: Awaited<ReturnType<typeof resolveWritableConfigPath>>,
	nextContent: string,
	validate: () => Promise<void>,
): Promise<void> {
	await atomicWriteFile(state.targetPath, nextContent, state.mode);
	try {
		await validate();
	} catch (error) {
		if (state.existed && state.originalContent !== undefined) {
			await atomicWriteFile(state.targetPath, state.originalContent, state.mode);
		} else {
			await rm(state.targetPath, { force: true });
		}
		throw error;
	}
}

/**
 * Insert or update a Host block in `~/.ssh/config` (before any wildcard `Host *` or `Match` block so
 * OpenSSH first-match-wins honors every directive), then run `validate(alias)` (`ssh -G`) and roll back on error.
 */
export async function upsertSshHostConfig(
	configPath: string,
	entry: ParsedSshSpec,
	options: {
		overwriteExisting?: boolean;
		validate: (alias: string) => Promise<void>;
	},
): Promise<{ wrote: boolean }> {
	const preview = await previewSshHost(configPath, formatPreviewSpec(entry), entry.alias);
	if (preview.conflict === "same_target" && !entry.identityFile && !entry.proxyJump) {
		await options.validate(entry.alias);
		return { wrote: false };
	}
	if (preview.conflict === "different_target" && !options.overwriteExisting) {
		throw new SshSpecError(`SSH alias "${entry.alias}" already exists with a different target`);
	}

	const state = await resolveWritableConfigPath(configPath);
	const raw = state.originalContent ?? "";
	const rawLines = raw ? raw.replace(/\r\n/g, "\n").split("\n") : [];
	// Remove trailing empty element produced by trailing newline for clean line splicing.
	if (rawLines.length > 0 && rawLines.at(-1) === "") rawLines.pop();

	const sameTarget = preview.conflict === "same_target";
	const block = sameTarget
		? [
				"# Added by Argon",
				`Host ${entry.alias}`,
				...(entry.identityFile ? [`  IdentityFile ${formatConfigValue(entry.identityFile)}`] : []),
				...(entry.proxyJump ? [`  ProxyJump ${entry.proxyJump}`] : []),
			]
		: formatHostBlock(entry).trimEnd().split("\n");
	const sections = splitConfigSections(rawLines);

	// When overwriting, remove exact single-alias Host blocks or strip `alias` from multi-alias Host headers.
	let lines = [...rawLines];
	if (options.overwriteExisting && !sameTarget) {
		const nextLines: string[] = [];
		for (const section of sections) {
			if (section.kind === "host" && section.patterns.includes(entry.alias)) {
				const remaining = section.patterns.filter((p) => p !== entry.alias);
				if (remaining.length === 0) {
					// Also trim one blank separator line following the removed block if present.
					continue;
				}
				const sectionLines = lines.slice(section.startLine, section.endLine);
				const hostIdx = sectionLines.findIndex((l) => tokenizeConfigWords(l)[0]?.toLowerCase() === "host");
				if (hostIdx >= 0) {
					sectionLines[hostIdx] = `Host ${remaining.join(" ")}`;
				}
				nextLines.push(...sectionLines);
				continue;
			}
			nextLines.push(...lines.slice(section.startLine, section.endLine));
		}
		lines = nextLines;
	}

	const updatedSections = splitConfigSections(lines);
	const defaultInsertAt = findInsertLine(lines, updatedSections);
	const matchingHost = sameTarget
		? updatedSections.find((section) => section.kind === "host" && section.patterns.includes(entry.alias))
		: undefined;
	const insertAt = Math.min(defaultInsertAt, matchingHost?.startLine ?? defaultInsertAt);
	const before = lines.slice(0, insertAt);
	const after = lines.slice(insertAt);
	while (before.length > 0 && before.at(-1)?.trim() === "") before.pop();
	while (after.length > 0 && after[0]?.trim() === "") after.shift();

	const combined: string[] = [];
	if (before.length > 0) combined.push(...before, "");
	combined.push(...block);
	if (after.length > 0) combined.push("", ...after);

	await writeAndValidate(state, `${combined.join("\n")}\n`, () => options.validate(entry.alias));
	return { wrote: true };
}

function formatPreviewSpec(entry: ParsedSshSpec): string {
	const args: string[] = ["ssh"];
	if (entry.port && entry.port !== 22) args.push("-p", String(entry.port));
	if (entry.identityFile)
		args.push("-i", /\s/.test(entry.identityFile) ? `"${entry.identityFile}"` : entry.identityFile);
	if (entry.proxyJump) args.push("-J", entry.proxyJump);
	args.push(
		`${entry.user ? `${entry.user}@` : ""}${entry.hostname.includes(":") ? `[${entry.hostname}]` : entry.hostname}`,
	);
	return args.join(" ");
}

/**
 * Ensure `IdentityFile <keyPath>` is configured for `alias` after Argon installs its dedicated SSH key.
 * Updates an existing single-alias `Host <alias>` block in place, or prepends a minimal `Host <alias>`
 * block before wildcard/Match sections so OpenSSH merges it with existing Included definitions.
 */
export async function ensureIdentityFileInConfig(
	configPath: string,
	alias: string,
	identityFile: string,
	validate: (alias: string) => Promise<void>,
): Promise<void> {
	if (!VALID_ALIAS.test(alias)) throw new SshSpecError("Invalid SSH alias");
	validateSafeField("IdentityFile", identityFile, true);
	const formatted = `  IdentityFile ${formatConfigValue(identityFile)}`;

	const state = await resolveWritableConfigPath(configPath);
	const raw = state.originalContent ?? "";
	const lines = raw ? raw.replace(/\r\n/g, "\n").split("\n") : [];
	if (lines.length > 0 && lines.at(-1) === "") lines.pop();

	const sections = splitConfigSections(lines);
	const exact = sections.find((s) => s.kind === "host" && s.patterns.length === 1 && s.patterns[0] === alias);
	if (exact) {
		const slice = lines.slice(exact.startLine, exact.endLine);
		const alreadyHas = slice.some((line) => {
			const [key, val] = tokenizeConfigWords(line);
			return key?.toLowerCase() === "identityfile" && val === identityFile;
		});
		if (alreadyHas) return;
		let insertOffset = exact.endLine;
		while (insertOffset > exact.startLine && lines[insertOffset - 1]?.trim() === "") {
			insertOffset--;
		}
		const next = [...lines.slice(0, insertOffset), formatted, ...lines.slice(insertOffset)];
		await writeAndValidate(state, `${next.join("\n")}\n`, () => validate(alias));
		return;
	}

	const insertAt = findInsertLine(lines, sections);
	const before = lines.slice(0, insertAt);
	const after = lines.slice(insertAt);
	while (before.length > 0 && before.at(-1)?.trim() === "") before.pop();
	while (after.length > 0 && after[0]?.trim() === "") after.shift();
	const combined: string[] = [];
	if (before.length > 0) combined.push(...before, "");
	combined.push("# Added by Argon", `Host ${alias}`, formatted);
	if (after.length > 0) combined.push("", ...after);
	await writeAndValidate(state, `${combined.join("\n")}\n`, () => validate(alias));
}
