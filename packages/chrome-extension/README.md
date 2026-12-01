# Argon Chrome Extension

Manifest V3 extension that connects a user-selected Chrome tab to Argon's `ExtensionBridgeServer` using `chrome.debugger`, avoiding the need to expose `--remote-debugging-port=9222`.

## Load unpacked in Chrome

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `packages/chrome-extension`.
3. Click the extension icon, enter the Argon bridge port and token, and click **Attach Active Tab**.
