import "@/i18n";
import "@/index.css";
import { applySessionEvent, type SessionState } from "@argon/shared";
import { createRoot } from "react-dom/client";
import { Composer } from "@/components/Composer";
import { FileTree } from "@/components/FileTree";
import { GitTab } from "@/components/GitTab";
import { SessionInspectorTab } from "@/components/inspector/SessionInspectorPanel";
import { SubagentsTab } from "@/components/SubagentsPanel";
import { isPinnedCall } from "@/components/ToolCallCard";
import { Transcript } from "@/components/Transcript";
import { TooltipProvider } from "@/components/ui/tooltip";
import { buildSegments, projectSegments } from "@/lib/transcript/build";
import { projectRows, transcriptRows } from "@/lib/transcript/rows";
import { useActiveSession, useApp } from "@/stores/app";
import { useSidePanel } from "@/stores/side-panel";
import { useTreeView } from "@/stores/tree-view";
import { createFixture, cwd, type Size } from "./fixture.ts";

const frame = () => new Promise<number>((resolve) => requestAnimationFrame(resolve));
async function until(check: () => unknown) {
	for (let i = 0; i < 120; i++) {
		await frame();
		if (check()) return;
	}
	throw new Error(`Timed out: ${check} ${document.body.textContent.slice(-300)}`);
}
function Chat() {
	const session = useActiveSession();
	return session ? (
		<div style={{ display: "contents" }} data-session={session.sessionId}>
			<Transcript key={session.sessionId} session={session} />
			<Composer key={`input:${session.sessionId}`} session={session} />
		</div>
	) : null;
}
const root = createRoot(document.getElementById("root")!);
function render(tab: "files" | "git" | "subagents" | "tree") {
	useSidePanel.getState().show(tab);
	const Panel = { files: FileTree, git: GitTab, subagents: SubagentsTab, tree: SessionInspectorTab }[tab];
	root.render(
		<TooltipProvider>
			<div style={{ display: "flex", height: 900 }}>
				<div id="chat" style={{ display: "flex", flexDirection: "column", width: 1040 }}>
					<Chat />
				</div>
				<div id="panel" style={{ width: 400, display: "flex", flexDirection: "column" }}>
					<Panel cwd={cwd} />
				</div>
			</div>
		</TooltipProvider>,
	);
}
function bounded(label: string, count: number | undefined, limit = 80) {
	if (!count || count > limit) throw Error(`${label} mounted rows ${count}`);
	return count;
}

// Same deltas and render rules for both paths. Run after the UI measurements and heap samples.
function compareProjection(initial: SessionState) {
	let state = initial;
	const choices = { turns: new Map(), groups: new Map() };
	const options = { running: true, isPinned: isPinnedCall };
	let segments = projectSegments(state.items, state.tools, options);
	let rows = projectRows(segments.segments, choices, 0, "nextMessage");
	const fullBuild: number[] = [];
	const incrementalBuild: number[] = [];
	for (let i = 0; i < 45; i++) {
		state = applySessionEvent(state, {
			type: "assistant_delta",
			itemId: "tail",
			blockType: "text",
			contentIndex: 0,
			delta: " word",
		});
		const start = performance.now();
		const reference = transcriptRows(buildSegments(state.items, state.tools, options), choices);
		const middle = performance.now();
		segments = projectSegments(state.items, state.tools, options, segments);
		rows = projectRows(segments.segments, choices, 0, "nextMessage", rows);
		const end = performance.now();
		if (reference.length !== rows.rows.length || reference.some((r, j) => r.key !== rows.rows[j]?.key))
			throw Error("Incremental projection changed row order");
		if (i >= 5) {
			fullBuild.push(middle - start);
			incrementalBuild.push(end - middle);
		}
	}
	return { fullBuild, incrementalBuild };
}

