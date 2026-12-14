import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
	animationFor,
	indexedDbSkinStore,
	type PetPackage,
	type PetState,
	type SkinFrame,
	type SkinManifest,
	type SkinStore,
} from "./package/index.ts";
import { defaultSkin, moods } from "./skin.ts";

/** A skin ready to draw: its manifest and a URL per file (object URLs for imported skins). */
export interface LoadedSkin {
	id: string;
	manifest: SkinManifest;
	urls: Readonly<Record<string, string>>;
}

export const BUILTIN_SKIN = "argon";
export const builtinSkin: LoadedSkin = {
	id: BUILTIN_SKIN,
	manifest: {
		version: 1,
		name: "Argon",
		size: { width: 96, height: 96 },
		states: {
			idle: { kind: "image", file: "idle" },
			...Object.fromEntries(moods.map((mood) => [mood, { kind: "image", file: mood }])),
		},
	},
	urls: defaultSkin.states,
};

// Imported skins live in this browser's IndexedDB, never in backend files (boundary 1).
let store: SkinStore | undefined;
export function skinStore(): SkinStore {
	store ??= indexedDbSkinStore();
	return store;
}

/** Bumped on import and delete, so lists and the pet itself reload. */
let revision = 0;
const listeners = new Set<() => void>();
export function skinsChanged() {
	revision++;
	for (const listener of listeners) listener();
}
export function useSkinsRevision(): number {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => revision,
	);
}

export function loadPackage(id: string, pkg: PetPackage): LoadedSkin & { revoke(): void } {
	const urls: Record<string, string> = {};
	for (const [name, file] of Object.entries(pkg.files)) {
		// Copy into a plain ArrayBuffer: Blob parts must not be views on shared memory.
		urls[name] = URL.createObjectURL(new Blob([file.bytes.slice()], { type: file.type }));
	}
	return {
		id,
		manifest: pkg.manifest,
		urls,
		revoke: () => {
			for (const url of Object.values(urls)) URL.revokeObjectURL(url);
		},
	};
}

/** The chosen skin; the built-in one while loading, and when the chosen one is gone or unreadable. */
export function useSkin(id: string): LoadedSkin {
	const version = useSkinsRevision();
	const [skin, setSkin] = useState<LoadedSkin>(builtinSkin);
	// biome-ignore lint/correctness/useExhaustiveDependencies: version reloads the skin after an import or delete.
	useEffect(() => {
		if (id === BUILTIN_SKIN) {
			setSkin(builtinSkin);
			return;
		}
		let live = true;
		let loaded: ReturnType<typeof loadPackage> | undefined;
		skinStore()
			.get(id)
			.then(
				(stored) => {
					if (!live) return;
					if (!stored) return setSkin(builtinSkin);
					loaded = loadPackage(id, stored.pkg);
					setSkin(loaded);
				},
				() => live && setSkin(builtinSkin),
			);
		return () => {
			live = false;
			// Let the old URLs outlive this render; the next skin is already set by then.
			const old = loaded;
			if (old) setTimeout(() => old.revoke(), 1000);
		};
	}, [id, version]);
	return skin;
}

const reducedMotion = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Draw one state of a skin inside a box of the given size, keeping its aspect ratio. */
export function SkinView({
	skin,
	state,
	width,
	height,
	className,
}: {
	skin: LoadedSkin;
	state: PetState;
	width: number;
	height: number;
	className?: string;
}) {
	const animation = animationFor(skin.manifest, state);
	const url = skin.urls[animation.file];
	if (!url) return null;
	if (animation.kind === "image") {
		return (
			<img src={url} alt="" draggable={false} className={className} style={{ width, height, objectFit: "contain" }} />
		);
	}
	return (
		<Sprite
			key={`${skin.id}:${state}`}
			url={url}
			frames={animation.frames}
			direction={animation.direction}
			width={width}
			height={height}
			className={className}
		/>
	);
}

function Sprite({
	url,
	frames,
	direction,
	width,
	height,
	className,
}: {
	url: string;
	frames: readonly SkinFrame[];
	direction: "forward" | "reverse" | "pingpong";
	width: number;
	height: number;
	className?: string;
}) {
	const order = useMemo(() => {
		const forward = frames.map((_, i) => i);
		if (direction === "reverse") return forward.reverse();
		if (direction === "pingpong" && frames.length > 2) return [...forward, ...forward.slice(1, -1).reverse()];
		return forward;
	}, [frames, direction]);
	const [step, setStep] = useState(0);
	const index = order[step % order.length] ?? 0;
	const frame = frames[index];
	useEffect(() => {
		if (order.length < 2 || reducedMotion()) return;
		const timer = setTimeout(() => setStep((s) => (s + 1) % order.length), frame?.duration ?? 100);
		return () => clearTimeout(timer);
	}, [order, frame]);
	if (!frame) return null;
	const scale = Math.min(width / frame.w, height / frame.h);
	return (
		<div className={className} style={{ width, height, display: "grid", placeItems: "center" }}>
			<div
				style={{
					width: frame.w,
					height: frame.h,
					backgroundImage: `url("${url}")`,
					backgroundPosition: `-${frame.x}px -${frame.y}px`,
					backgroundRepeat: "no-repeat",
					transform: `scale(${scale})`,
					// Pixel art stays crisp when blown up.
					imageRendering: scale >= 2 ? "pixelated" : "auto",
				}}
			/>
		</div>
	);
}
