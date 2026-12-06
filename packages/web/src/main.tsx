import "./i18n";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { applyFonts } from "./lib/fonts";
import { initTheme } from "./lib/theme";
import { registerBuiltinSlots } from "./slots/builtin";
import "./index.css";

// Presentation-only hint from the desktop shell; grants no native capabilities.
const windowChrome = new URLSearchParams(window.location.search).get("windowChrome");
if (windowChrome === "darwin" || windowChrome === "win32" || windowChrome === "linux")
	document.documentElement.dataset.windowChrome = windowChrome;
// macOS keeps its native overlay scrollbars; other platforms get the slim styled ones from index.css.
const platform =
	(navigator as Navigator & { userAgentData?: { platform: string } }).userAgentData?.platform ?? navigator.platform;
if (/mac/i.test(platform)) document.documentElement.dataset.platform = "mac";
// The native material shows through only while the window is focused; unfocused, the sidebar is solid again.
if (new URLSearchParams(window.location.search).get("windowMaterial") === "1") {
	const root = document.documentElement;
	const sync = () => {
		if (document.hasFocus()) root.dataset.windowMaterial = "";
		else delete root.dataset.windowMaterial;
	};
	window.addEventListener("focus", sync);
	window.addEventListener("blur", sync);
	sync();
}

applyFonts();
initTheme();
registerBuiltinSlots();

createRoot(document.getElementById("root")!).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
