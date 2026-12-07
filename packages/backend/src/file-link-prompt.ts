import type { InlineExtension } from "@earendil-works/pi-coding-agent";

export const FILE_LINK_PROMPT =
	"When referencing files, format them as Markdown links using paths relative to the current working directory (e.g., `[filename.ts](path/to/filename.ts)` or `[D22](docs/decisions/D22-file-links.md)`). Append `#L10` or `#L10-L20` when pointing to specific lines. Do not wrap file links in backticks.";

/** Adds workspace file link formatting rules to the main session's system prompt. */
export function createFileLinkPromptExtension(): InlineExtension {
	return {
		name: "argon-file-link-prompt",
		hidden: true,
		factory(pi) {
			pi.on("before_agent_start", (event) => {
				// A forced prompt (e.g. a preset's `prompt.force`) ignores sections, so append to it instead.
				const forced = event.systemPromptOptions.forceSystemPrompt;
				if (forced !== undefined) {
					return { systemPrompt: forced ? `${forced}\n\n${FILE_LINK_PROMPT}` : FILE_LINK_PROMPT };
				}
				event.systemPromptOptions.sections.file_links = FILE_LINK_PROMPT;
			});
		},
	};
}
