const portInput = document.getElementById("port");
const tokenInput = document.getElementById("token");
const toggleBtn = document.getElementById("toggle");
const statusEl = document.getElementById("status");

let isConnected = false;

async function refresh() {
	const saved = await chrome.storage.local.get(["port", "token"]);
	if (saved.port) portInput.value = saved.port;
	if (saved.token) tokenInput.value = saved.token;

	const res = await chrome.runtime.sendMessage({ type: "status" });
	isConnected = Boolean(res?.connected);
	toggleBtn.textContent = isConnected ? "Disconnect Tab" : "Attach Active Tab";
	statusEl.textContent = isConnected ? `Connected (Tab #${res.tabId})` : "Disconnected";
}

toggleBtn.addEventListener("click", async () => {
	if (isConnected) {
		await chrome.runtime.sendMessage({ type: "disconnect" });
		await refresh();
		return;
	}
	const port = Number(portInput.value);
	const token = tokenInput.value.trim();
	if (!port || !token) {
		statusEl.textContent = "Please enter port and token.";
		return;
	}
	await chrome.storage.local.set({ port, token });
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	if (!tab?.id) {
		statusEl.textContent = "No active tab found.";
		return;
	}
	const res = await chrome.runtime.sendMessage({ type: "connect", port, token, tabId: tab.id });
	statusEl.textContent = res?.ok ? `Connected (Tab #${tab.id})` : `Error: ${res?.error ?? "unknown"}`;
	await refresh();
});

refresh();
