import {
	createEmptySessionState,
	type GlobalEvent,
	type SessionEventEnvelope,
	type SessionSummary,
	type SessionTreeStepSummary,
	type SessionTreeSummary,
} from "@argon/shared";
export const cwd = "/perf";
export type Size = { sessions: number; tools: number; children: number; turns: number; files: number; git: number };
function makeState(sessionId: string, size: Size) {
	const state = createEmptySessionState({ sessionId, cwd, sessionPath: `${cwd}/${sessionId}.jsonl` });
	const big = sessionId === "0";
	const turns = big ? size.turns : 30;
	const tools = big ? size.tools : 100;
	let index = 0;
	for (let i = 0; i < turns; i++) {
		const timestamp = 1767225600000 + i * 1000;
		state.items.push({
			kind: "user",
			id: `u${i}`,
			text: `Review module ${i} in project ${sessionId}`,
			imageCount: 0,
			timestamp,
		});
		const blocks = [];
		while (index < Math.floor(((i + 1) * tools) / turns)) {
			const toolCallId = `t${index++}`;
			const name = "read";
			const args = { path: `src/module${index}.ts` };
			state.tools[toolCallId] = {
				name,
				args,
				toolCallId,
				status: "done",
				output: `export const result = ${index}${";\n".repeat(8)}`,
			};
			blocks.push({ type: "toolCall" as const, name, args, toolCallId });
		}
		blocks.push({
			type: "text" as const,
			text: `**Result ${i}**: ${"Checked the module and its imports. ".repeat(4)}`,
		});
		state.items.push({ kind: "assistant", id: `a${i}`, blocks, timestamp, streaming: false });
	}
	if (big) {
		state.status = "running";
		state.items.push({
			kind: "assistant",
			id: "tail",
			timestamp: Date.now(),
			blocks: [{ type: "text", text: "Working" }],
			streaming: true,
		});
		state.subagents = Array.from({ length: size.children }, (_, i) => ({
			id: `agent${i}`,
			handle: `worker${i}`,
			agent: "explore",
			description: `Inspect module ${i}`,
			prompt: "Check imports",
			origin: "tool",
			mode: "background",
			status: "completed",
			round: 1,
			inheritContext: false,
			createdAt: Date.now(),
		}));
	}
	return state;
}

function treeNode(i: number, size: Size) {
	const timestamp = 1767225600000 + i * 1000;
	const start = Math.floor((i * size.tools) / size.turns);
	const calls = Array.from({ length: Math.floor(((i + 1) * size.tools) / size.turns) - start }, (_, j) => ({
		id: `t${start + j}`,
		name: "read",
		argsHint: "module.ts",
	}));
	const userPreview = `Inspect module ${i}`;
	const steps: SessionTreeStepSummary[] = [
		{ kind: "user", entryId: `u${i}`, timestamp, preview: userPreview },
		{
			kind: "llm_call",
			entryId: `a${i}`,
			timestamp,
			preview: `Result ${i}`,
			toolCalls: calls,
			toolCallCount: calls.length,
		},
		...calls.map((call) => ({
			kind: "tool_result" as const,
			entryId: `r${call.id}`,
			toolCallId: call.id,
			timestamp,
			preview: "Result",
		})),
	];
	const leaf = i === size.turns - 1;
	return {
		id: `n${i}`,
		parentId: i ? `n${i - 1}` : null,
		childIds: leaf ? [] : [`n${i + 1}`],
		kind: "turn" as const,
		timestamp,
		steps,
		userPreview,
		entryIds: steps.map((s) => s.entryId),
		headEntryId: `u${i}`,
		userEntryId: `u${i}`,
		tailEntryId: steps.at(-1)!.entryId,
		llmCallCount: 1,
		toolCallCount: calls.length,
		isOnActivePath: true,
		isActiveLeaf: leaf,
	};
}

