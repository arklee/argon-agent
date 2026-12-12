/** Session pages overlay the native main pane. History stores no session state or live plugin handles. */
export interface MainPage {
	readonly sessionId: string;
	readonly tab: string;
	/** The side panel covered the main pane when the user expanded this tab. */
	readonly overlay: boolean;
}

export type MainHistory = readonly MainPage[];

export function currentPage(history: MainHistory, sessionId: string | undefined) {
	return history.findLast((page) => page.sessionId === sessionId);
}

export function pushPage(history: MainHistory, page: MainPage): MainHistory {
	if (currentPage(history, page.sessionId)?.tab === page.tab) return history;
	const previous = history.filter((item) => item.sessionId !== page.sessionId || item.tab !== page.tab);
	return [...previous, page];
}

/** A late action from a previous mount must not dismiss an entry opened since. */
export function popPage(history: MainHistory, page: MainPage): MainHistory {
	if (currentPage(history, page.sessionId) !== page) return history;
	return history.filter((item) => item !== page);
}

export function withoutSession(history: MainHistory, sessionId: string): MainHistory {
	return currentPage(history, sessionId) ? history.filter((page) => page.sessionId !== sessionId) : history;
}
