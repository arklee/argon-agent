import { randomUUID } from "node:crypto";
import type { Notice, SessionEvent } from "@argon/shared";
import type { ManagedSession } from "./managed-session.ts";

export function notificationTarget({ sessionId, sessionPath }: ManagedSession) {
	return { sessionId, sessionPath };
}

/** One work unit spans all parent runs woken by the same batch of background children. */
export class SessionNotifications {
	private workId?: string;

	constructor(
		private readonly session: ManagedSession,
		private readonly send: (notice: Notice) => void,
	) {}

	onEvent(event: SessionEvent, wasRunning: boolean, running: boolean): void {
		if (event.type === "interaction_requested") {
			const { id, kind } = event.interaction;
			this.send({ ...notificationTarget(this.session), kind: "input_requested", interactionId: id, inputKind: kind });
		} else if (event.type === "interaction_resolved") {
			this.send({ ...notificationTarget(this.session), kind: "input_resolved", interactionId: event.interactionId });
		}

		if (event.type === "run_settled") {
			const stopped = event.aborted || this.session.isStoppingWork;
			if (stopped || event.outcome === "error") {
				this.end(stopped ? "stopped" : "error");
				return;
			}
		}
		if (running && (!wasRunning || event.type === "run_started") && !this.workId && !this.session.isStoppingWork) {
			this.workId = randomUUID();
			this.send({ ...notificationTarget(this.session), kind: "work_started", workId: this.workId });
		}
		if (!running && this.workId && (wasRunning || event.type === "subagent_changed")) {
			// Manager publishes the terminal state before enqueueing the report in the same stack.
			if (event.type === "subagent_changed") queueMicrotask(() => this.checkIdle());
			else this.checkIdle();
		}
	}

	checkIdle(): void {
		if (!this.workId) return;
		if (this.session.isStoppingWork) this.end("stopped");
		else if (!this.session.isListedRunning && !this.session.hasPendingContinuation) this.end("completed");
	}

	private end(result: "completed" | "error" | "stopped"): void {
		const workId = this.workId;
		if (!workId) return;
		this.workId = undefined;
		this.send({ ...notificationTarget(this.session), kind: "work_ended", workId, result });
	}
}
