import type { ImageData } from "@argon/shared";
import { Copy, Download, Loader2, XIcon } from "lucide-react";
import { type ReactElement, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { t } from "@/i18n";
import { copyImageToClipboard, saveImage } from "@/lib/image-actions";
import { cn } from "@/lib/utils";
import { getClient } from "@/stores/app";

export const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function toDataUrl(image: ImageData): string {
	return `data:${image.mimeType};base64,${image.data}`;
}

export function readFileAsBase64(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => {
			const result = String(reader.result ?? "");
			resolve(result.slice(result.indexOf(",") + 1));
		};
		reader.onerror = () => reject(reader.error ?? new Error(t("images.readFailed")));
		reader.readAsDataURL(file);
	});
}

// Images never change once written, so fetched ones are cached for the page's lifetime.
const cache = new Map<string, Promise<ImageData[]>>();

function loadImages(sessionId: string, ref: { toolCallId?: string; itemId?: string }): Promise<ImageData[]> {
	const key = `${sessionId}:${ref.toolCallId ?? ""}:${ref.itemId ?? ""}`;
	let pending = cache.get(key);
	if (!pending) {
		pending = getClient()
			.request("sessions.getImages", { sessionId, ...ref })
			.then((r) => r.images);
		// Do not cache failures or empty answers (the entry may not be written yet).
		pending.then(
			(images) => images.length === 0 && cache.delete(key),
			() => cache.delete(key),
		);
		cache.set(key, pending);
	}
	return pending;
}

function isInsideContextMenu(target: EventTarget | null): boolean {
	return target instanceof Element && target.closest('[data-slot="context-menu-content"]') !== null;
}

export function ImageContextMenu({
	src,
	filename,
	children,
}: {
	src: string;
	filename?: string;
	children: ReactElement;
}) {
	const { t } = useTranslation();

	const handleCopy = useCallback(() => {
		void copyImageToClipboard(src).then(
			() => toast(t("images.copied")),
			() => toast.error(t("images.copyFailed")),
		);
	}, [src, t]);

	const handleSave = useCallback(() => {
		void saveImage(src, filename).catch(() => toast.error(t("images.saveFailed")));
	}, [src, filename, t]);

	return (
		<ContextMenu>
			<ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
			<ContextMenuContent onClick={(e) => e.stopPropagation()}>
				<ContextMenuItem onSelect={handleCopy}>
					<Copy />
					{t("images.copy")}
				</ContextMenuItem>
				<ContextMenuItem onSelect={handleSave}>
					<Download />
					{t("images.save")}
				</ContextMenuItem>
			</ContextMenuContent>
		</ContextMenu>
	);
}

export function Thumbnail({
	src,
	filename,
	className,
	imgClassName,
}: {
	src: string;
	filename?: string;
	className?: string;
	imgClassName?: string;
}) {
	const { t } = useTranslation();
	const [open, setOpen] = useState(false);

	const handleCopy = useCallback(() => {
		void copyImageToClipboard(src).then(
			() => toast(t("images.copied")),
			() => toast.error(t("images.copyFailed")),
		);
	}, [src, t]);

	const handleSave = useCallback(() => {
		void saveImage(src, filename).catch(() => toast.error(t("images.saveFailed")));
	}, [src, filename, t]);

	return (
		<>
			<ImageContextMenu src={src} filename={filename}>
				<button
					type="button"
					onClick={() => setOpen(true)}
					className={cn("overflow-hidden rounded-lg border bg-muted", className)}
				>
					<img src={src} alt="" className={cn("size-full object-cover", imgClassName)} />
				</button>
			</ImageContextMenu>
			<Dialog open={open} onOpenChange={setOpen}>
				<DialogContent
					showCloseButton={false}
					className="max-w-[90vw] gap-2 p-2 sm:max-w-[90vw]"
					onPointerDownOutside={(e) => {
						if (isInsideContextMenu(e.target)) e.preventDefault();
					}}
					onInteractOutside={(e) => {
						if (isInsideContextMenu(e.target)) e.preventDefault();
					}}
					onKeyDown={(e) => {
						if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "c") {
							e.preventDefault();
							handleCopy();
						}
					}}
				>
					<DialogTitle className="sr-only">{t("images.alt")}</DialogTitle>
					<div className="flex items-center justify-end gap-1">
						<Button
							variant="ghost"
							size="icon-sm"
							title={t("images.copy")}
							aria-label={t("images.copy")}
							onClick={handleCopy}
						>
							<Copy />
						</Button>
						<Button
							variant="ghost"
							size="icon-sm"
							title={t("images.save")}
							aria-label={t("images.save")}
							onClick={handleSave}
						>
							<Download />
						</Button>
						<DialogClose asChild>
							<Button variant="ghost" size="icon-sm" title={t("common.close")} aria-label={t("common.close")}>
								<XIcon />
							</Button>
						</DialogClose>
					</div>
					<ImageContextMenu src={src} filename={filename}>
						<img src={src} alt="" className="max-h-[82vh] w-full object-contain" />
					</ImageContextMenu>
				</DialogContent>
			</Dialog>
		</>
	);
}

/** Images stored in the session (tool result or user message), loaded from the backend on demand. */
export function SessionImages({
	sessionId,
	toolCallId,
	itemId,
	count,
	className,
	large = false,
}: {
	sessionId: string;
	toolCallId?: string;
	itemId?: string;
	count: number;
	className?: string;
	/** Natural aspect ratio at a readable size (generated images) instead of small cropped thumbnails. */
	large?: boolean;
}) {
	const { t } = useTranslation();
	const [images, setImages] = useState<ImageData[]>();
	useEffect(() => {
		let cancelled = false;
		loadImages(sessionId, { toolCallId, itemId }).then(
			(result) => !cancelled && setImages(result),
			() => !cancelled && setImages([]),
		);
		return () => {
			cancelled = true;
		};
	}, [sessionId, toolCallId, itemId]);

	if (images === undefined) {
		return (
			<div className={cn("flex items-center gap-1.5 text-xs text-muted-foreground", className)}>
				<Loader2 className="size-3 animate-spin" /> {t("images.loadingCount", { count })}
			</div>
		);
	}
	if (images.length === 0) {
		return <p className={cn("text-xs text-muted-foreground", className)}>{t("images.count", { count })}</p>;
	}
	return (
		<div className={cn("flex flex-wrap gap-2", className)}>
			{images.map((image, i) => (
				<Thumbnail
					// biome-ignore lint/suspicious/noArrayIndexKey: images are positional
					key={i}
					src={toDataUrl(image)}
					className={large ? "max-w-sm" : "h-24 max-w-48"}
					imgClassName={large ? "h-auto max-h-96 object-contain" : undefined}
				/>
			))}
		</div>
	);
}
