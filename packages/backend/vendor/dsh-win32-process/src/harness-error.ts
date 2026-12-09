export class HarnessError extends Error {
	readonly code: string;

	constructor(message: string, code: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "HarnessError";
		this.code = code;
	}
}
