import type { AgentClient } from "@argon/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startDictation } from "./dictation";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function setupAudioEnv() {
	const trackStop = vi.fn();
	const contextClose = vi.fn(async () => undefined);
	const contextResume = vi.fn(async () => undefined);
	const sourceDisconnect = vi.fn();
	const nodeDisconnect = vi.fn();
	const port: { onmessage: ((event: MessageEvent<{ pcm: Int16Array; peak: number }>) => void) | null } = {
		onmessage: null,
	};
	const getUserMediaDeferred = deferred<MediaStream>();

	vi.stubGlobal("navigator", {
		mediaDevices: {
			getUserMedia: vi.fn(() => getUserMediaDeferred.promise),
		},
	});
	vi.stubGlobal(
		"AudioContext",
		class {
			state = "suspended";
			audioWorklet = { addModule: vi.fn(async () => undefined) };
			resume = contextResume;
			close = contextClose;
			createMediaStreamSource = vi.fn(() => ({
				connect: vi.fn(),
				disconnect: sourceDisconnect,
			}));
		},
	);
	vi.stubGlobal(
		"AudioWorkletNode",
		class {
			port = port;
			disconnect = nodeDisconnect;
		},
	);
	vi.stubGlobal("URL", {
		createObjectURL: vi.fn(() => "blob:worklet"),
		revokeObjectURL: vi.fn(),
	});

	const grantMic = () => {
		getUserMediaDeferred.resolve({
			getTracks: () => [{ stop: trackStop }],
		} as unknown as MediaStream);
	};
	const emitPcm = (samples = 2400) => {
		const pcm = new Int16Array(samples);
		port.onmessage?.({ data: { pcm, peak: 0.5 } } as MessageEvent<{ pcm: Int16Array; peak: number }>);
	};

	return { grantMic, emitPcm, trackStop, contextClose, contextResume };
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("startDictation", () => {
	it("rejects directly and stops mic tracks when audio.start fails before getUserMedia resolves", async () => {
		const env = setupAudioEnv();
		const startDeferred = deferred<{ streamId: string }>();
		const client = {
			request: vi.fn((method: string) => {
				if (method === "audio.start") return startDeferred.promise;
				return Promise.resolve({});
			}),
		} as unknown as AgentClient;
		const onError = vi.fn();

		const pending = startDictation(client, { onError });
		startDeferred.reject(new Error("no credentials"));
		await Promise.resolve();
		env.grantMic();

		await expect(pending).rejects.toThrow("no credentials");
		expect(onError).not.toHaveBeenCalled();
		expect(env.trackStop).toHaveBeenCalledOnce();
		expect(env.contextClose).toHaveBeenCalledOnce();
		expect(env.contextResume).toHaveBeenCalledOnce();
	});

	it("drops queued chunks on cancel without sending audio.append and sends audio.cancel", async () => {
		const env = setupAudioEnv();
		const startDeferred = deferred<{ streamId: string }>();
		const calls: Array<{ method: string; params: unknown }> = [];
		const client = {
			request: vi.fn((method: string, params: unknown) => {
				calls.push({ method, params });
				if (method === "audio.start") return startDeferred.promise;
				return Promise.resolve({});
			}),
		} as unknown as AgentClient;

		const pending = startDictation(client);
		env.grantMic();
		const dictation = await pending;

		// Buffer audio before audio.start resolves.
		env.emitPcm(2400);
		dictation.cancel();

		// Now audio.start resolves: queued audio must not be appended, and audio.cancel must be sent.
		startDeferred.resolve({ streamId: "stream-1" });
		await Promise.resolve();
		await Promise.resolve();

		expect(calls.map((c) => c.method)).toEqual(["audio.start", "audio.cancel"]);
		expect(env.trackStop).toHaveBeenCalledOnce();
	});

	it("coalesces chunks produced while an audio.append is in flight and flushes in order on finish", async () => {
		const env = setupAudioEnv();
		const append1 = deferred<Record<string, never>>();
		const append2 = deferred<Record<string, never>>();
		let appendCount = 0;
		const appendedByteLengths: number[] = [];
		const calls: string[] = [];
		const onLevel = vi.fn();

		const client = {
			request: vi.fn((method: string, params: { streamId?: string; data?: string }) => {
				calls.push(method);
				if (method === "audio.start") return Promise.resolve({ streamId: "stream-1" });
				if (method === "audio.append") {
					appendCount++;
					appendedByteLengths.push(Buffer.from(params.data!, "base64").byteLength);
					return appendCount === 1 ? append1.promise : append2.promise;
				}
				if (method === "audio.finish") return Promise.resolve({ text: "hello world" });
				return Promise.resolve({});
			}),
		} as unknown as AgentClient;

		const pending = startDictation(client, { onLevel });
		env.grantMic();
		const dictation = await pending;

		// First chunk triggers the first audio.append (4800 bytes).
		env.emitPcm(2400);
		await Promise.resolve();
		expect(appendCount).toBe(1);

		// Two more chunks arrive while the first append is still in flight.
		env.emitPcm(2400);
		env.emitPcm(2400);
		expect(appendCount).toBe(1);
		expect(onLevel).toHaveBeenCalledTimes(3);
		// A stalled upload must not turn each audio render quantum into a meter bar.
		env.emitPcm(128);
		env.emitPcm(128);
		expect(onLevel).toHaveBeenCalledTimes(3);

		const finishing = dictation.finish();
		append1.resolve({});
		await Promise.resolve();
		await Promise.resolve();

		// Buffered chunks and the two render quanta should be coalesced into one append.
		expect(appendCount).toBe(2);
		expect(appendedByteLengths).toEqual([4800, 10112]);

		append2.resolve({});
		await expect(finishing).resolves.toBe("hello world");
		expect(calls).toEqual(["audio.start", "audio.append", "audio.append", "audio.finish"]);
	});
});
