import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sanitizeJsIdentifier } from "./sdk-declarations.ts";

type Entry = ReturnType<ExtensionAPI["getPendingNamespaces"]>[number];

export function pendingServers(pi: ExtensionAPI) {
	return new Map(
		pi
			.getPendingNamespaces()
			.filter((e) => e.namespace.name.startsWith("mcp__"))
			.map((e) => [e.namespace.name, e.ready]),
	);
}

export function connecting(pi: ExtensionAPI, flat = false) {
	return [...pendingServers(pi).keys()]
		.map(
			(name) =>
				`\n- tools.${sanitizeJsIdentifier(name)}${flat ? "__<tool>" : ""} (connecting; calls wait for this server)`,
		)
		.join("");
}

/**
 * Whether a namespace has callable tools. Match the tool's declared namespace, as the bindings group
 * them: pi only replaces `-` in a namespace but every non-identifier character in a tool name.
 */
export function hasNamespaceTools(tools: readonly { name: string }[], namespace: string): boolean {
	return tools.some((tool) => {
		const declared = (tool as { namespace?: { name?: string } }).namespace?.name;
		return declared ? declared === namespace : tool.name.startsWith(`${namespace}__`);
	});
}

// A failed attempt can disappear from pi while the worker boots. Remember its reason,
// but prefer a live reconnect or tools that have arrived since then.
export function namespaceResolver(
	pi: ExtensionAPI,
	initial: Map<string, Entry["ready"]>,
	hasTools: (name: string) => boolean,
) {
	const failures = new Map<string, unknown>();
	const waiting = new Map<string, Promise<void>>();
	for (const [name, ready] of initial) {
		ready.catch((error) => failures.set(name, error));
	}
	return (name: string, signal: AbortSignal) => {
		const existing = waiting.get(name);
		if (existing) return existing;
		const ready = pendingServers(pi).get(name);
		if (!ready) {
			if (failures.has(name) && !hasTools(name)) throw connectionError(name, failures.get(name));
			return;
		}
		const promise = wait(name, ready, signal).finally(() => waiting.delete(name));
		waiting.set(name, promise);
		return promise;
	};

	async function wait(name: string, first: Promise<void>, signal: AbortSignal) {
		const stop = Promise.withResolvers<never>();
		const abort = () => stop.reject(signal.reason);
		const timer = setTimeout(() => stop.reject(new Error(`Timed out waiting for ${name} after 60s`)), 60_000);
		signal.addEventListener("abort", abort, { once: true });
		try {
			let attempt = first;
			for (;;) {
				signal.throwIfAborted();
				const result = await Promise.race([
					attempt.then(
						() => ({ ok: true as const }),
						(error) => ({ ok: false as const, error }),
					),
					stop.promise,
				]);
				signal.throwIfAborted();
				const replacement = pendingServers(pi).get(name);
				if (replacement && replacement !== attempt) {
					attempt = replacement;
					continue;
				}
				if (!result.ok) {
					failures.set(name, result.error);
					throw connectionError(name, result.error);
				}
				failures.delete(name);
				return;
			}
		} finally {
			clearTimeout(timer);
			signal.removeEventListener("abort", abort);
		}
	}
}

function connectionError(name: string, error: unknown) {
	return new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
}
