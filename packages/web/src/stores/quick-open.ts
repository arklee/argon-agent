import { create } from "zustand";

/** Whether Quick Open (decisions D43) is showing. Separate from the component so shortcuts.ts avoids an import cycle. */
export const useQuickOpenRequest = create<{ open: boolean; setOpen(open: boolean): void }>((set) => ({
	open: false,
	setOpen: (open) => set({ open }),
}));
