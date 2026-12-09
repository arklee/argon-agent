import type { SubagentNoticeInfo, SubagentRecord } from "@argon/shared";

export interface OutboxParent {
	isRunning(): boolean;
	lastRunOutcome(): "completed" | "aborted" | "error" | undefined;
	sendNotice(
		content: string,
		details: { subagent: SubagentNoticeInfo },
		opts: { deliverAs: "steer" | "nextTurn"; triggerTurn: boolean },
	): void;
}

interface Item {
	record: SubagentRecord;
	report: string;
	commands: number;
}
const escapeXml = (s: string) =>
	s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/** Batches completed background rounds until the parent can consume them. */
export class SubagentOutbox {
	private pending = new Map<string, Item>();
	private held = new Map<string, Item>();
	private timer?: ReturnType<typeof setTimeout>;
	constructor(
		private parent: OutboxParent,
		private update: (record: SubagentRecord) => void,
	) {}
	enqueue(record: SubagentRecord, report: string, commands = 0): void {
		record.delivery = "pending";
		this.update(record);
		this.pending.set(record.id, { record, report, commands });
		this.schedule();
	}
	private schedule(): void {
		if (this.parent.isRunning() || this.timer || !this.pending.size) return;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			if (!this.parent.isRunning()) this.flush();
		}, 200);
	}
	onTurnEnd(): void {
		if (this.parent.isRunning()) this.flush();
	}
	onSettled(): void {
		this.schedule();
	}
	onRunStart(): void {
		for (const item of this.held.values()) {
			item.record.delivery = "delivered";
			this.update(item.record);
		}
		this.held.clear();
	}
	read(id: string): void {
		const item = this.pending.get(id) ?? this.held.get(id);
		if (!item) return;
		this.pending.delete(id);
		this.held.delete(id);
		item.record.delivery = "read";
		this.update(item.record);
	}
	deliverHeld(): number {
		if (this.parent.isRunning()) throw new Error("Cannot deliver held results while the parent is running");
		const items = [...this.held.values()];
		if (!items.length) return 0;
		this.parent.sendNotice(
			"The subagent results above were held while you were stopped. Review them and continue.",
			{ subagent: { event: "results", subagentIds: items.map((i) => i.record.id) } },
			{ deliverAs: "steer", triggerTurn: true },
		);
		this.onRunStart();
		return items.length;
	}
	/** Restore pending/held results as context for the next user turn, never starting one. */
	restore(items: Array<{ record: SubagentRecord; report: string; commands: number }>): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.pending.clear();
		this.held.clear();
		for (const item of items) this.pending.set(item.record.id, item);
		this.flush(true);
	}

	private flush(forceHeld = false): void {
		const items = [...this.pending.values()];
		if (!items.length) return;
		this.pending.clear();
		const busy = this.parent.isRunning();
		const held = forceHeld || (!busy && ["aborted", "error"].includes(this.parent.lastRunOutcome() ?? ""));
		const content = [
			"<subagent_notification>",
			"The following subagents finished. This notice is written by Argon; each <report> is the subagent's own final answer.",
			...items.map(({ record: r, report, commands }) => {
				const body =
					report.length > 8000
						? `${report.slice(0, 8000)}\n[Truncated; use get_subagent_result for the full report.]`
						: report;
				return [
					`<agent id="${escapeXml(r.id)}" handle="${escapeXml(r.handle)}" type="${escapeXml(r.agent)}" status="${r.status}" round="${r.round}" duration_ms="${(r.endedAt ?? 0) - (r.startedAt ?? 0)}" tokens="${r.tokens ?? 0}" tool_uses="${r.toolUses ?? 0}">`,
					`<changed_files>${escapeXml((r.changedFiles ?? []).map((f) => `${f.path} (+${f.added}/-${f.removed})`).join(", "))}</changed_files>`,
					`<commands run="${commands}" failed="${r.failedCommands ?? 0}"/>`,
					`<report>${escapeXml(body)}</report>`,
					"</agent>",
				].join("\n");
			}),
			"</subagent_notification>",
		].join("\n");
		this.parent.sendNotice(
			content,
			{ subagent: { event: "results", subagentIds: items.map((i) => i.record.id), ...(held ? { held: true } : {}) } },
			// While the parent runs, a steer must keep its loop going (pi only appends custom messages sent
			// mid-run with triggerTurn false, after the turn, where the model may never see them).
			{ deliverAs: held ? "nextTurn" : "steer", triggerTurn: !held },
		);
		for (const item of items) {
			item.record.delivery = held ? "held" : "delivered";
			if (held) this.held.set(item.record.id, item);
			this.update(item.record);
		}
	}
	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		this.pending.clear();
		this.held.clear();
	}
}
