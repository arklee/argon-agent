import type { SubagentRunItem, SubagentRunStatus, ToolDisplay } from "@argon/shared";

import { patchedPaths } from "./apply-patch.ts";
import { shellCommand } from "./permissions.ts";
import { DEFAULT_AGENT } from "./subagent/agents.ts";

function stringArg(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function numberArg(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readSummary(path: string, offset: number | undefined, limit: number | undefined): string {
	if (offset === undefined && limit === undefined) return path;
	// Use 1-based inclusive ranges. A trailing dash means no limit.
	const start = Math.max(1, offset ?? 1);
	if (!Number.isInteger(start) || (limit !== undefined && (!Number.isInteger(limit) || limit < 1))) {
		// Pi accepts numeric arguments that don't describe a positive whole-line range.
		return `${path} (offset ${offset ?? 1}, limit ${limit ?? "unset"})`;
	}
	return `${path}:${start}-${limit === undefined ? "" : start + (limit - 1)}`;
}

function describeKnownTool(title: string, args: Record<string, unknown>): ToolDisplay | undefined {
	switch (title) {
		case "Agent": {
			const agent = stringArg(args.subagent_type) || DEFAULT_AGENT;
			const description = stringArg(args.description) || "";
			return { kind: "agent", title, agent, description, summary: description };
		}
		case "bash":
		case "powershell":
		case "exec_command": {
			const command = shellCommand(title, args);
			if (command) return { kind: "shell", title, command, summary: command.split(/\r\n?|\n/, 1)[0] };
			break;
		}
		case "web_run": {
			const operations = ["search_query", "image_query", "open", "click", "find"];
			const summary = operations
				.flatMap((op) =>
					Array.isArray(args[op])
						? (args[op] as unknown[]).flatMap((value) => {
								if (!value || typeof value !== "object") return [];
								const item = value as Record<string, unknown>;
								const text = stringArg(item.q) ?? stringArg(item.ref_id);
								return text ? [text] : [];
							})
						: [],
				)
				.join(" · ");
			return { kind: "generic", title, summary: summary.slice(0, 240) };
		}
		case "web_search": {
			const query = stringArg(args.query) ?? "";
			const urls = Array.isArray(args.urls) ? args.urls.filter((u) => typeof u === "string") : [];
			const suffix = urls.length > 0 ? ` (+${urls.length} URLs)` : "";
			return { kind: "generic", title, summary: `${query}${suffix}`.slice(0, 240) };
		}
		case "url_context": {
			const query = stringArg(args.query);
			const urls = Array.isArray(args.urls) ? args.urls.filter((u) => typeof u === "string") : [];
			const summary = query || urls.join(", ");
			return { kind: "generic", title, summary: summary.slice(0, 240) };
		}
		case "codex_imagegen": {
			const prompt = stringArg(args.prompt);
			if (prompt !== undefined)
				return { kind: "generic", title, summary: (prompt.split(/\r\n?|\n/, 1)[0] ?? "").slice(0, 120) };
			break;
		}
		case "browser": {
			const action = stringArg(args.action);
			if (!action) break;
			const parts = [action];
			const url = stringArg(args.url);
			const ref = stringArg(args.ref);
			const targetRef = stringArg(args.targetRef);
			const key = stringArg(args.key);
			const direction = stringArg(args.direction);
			const expression = stringArg(args.expression);
			const index = numberArg(args.index);
			const query = stringArg(args.query);
			const pattern = stringArg(args.pattern);
			const path = stringArg(args.path);
			const toolName = stringArg(args.toolName);
			const scheme = stringArg(args.scheme);
			const width = numberArg(args.width);
			const height = numberArg(args.height);
			if ((action === "navigate" || action === "new_tab") && url) parts.push(url);
			else if (
				(action === "click" ||
					action === "dblclick" ||
					action === "hover" ||
					action === "check" ||
					action === "uncheck" ||
					action === "fill" ||
					action === "type" ||
					action === "highlight" ||
					action === "snapshot" ||
					action === "screenshot" ||
					action === "evaluate") &&
				ref
			) {
				parts.push(ref);
			} else if (action === "drag" && ref && targetRef) parts.push(`${ref} -> ${targetRef}`);
			else if (action === "press" && key) parts.push(ref ? `${key} on ${ref}` : key);
			else if (action === "scroll") parts.push(direction ?? "down");
			else if (action === "resize" && width !== undefined && height !== undefined) parts.push(`${width}x${height}`);
			else if (action === "find" && query) parts.push(query);
			else if (
				(action === "select_tab" || action === "close_tab" || action === "network_detail") &&
				index !== undefined
			) {
				parts.push(`#${index}`);
			} else if ((action === "route" || action === "unroute") && pattern) parts.push(pattern);
			else if (action === "set_color_scheme" && scheme) parts.push(scheme);
			else if ((action === "state_save" || action === "state_load") && path) parts.push(path);
			else if (action === "webmcp_call" && toolName) parts.push(toolName);
			else if (action === "evaluate" && expression) parts.push((expression.split(/\r\n?|\n/, 1)[0] ?? "").slice(0, 80));
			return { kind: "generic", title, summary: parts.join(" ").slice(0, 160) };
		}
		case "view_image":
		case "read": {
			const path = stringArg(args.path);
			if (!path) break;
			const offset = numberArg(args.offset);
			const limit = numberArg(args.limit);
			return {
				kind: "file_read",
				title,
				path,
				...(offset === undefined ? {} : { offset }),
				...(limit === undefined ? {} : { limit }),
				summary: readSummary(path, offset, limit),
			};
		}
		case "apply_patch": {
			const files = patchedPaths(stringArg(args.input) ?? "") ?? [];
			return {
				kind: "file_change",
				title,
				files,
				summary: files.length ? `${files[0]!.path}${files.length > 1 ? ` +${files.length - 1}` : ""}` : "",
			};
		}
		case "edit":
		case "write": {
			const path = stringArg(args.path);
			if (!path) break;
			const files = title === "edit" ? [{ path, op: "update" as const }] : [{ path }];
			return { kind: "file_change", title, files, summary: path };
		}
		case "grep":
		case "find": {
			const pattern = stringArg(args.pattern);
			if (pattern === undefined) break;
			const path = stringArg(args.path);
			return {
				kind: "search",
				title,
				mode: title === "grep" ? "content" : "files",
				pattern,
				...(path === undefined ? {} : { path }),
				summary: pattern && path ? `${pattern} in ${path}` : pattern || path || "",
			};
		}
		case "ls": {
			const path = stringArg(args.path) || ".";
			return { kind: "search", title, mode: "list", path, summary: path };
		}
		case "update_plan": {
			const plan = Array.isArray(args.plan) ? args.plan : [];
			const done = plan.filter((item) => (item as { status?: unknown } | null)?.status === "completed").length;
			const active = plan.find((item) => (item as { status?: unknown } | null)?.status === "in_progress") as
				| { step?: unknown }
				| undefined;
			const activeStep = typeof active?.step === "string" ? active.step : undefined;
			const summary = plan.length
				? activeStep
					? `${done}/${plan.length} · ${activeStep}`
					: `${done}/${plan.length}`
				: "";
			return { kind: "generic", title, summary: summary.slice(0, 160) };
		}
		case "exit_plan_mode": {
			const planTitle = stringArg(args.title);
			return { kind: "generic", title, summary: planTitle ? planTitle.slice(0, 160) : "" };
		}
		case "codemode": {
			const source = stringArg(args.code);
			if (!source?.trim()) break;
			const summary = source
				.split(/\r\n?|\n/)
				.map((line) => line.trim())
				.find((line) => line && !line.startsWith("// @options:"));
			return { kind: "script", title, language: "javascript", source, summary: summary ?? "" };
		}
		case "exec": {
			const source = stringArg(args.code);
			if (!source?.trim()) break;
			const summary = source
				.split(/\r\n?|\n/)
				.map((line) => line.trim())
				.find(Boolean);
			return { kind: "script", title, language: "typescript", source, summary: summary ?? "" };
		}
		case "run_code": {
			const source = stringArg(args.code);
			if (!source?.trim()) break;
			const desc = stringArg(args.description);
			const summary =
				desc?.trim() ||
				source
					.split(/\r\n?|\n/)
					.map((line) => line.trim())
					.find(Boolean);
			return { kind: "script", title, language: "typescript", source, summary: summary ?? "" };
		}
		case "wait": {
			const cellId = stringArg(args.cell_id) || "";
			const terminate = args.terminate === true;
			return { kind: "generic", title, summary: terminate ? `terminate ${cellId}` : cellId };
		}
		case "subagent": {
			const tasks = Array.isArray(args.tasks) ? args.tasks : undefined;
			if (tasks && tasks.length > 0) {
				const runs: SubagentRunItem[] = tasks
					.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
					.map((item, idx) => ({
						index: tasks.length > 1 ? idx + 1 : undefined,
						agent: stringArg(item.agent) || DEFAULT_AGENT,
						task: stringArg(item.task) || "",
						status: "queued" as const,
					}));
				if (runs.length > 0) {
					return {
						kind: "subagent",
						title,
						mode: "parallel",
						runs,
						summary: `${runs.length} subagents`,
					};
				}
			}
			const task = stringArg(args.task);
			if (task) {
				const agent = stringArg(args.agent) || DEFAULT_AGENT;
				const firstLine = (task.trim().split(/\r?\n/, 1)[0] ?? "").slice(0, 120);
				return {
					kind: "subagent",
					title,
					mode: "single",
					runs: [{ agent, task, status: "queued" }],
					summary: `${agent}: ${firstLine}`,
				};
			}
			break;
		}
	}
}

/** Combine an Agent result's id with the call's display fields. */
export function agentDisplayFromResult(name: string, args: unknown, result: unknown): ToolDisplay | undefined {
	if (name !== "Agent") return undefined;
	const id = (result as { details?: { subagentId?: unknown } } | undefined)?.details?.subagentId;
	if (typeof id !== "string") return undefined;
	const display = describeToolCall(name, args);
	return display.kind === "agent" ? { ...display, subagentId: id } : undefined;
}

const SUBAGENT_STATUSES = new Set<SubagentRunStatus>(["queued", "running", "done", "failed", "aborted"]);

/** Build a structured `subagent` ToolDisplay from a tool partial/final result's `details`. */
export function subagentDisplayFromResult(result: unknown): ToolDisplay | undefined {
	const details = (result as { details?: unknown } | null | undefined)?.details;
	if (!details || typeof details !== "object") return undefined;
	const d = details as { mode?: unknown; results?: unknown };
	if (!Array.isArray(d.results) || d.results.length === 0) return undefined;

	const runs: SubagentRunItem[] = [];
	for (const raw of d.results) {
		if (!raw || typeof raw !== "object") continue;
		const r = raw as Record<string, unknown>;
		const agent = typeof r.agent === "string" ? r.agent : undefined;
		if (!agent) continue;
		const status: SubagentRunStatus =
			typeof r.status === "string" && SUBAGENT_STATUSES.has(r.status as SubagentRunStatus)
				? (r.status as SubagentRunStatus)
				: r.error
					? "failed"
					: "done";
		const summaryObj = r.summary as { changedFiles?: unknown[]; failedCommands?: unknown } | undefined;
		const artifactPaths = r.artifactPaths as { jsonlPath?: unknown } | undefined;
		const sessionPath =
			typeof r.sessionPath === "string"
				? r.sessionPath
				: typeof artifactPaths?.jsonlPath === "string"
					? artifactPaths.jsonlPath
					: undefined;
		runs.push({
			...(typeof r.index === "number" ? { index: r.index } : {}),
			agent,
			...(typeof r.agentDisplayName === "string" ? { agentDisplayName: r.agentDisplayName } : {}),
			...(typeof r.agentColor === "string" ? { agentColor: r.agentColor } : {}),
			...(typeof r.runName === "string" ? { runName: r.runName } : {}),
			task: typeof r.task === "string" ? r.task : "",
			status,
			...(typeof r.sessionId === "string" ? { sessionId: r.sessionId } : {}),
			...(sessionPath ? { sessionPath } : {}),
			...(typeof r.model === "string" ? { model: r.model } : {}),
			...(typeof r.thinkingLevel === "string" ? { thinkingLevel: r.thinkingLevel } : {}),
			...(typeof r.tokens === "number" && r.tokens > 0 ? { tokens: r.tokens } : {}),
			...(typeof r.durationMs === "number" && r.durationMs > 0 ? { durationMs: r.durationMs } : {}),
			...(Array.isArray(summaryObj?.changedFiles) ? { changedFileCount: summaryObj.changedFiles.length } : {}),
			...(typeof summaryObj?.failedCommands === "number" && summaryObj.failedCommands > 0
				? { failedCommandCount: summaryObj.failedCommands }
				: {}),
			...(typeof r.error === "string" && r.error ? { error: r.error } : {}),
		});
	}
	if (runs.length === 0) return undefined;
	const mode = d.mode === "parallel" || runs.length > 1 ? "parallel" : "single";
	const first = runs[0]!;
	const summary =
		mode === "parallel"
			? `${runs.length} subagents`
			: `${first.agent}: ${(first.task.trim().split(/\r?\n/, 1)[0] ?? "").slice(0, 120)}`;
	return { kind: "subagent", title: "subagent", mode, runs, summary };
}

export function describeToolCall(name: string, args: unknown): ToolDisplay {
	let summary = "";
	try {
		if (args !== null && typeof args === "object" && !Array.isArray(args)) {
			const display = describeKnownTool(name, args as Record<string, unknown>);
			if (display) return display;
		}
		const json = JSON.stringify(args);
		if (json && json !== "{}") summary = json.slice(0, 120);
	} catch {
		// Malformed inputs can include throwing property access or values JSON cannot serialize.
	}
	return { kind: "generic", title: name, summary };
}