async function runPerf(size: Size) {
	const fixture = createFixture(size);
	const { requests, sessions } = fixture;
	window.perfClient = fixture.client;
	useApp.getState().connect({ url: "ws://invalid.invalid", token: "perf" });
	fixture.connect();
	await until(() => useApp.getState().sessions.length === size.sessions);
	for (let i = 0; i < 50; i++) fixture.notify({ type: "sessions_changed" });
	const open = (i: number) => useApp.getState().openSession(sessions[i]!);
	await open(0);
	render("files");
	const rows = () => document.querySelectorAll<HTMLElement>("[data-row-key]");
	const files = () => document.querySelectorAll<HTMLElement>("[role=treeitem]");
	await until(() => rows().length && files().length);
	await document.fonts.ready;
	await frame();
	const metrics = {
		projection: [] as number[],
		input: [] as number[],
		expand: [] as number[],
		switch: [] as number[],
		switchLong: [] as number[],
		frame: [] as number[],
	};
	let last: SessionState | undefined;
	window.recordProjection = (ms: number, state: SessionState) => {
		if (state !== last) {
			metrics.projection.push(ms);
			last = state;
		}
	};
	for (let seq = 1; seq <= 40; seq++) {
		fixture.delta(seq);
		await frame();
		await frame();
	}
	window.recordProjection = undefined;
	if (metrics.projection.length < 38) throw Error(`missing streaming renders ${metrics.projection.length}`);
	if ((requests["sessions.list"] ?? 0) < 2 || requests["sessions.list"]! > 3) throw Error("List burst not coalesced");
	if (requests["sessions.getTreeSummary"] || requests["sessions.getContextBreakdown"])
		throw Error("Hidden inspector fetched data");
	const input = document.querySelector<HTMLElement>("#chat textarea, #chat [contenteditable=true]")!;
	input.focus();
	for (let i = 0; i < 24; i++) {
		const t = performance.now();
		if (!document.execCommand("insertText", false, "a")) throw Error("input failed");
		await frame();
		metrics.input.push(performance.now() - t);
	}
	if ((input instanceof HTMLTextAreaElement ? input.value : input.textContent) !== "a".repeat(24))
		throw Error("Composer lost input");
	// One cold and one cached expansion of each of ten directories.
	for (let i = 0; i < 20; i++) {
		const folder = files()[i % 10]!;
		const t = performance.now();
		folder.click();
		await until(() => document.querySelector("#panel")?.textContent?.includes("file0.ts"));
		metrics.expand.push(performance.now() - t);
		folder.click();
		await until(() => !document.querySelector("#panel")?.textContent?.includes("file0.ts"));
	}
	// Expanding just the first directory wouldn't exercise flattening and windowing the full fixture.
	const fileTree = document.querySelector<HTMLElement>("#panel [role=tree]")!;
	for (let i = 0; i < size.files / 100; i++) useSidePanel.getState().setExpanded(cwd, `${cwd}/folder${i}`, true);
	await until(() => fixture.directories.size === size.files / 100 && fileTree.scrollHeight >= size.files * 20);
	fileTree.scrollTop = fileTree.scrollHeight;
	await until(() => fileTree.textContent?.includes("file99.ts"));
	const fileRows = bounded("file tree", files().length);
	const listed = requests["fs.listDir"]!;
	fixture.notify({ type: "fs_changed", directories: [`${cwd}/folder0`] });
	await until(() => requests["fs.listDir"]! > listed);
	if (requests["fs.listDir"] !== listed + 1) throw Error("Unrelated directory refreshed");
	useSidePanel.getState().collapseAll(cwd);
	const scroller = document.querySelector<HTMLElement>(".argon-chat")!;
	const travel = scroller.scrollHeight - scroller.clientHeight;
	if (travel < 1000)
		throw Error(
			`not scrollable ${[travel, scroller.clientHeight, getComputedStyle(scroller).overflowY, rows().length]}`,
		);
	let peak = 0;
	let prev = await frame();
	scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -100, bubbles: true }));
	for (let i = 1; i <= 60; i++) {
		scroller.scrollTop = travel * (1 - i / 60);
		const now = await frame();
		metrics.frame.push(now - prev);
		prev = now;
		peak = Math.max(peak, rows().length);
	}
	bounded("transcript", peak, 150);
	render("subagents");
	const panel = () => document.querySelector("#panel")!.textContent!;
	await until(() => panel().includes("worker"));
	const agents = bounded("subagents", panel().match(/worker[0-9]+/g)?.length);
	render("tree");
	const turn = () =>
		Array.from(document.querySelectorAll<HTMLButtonElement>("#panel button")).filter((b) =>
			b.textContent?.includes("Inspect module "),
		);
	await until(() => turn().length);
	await frame();
	const treeRows = bounded("inspector", turn().length);
	const disclosure = turn()[0]!.previousElementSibling as HTMLButtonElement;
	disclosure.click();
	await frame();
	if (!requests["sessions.getTreeSummary"] || !requests["sessions.getContextBreakdown"])
		throw Error("Inspector data missing");
	if (requests["sessions.getTreeNodeDetail"]) throw Error("Unexpected inspector detail request");
	turn()[0]!.click();
	await until(() => useTreeView.getState().details["0"]?.length === 1);
	if (requests["sessions.getTreeNodeDetail"] !== 1) throw Error("Unexpected detail count");
	render("git");
	await until(() => panel().includes("change0.ts"));
	await frame();
	const gitRows = bounded("changes", panel().match(/change[0-9]+[.]ts/g)?.length);
	document.querySelector<HTMLButtonElement>("#panel button[aria-expanded=true]")!.click();
	const commit = () => document.querySelector<HTMLButtonElement>('#panel button[title^="Synthetic commit"]');
	await until(() => commit());
	commit()!.click();
	await until(() => panel().includes("committed0.ts"));
	await frame();
	const commitRows = bounded("commit", panel().match(/committed[0-9]+[.]ts/g)?.length);
	if (requests["git.commitFiles"] !== 1 || requests["git.commitDiff"]) throw Error("Unexpected commit requests");
	Array.from(document.querySelectorAll<HTMLButtonElement>("#panel button"))
		.find((b) => b.textContent?.includes("committed0.ts"))!
		.click();
	await until(() => panel().includes("syntheticAfter"));
	if (requests["git.commitDiff"] !== 1) throw Error("Unexpected commit diff count");
	render("files");
	await until(() => files().length);
	async function switchTo(i: number) {
		const start = performance.now();
		await open(i);
		await until(() => document.querySelector(`[data-session="${i}"] [data-row-key]`));
		return performance.now() - start;
	}
	// Long history is protected while streaming. Measure those remounts separately from cache churn.
	for (let i = 0; i < 20; i++) {
		await switchTo(1);
		metrics.switchLong.push(await switchTo(0));
	}
	const heapMiB = [];
	const retained = [];
	for (let round = 0; round < 2; round++) {
		for (let i = 1; i <= 100; i++) {
			metrics.switch.push(await switchTo(i % 100));
		}
		await until(() => Object.keys(useApp.getState().sessionStates).length <= 11);
		await new Promise((r) => setTimeout(r, 500));
		heapMiB.push(await window.gcHeap());
		retained.push(Object.keys(useApp.getState().sessionStates).length);
	}
	return {
		metrics: { ...metrics, ...compareProjection(useApp.getState().sessionStates["0"]!) },
		requests,
		peak,
		fileRows,
		agents,
		gitRows,
		commitRows,
		treeRows,
		heapMiB,
		heapDeltaMiB: +(heapMiB[1]! - heapMiB[0]!).toFixed(1),
		retained,
		fps: Math.round(60000 / metrics.frame.reduce((a, b) => a + b)),
	};
}
declare global {
	interface Window {
		runPerf: typeof runPerf;
		perfClient: unknown;
		gcHeap: () => Promise<number>;
		recordProjection: ((ms: number, state: SessionState) => void) | undefined;
	}
}
window.runPerf = runPerf;
