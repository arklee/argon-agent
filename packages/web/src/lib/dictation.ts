/**
 * Microphone capture for dictation (decisions D38): records 16-bit PCM, mono, 24 kHz and streams it to the backend's
 * `audio.*` methods. The backend may be remote, so all transcription happens there; this only records.
 */

import type { AgentClient } from "@argon/shared";

const SAMPLE_RATE = 24_000;
/** Audio is sent in chunks of about this many milliseconds. */
const CHUNK_MS = 100;

// Runs on the audio thread: converts each render quantum to Int16 and posts it to the main thread.
const WORKLET = `
class ArgonPcmCapture extends AudioWorkletProcessor {
	process(inputs) {
		const channel = inputs[0] && inputs[0][0];
		if (channel) {
			const pcm = new Int16Array(channel.length);
			let peak = 0;
			for (let i = 0; i < channel.length; i++) {
				const s = Math.max(-1, Math.min(1, channel[i]));
				pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
				const a = s < 0 ? -s : s;
				if (a > peak) peak = a;
			}
			this.port.postMessage({ pcm, peak }, [pcm.buffer]);
		}
		return true;
	}
}
registerProcessor("argon-pcm-capture", ArgonPcmCapture);
`;

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

export interface Dictation {
	/** Stop recording and wait for the transcript. */
	finish(): Promise<string>;
	/** Stop recording and discard everything. */
	cancel(): void;
}

/**
 * Start recording. `onLevel` gets the input peak (0–1) about every chunk, for a level meter. Rejects when the
 * microphone is unavailable or denied, or the backend cannot start a stream.
 */
export async function startDictation(
	client: AgentClient,
	options: { language?: string; onLevel?: (peak: number) => void; onError?: (error: unknown) => void } = {},
): Promise<Dictation> {
	// Ask the backend for a stream while the microphone opens: connecting to the provider takes about a second, and
	// people start talking as soon as they click. Audio recorded meanwhile is buffered and sent once the stream exists.
	const opening = client.request("audio.start", options.language ? { language: options.language } : {});
	opening.catch(() => undefined);
	let stream: MediaStream;
	try {
		stream = await navigator.mediaDevices.getUserMedia({
			audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
		});
	} catch (error) {
		void opening.then(({ streamId }) => client.request("audio.cancel", { streamId })).catch(() => undefined);
		throw error;
	}
	let context: AudioContext | undefined;
	const stopCapture = () => {
		for (const track of stream.getTracks()) track.stop();
		void context?.close().catch(() => undefined);
	};
	let source: MediaStreamAudioSourceNode;
	let node: AudioWorkletNode;
	try {
		// The browser resamples the microphone to the context's rate.
		context = new AudioContext({ sampleRate: SAMPLE_RATE });
		const url = URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" }));
		try {
			await context.audioWorklet.addModule(url);
		} finally {
			URL.revokeObjectURL(url);
		}
		source = context.createMediaStreamSource(stream);
		node = new AudioWorkletNode(context, "argon-pcm-capture");
		source.connect(node);
	} catch (error) {
		stopCapture();
		void opening.then(({ streamId }) => client.request("audio.cancel", { streamId })).catch(() => undefined);
		throw error;
	}

	const chunkBytes = (SAMPLE_RATE * 2 * CHUNK_MS) / 1000;
	let pending: Uint8Array[] = [];
	let pendingBytes = 0;
	let peak = 0;
	let closed = false;
	let failed: unknown;
	// Appends go out one at a time, after the stream opens, so the backend receives the audio in order.
	let sending: Promise<string | undefined> = opening.then(
		({ streamId }) => streamId,
		(error) => {
			failed ??= error;
			return undefined;
		},
	);
	const flush = () => {
		if (pendingBytes === 0) return;
		const chunk = new Uint8Array(pendingBytes);
		let offset = 0;
		for (const part of pending) {
			chunk.set(part, offset);
			offset += part.length;
		}
		pending = [];
		pendingBytes = 0;
		const data = toBase64(chunk);
		sending = sending.then(async (id) => {
			if (failed !== undefined || id === undefined) return id;
			try {
				await client.request("audio.append", { streamId: id, data });
			} catch (error) {
				failed = error;
				options.onError?.(error);
			}
			return id;
		});
	};
	// A stream that cannot open fails the recording at once, not only when it is finished.
	// (Before startDictation returns, the failure is thrown instead.)
	let returned = false;
	void sending.then(() => {
		if (failed !== undefined && !closed && returned) options.onError?.(failed);
	});
	node.port.onmessage = (event: MessageEvent<{ pcm: Int16Array; peak: number }>) => {
		if (closed) return;
		const bytes = new Uint8Array(event.data.pcm.buffer);
		pending.push(bytes);
		pendingBytes += bytes.length;
		peak = Math.max(peak, event.data.peak);
		if (pendingBytes >= chunkBytes) {
			options.onLevel?.(peak);
			peak = 0;
			flush();
		}
	};
	const stop = () => {
		closed = true;
		node.port.onmessage = null;
		source.disconnect();
		node.disconnect();
		stopCapture();
	};

	if (failed !== undefined) {
		stop();
		throw failed;
	}
	returned = true;
	return {
		async finish() {
			if (closed) return "";
			flush();
			stop();
			const id = await sending;
			if (failed !== undefined || id === undefined) {
				if (id !== undefined) void client.request("audio.cancel", { streamId: id }).catch(() => undefined);
				throw failed;
			}
			return (await client.request("audio.finish", { streamId: id })).text;
		},
		cancel() {
			if (closed) return;
			stop();
			void sending.then((id) => {
				if (id !== undefined) client.request("audio.cancel", { streamId: id }).catch(() => undefined);
			});
		},
	};
}
