import { cjk } from "@streamdown/cjk";
import { code } from "@streamdown/code";
import { createMathPlugin } from "@streamdown/math";
import "katex/dist/katex.min.css";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { type Components, defaultComponents, defaultRehypePlugins, Streamdown } from "streamdown";
import { openFileInPanel } from "@/components/FileLink";
import { RenderBoundary } from "@/components/RenderBoundary";
import { t } from "@/i18n";
import { fileLinkTarget, rehypeFileLinks } from "@/lib/file-links";
import { normalizeMath } from "@/lib/math-delimiters";
import { useSmoothText } from "@/lib/smooth-text";
import { useApp } from "@/stores/app";
import { useActiveConnection } from "@/stores/desktop";

// Single-dollar inline math is on; normalizeMath escapes dollars that do not pair (currency) before parsing.
const plugins = { code, cjk, math: createMathPlugin({ singleDollarTextMath: true }) };
// Code blocks are flat cards without line numbers; copying is enough (see .argon-markdown in index.css).
const controls = { code: { copy: true, download: false } } as const;

// File links are wrapped before Streamdown's sanitize/harden steps would drop them (see file-links.ts).
const rehypePlugins = [rehypeFileLinks, ...Object.values(defaultRehypePlugins)];

/**
 * Streamdown's link, except file links (decisions D22): those open in the file panel, resolved
 * against `cwd` (the active session's when absent), instead of the external-link dialog.
 */
function linkComponents(cwd: string | undefined, remoteName: string | undefined): Components {
	const DefaultLink = defaultComponents.a;
	return {
		a: (props) => {
			const target = typeof props.href === "string" ? fileLinkTarget(props.href) : undefined;
			if (target === undefined) {
				// On a remote environment, localhost is the remote machine; opening it here would show this
				// computer's server instead (docs/remote.md "执行环境与本机边界"). Say so before opening.
				if (remoteName && typeof props.href === "string" && isLoopbackUrl(props.href)) {
					const href = props.href;
					return (
						<button
							type="button"
							data-streamdown="link"
							title={t("markdown.remoteLocalhost", { name: remoteName })}
							onClick={() =>
								toast.warning(t("markdown.remoteLocalhost", { name: remoteName }), {
									duration: 10_000,
									action: { label: t("markdown.openAnyway"), onClick: () => window.open(href, "_blank") },
								})
							}
							className="wrap-anywhere appearance-none text-start font-medium text-primary underline decoration-dashed"
						>
							{props.children}
						</button>
					);
				}
				return DefaultLink ? <DefaultLink {...props} /> : <a {...props} />;
			}
			return (
				<button
					type="button"
					data-streamdown="link"
					title={target}
					onClick={() => openFileInPanel(target, { cwd })}
					className="wrap-anywhere appearance-none text-start font-medium text-primary underline"
				>
					{props.children}
				</button>
			);
		},
	};
}

function isLoopbackUrl(href: string): boolean {
	try {
		const url = new URL(href);
		if (url.protocol !== "http:" && url.protocol !== "https:") return false;
		const host = url.hostname.replace(/^\[|\]$/g, "");
		return (
			host === "localhost" || host.endsWith(".localhost") || host === "0.0.0.0" || host === "::1" || /^127\./.test(host)
		);
	} catch {
		return false;
	}
}

interface MarkdownProps {
	text: string;
	streaming?: boolean;
	/** Base for relative file links; the active session's cwd when absent. */
	cwd?: string;
}

/** Markdown that falls back to plain text if rendering fails (it never takes the transcript down with it). */
export const Markdown = memo(function Markdown(props: MarkdownProps) {
	return (
		<RenderBoundary fallback={() => <p className="argon-markdown whitespace-pre-wrap">{props.text}</p>}>
			<MarkdownContent {...props} />
		</RenderBoundary>
	);
});

function MarkdownContent({ text, streaming, cwd }: MarkdownProps) {
	const { t } = useTranslation();
	const smooth = useSmoothText(text, Boolean(streaming));
	const source = useMemo(() => normalizeMath(smooth.text), [smooth.text]);
	const translations = useMemo(
		() => ({
			...t("markdown", { returnObjects: true }),
			close: t("common.close"),
			mermaidFormatMmd: "MMD",
			mermaidFormatPng: "PNG",
			mermaidFormatSvg: "SVG",
			tableFormatCsv: "CSV",
			tableFormatMarkdown: "Markdown",
			tableFormatTsv: "TSV",
		}),
		[t],
	);
	const remote = useActiveConnection();
	const environmentName = useApp((s) => s.environment?.name);
	const remoteName = remote && remote.kind !== "local" ? (environmentName ?? remote.label) : undefined;
	const components = useMemo(() => linkComponents(cwd, remoteName), [cwd, remoteName]);
	return (
		<Streamdown
			plugins={plugins}
			// Keep the incomplete-markdown handling on while the paced text is still catching up.
			isAnimating={Boolean(streaming) || smooth.pending}
			className="argon-markdown"
			translations={translations}
			controls={controls}
			lineNumbers={false}
			rehypePlugins={rehypePlugins}
			components={components}
		>
			{source}
		</Streamdown>
	);
}
