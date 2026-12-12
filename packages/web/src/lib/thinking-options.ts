import { type ModelInfo, type ModelRef, THINKING_LEVELS, type ThinkingLevel } from "@argon/shared";

/** Only trust an exact catalog match. An inherited model or ambiguous agent spec can resolve differently at runtime. */
export function thinkingOptions(
	models: readonly ModelInfo[],
	model: ModelRef | string | undefined,
	saved: ThinkingLevel | undefined,
	global = false,
) {
	const supported = models.find((m) =>
		typeof model === "string"
			? `${m.provider}/${m.id}` === model.trim()
			: m.provider === model?.provider && m.id === model.id,
	)?.thinkingLevels;
	const levels = global || !supported?.length ? THINKING_LEVELS : supported;
	const unsupported = saved && supported?.length && !supported.includes(saved) ? saved : undefined;
	// Keep a stale selection visible in the trigger without offering it for new picks.
	return {
		levels: unsupported && !levels.some((level) => level === unsupported) ? [unsupported, ...levels] : levels,
		unsupported,
	};
}
