// Workspaces without their own config also discover this file. Only root runs
// bypass the backend's own storage isolation when running backend tests.
export default {
	test: { setupFiles: process.cwd() === import.meta.dirname ? ["./packages/backend/test/isolate-storage.ts"] : [] },
};
