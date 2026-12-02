import type { ExtensionFactory, InlineExtension } from "@earendil-works/pi-coding-agent";

export interface TraceCaptureHost {
	onContextWithSystem(messages: unknown[]): void;
	onBeforeProviderRequest(payload: unknown): void;
	onAfterProviderResponse(status: number, headers: Record<string, string>): void;
}

/**
 * Passive inline extension that observes each LLM request/response pair via pi's extension hooks
 * without mutating messages or payloads.
 */
export function createTraceCaptureExtension(host: TraceCaptureHost): InlineExtension {
	const factory: ExtensionFactory = (pi) => {
		pi.on("context_with_system", (event) => {
			host.onContextWithSystem(event.messages);
			return undefined;
		});
		pi.on("before_provider_request", (event) => {
			host.onBeforeProviderRequest(event.payload);
			return undefined;
		});
		pi.on("after_provider_response", (event) => {
			host.onAfterProviderResponse(event.status, event.headers);
		});
	};
	return { name: "argon-trace-capture", factory, hidden: true };
}
