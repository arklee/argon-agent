// Direct Vitest runs from the repository root bypass workspace configs.
export default {
	test: { setupFiles: ["./packages/backend/test/isolate-storage.ts"] },
};
