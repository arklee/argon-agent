export interface WebSocketLike {
	readyState?: number | undefined;
	bufferedAmount?: number; // Argon: enforce transport backpressure.
	send(data: string | Buffer): void; // Argon: binary PCM for streaming STT.
	close(code?: number, reason?: string): void;
	addEventListener(type: string, listener: (event: unknown) => void): void;
	removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface WebSocketConstructorLike {
	new (
		url: string,
		options?:
			| { headers?: Record<string, string> | undefined }
			| string
			| string[],
	): WebSocketLike;
}

export type ProviderEnv = Record<string, string>;
