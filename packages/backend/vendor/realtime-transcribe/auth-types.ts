/** Argon-owned auth boundary; credential resolution stays in backend/src. */
export interface TranscriptionAuth {
	headers: Headers;
	officialCodex: boolean;
	loginFailure?(): Error;
	env?: Record<string, string>;
}