export function createFixture(size: Size) {
	const sessions: SessionSummary[] = Array.from({ length: size.sessions }, (_, i) => ({
		sessionId: String(i),
		sessionPath: `${cwd}/${i}.jsonl`,
		cwd,
		loaded: true,
		name: `Session ${i}`,
		firstMessage: "Review",
		messageCount: i === 0 ? size.turns * 2 : 60,
		running: i === 0,
		createdAt: 1767225600000,
		modifiedAt: 1767225600000 - i,
	}));
	const requests: Record<string, number> = {};
	const directories = new Set<string>();
	const listeners = new Set<(e: SessionEventEnvelope) => void>();
	const globals = new Set<(e: GlobalEvent) => void>();
	const connection = {
		status: "connected",
		capabilities: [
			"fs.tree",
			"git",
			"git.commitFiles",
			"git.commitDiff",
			"sessions.tree",
			"sessions.treeSummary",
			"sessions.contextBreakdown",
			"subagents.async",
		],
		environment: { id: "perf", homeDir: "/perf" },
	};
	const connections = new Set<(c: typeof connection) => void>();
	const hash = "1234567890".repeat(4);
	const client = {
		connection,
		hasCapability: (key: string) => connection.capabilities.includes(key),
		onGlobalEvent(fn: (e: GlobalEvent) => void) {
			globals.add(fn);
			return () => globals.delete(fn);
		},
		onConnectionChange(fn: (c: typeof connection) => void) {
			connections.add(fn);
			return () => connections.delete(fn);
		},
		onSessionEvent(fn: (e: SessionEventEnvelope) => void) {
			listeners.add(fn);
			return () => listeners.delete(fn);
		},
		async request(key: string, p: { sessionId: string; path: string; nodeId: string }) {
			requests[key] = (requests[key] ?? 0) + 1;
			switch (key) {
				case "sessions.list":
					return { sessions: sessions.map((s) => ({ ...s })) };
				case "tools.status":
					return { status: { tools: [] } };
				case "models.list":
					return { models: [] };
				case "presets.get":
					return { presets: [], modes: [], tools: [], enabled: false };
				case "projects.list":
					return { projects: [] };
				case "sessions.getTreeSummary": {
					const nodes = Array.from({ length: size.turns }, (_, i) => treeNode(i, size));
					return {
						sessionId: p.sessionId,
						activeLeafId: nodes.at(-1)!.tailEntryId,
						rootIds: ["n0"],
						nodes,
						branchCount: 1,
					} satisfies SessionTreeSummary;
				}
				case "sessions.getTreeNodeDetail": {
					const node = treeNode(Number(p.nodeId.slice(1)), size);
					return {
						...node,
						steps: node.steps.map((s) => ({
							...s,
							fullText: s.preview,
							toolCalls: s.toolCalls?.map((c) => ({ ...c, argsJson: "{}" })),
						})),
					};
				}
				case "sessions.getContextBreakdown":
					return {
						sessionId: p.sessionId,
						totalTokens: 5000,
						contextWindow: 100000,
						percent: 5,
						categories: [{ key: "messages", tokens: 5000, percent: 5 }],
						autocompact: { enabled: false },
						mode: { id: "default" },
					};
				case "sessions.attach":
					return { snapshot: { seq: 0, state: makeState(p.sessionId, size) } };
				case "sessions.detach":
					return {};
				case "fs.listDir": {
					const isDir = p.path === cwd;
					if (!isDir) directories.add(p.path);
					return {
						entries: Array.from({ length: isDir ? size.files / 100 : 100 }, (_, i) => {
							const name = isDir ? `folder${i}` : `file${i}.ts`;
							return { name, path: `${p.path}/${name}`, isDir };
						}),
					};
				}
				case "git.repositories":
					return { repositories: [{ root: cwd, label: "", containsCwd: true }] };
				case "git.status":
					return {
						root: cwd,
						branch: "main",
						head: "1234567",
						files: Array.from({ length: size.git }, (_, i) => ({
							path: `src/change${i}.ts`,
							unstaged: "modified",
						})),
					};
				case "git.log":
					return {
						commits: [
							{
								hash,
								shortHash: hash.slice(0, 7),
								authorName: "Perf",
								authoredAt: 1767225600000,
								subject: "Synthetic commit",
							},
						],
						hasMore: false,
					};
				case "git.commitDiff":
					if (p.path !== "src/committed0.ts") throw Error("Expected a single selected path");
					return { hash, diffs: [{ path: p.path, diff: "@@ -1 +1 @@\n-before\n+syntheticAfter\n" }] };
				case "git.commitFiles":
					return {
						hash,
						files: Array.from({ length: size.git }, (_, i) => ({
							path: `src/committed${i}.ts`,
							kind: "modified",
							added: 1,
							removed: 0,
							binary: false,
						})),
					};
				default:
					throw new Error(`Unhandled request: ${key}`);
			}
		},
	};
	return {
		client,
		directories,
		sessions,
		requests,
		connect() {
			for (const fn of connections) fn(connection);
		},
		notify(event: GlobalEvent) {
			for (const fn of globals) fn(event);
		},
		delta(seq: number) {
			for (const fn of listeners)
				fn({
					sessionId: "0",
					seq,
					event: { type: "assistant_delta", itemId: "tail", blockType: "text", contentIndex: 0, delta: " word" },
				});
		},
	};
}
