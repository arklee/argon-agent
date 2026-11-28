import { Transform, type TransformCallback } from "node:stream";

/** Bounded token bucket: keep at most one upstream chunk pending. */
export class Throttle extends Transform {
	private tokens: number;
	private continueReading?: () => void;
	private updated = Date.now();
	private timer?: ReturnType<typeof setTimeout>;
	constructor(private readonly rate: number) {
		super();
		this.tokens = rate / 10;
	}
	override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
		let offset = 0;
		const pump = () => {
			const now = Date.now();
			this.tokens = Math.min(this.rate / 10, this.tokens + ((now - this.updated) * this.rate) / 1000);
			this.updated = now;
			const count = Math.min(chunk.length - offset, Math.floor(this.tokens));
			if (count > 0) {
				const accepted = this.push(chunk.subarray(offset, offset + count));
				offset += count;
				this.tokens -= count;
				if (!accepted && offset < chunk.length) {
					this.continueReading = pump;
					return;
				}
			}
			if (offset === chunk.length) callback();
			else this.timer = setTimeout(pump, 10);
		};
		pump();
	}
	override _read(size: number): void {
		super._read(size);
		const resume = this.continueReading;
		this.continueReading = undefined;
		resume?.();
	}
	override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
		clearTimeout(this.timer);
		this.continueReading = undefined;
		callback(error);
	}
}
