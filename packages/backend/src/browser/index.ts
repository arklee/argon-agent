export {
	BrowserController,
	type BrowserControllerOptions,
	type ConsoleEntry,
	type NetworkEntry,
	type TabInfo,
} from "./controller.ts";
export { createBrowserExtension, isReadOnlyBrowserCall, READ_ONLY_BROWSER_ACTIONS } from "./extension.ts";
export { ExtensionBridgeServer } from "./extension-bridge.ts";
export {
	acquireSharedBrowser,
	type BrowserConnection,
	type BrowserConnectOptions,
	type BrowserProvider,
	type BrowserProviderKind,
	CdpBrowserProvider,
	type ChromeExtensionBridge,
	ChromeExtensionBrowserProvider,
	createBrowserProvider,
	defaultProfileDir,
	ProfileBrowserProvider,
} from "./provider.ts";
export {
	annotateAriaSnapshot,
	capturePageSnapshot,
	type ElementRef,
	resolveRefLocator,
	type SnapshotResult,
} from "./snapshot.ts";
