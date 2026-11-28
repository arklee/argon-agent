export class CliError extends Error {
	constructor(
		readonly exitCode: number,
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}
