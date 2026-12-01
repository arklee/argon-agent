/**
 * Argon Chrome Extension Service Worker.
 * Relays CDP commands from Argon's local ExtensionBridgeServer to a user-selected tab via chrome.debugger.
 */

let ws = null;
let attachedTabId = null;

function sendJson(payload) {
	if (ws && ws.readyState === WebSocket.OPEN) {
		ws.send(JSON.stringify(payload));
	}
}

chrome.debugger.onEvent.addListener((source, method, params) => {
	if (source.tabId !== attachedTabId) return;
	sendJson({ method, params });
});

chrome.debugger.onDetach.addListener((source) => {
	if (source.tabId === attachedTabId) {
		attachedTabId = null;
		ws?.close();
		ws = null;
	}
});

async function connectToArgon(port, token, tabId) {
	await disconnect();
	await chrome.debugger.attach({ tabId }, "1.3");
	attachedTabId = tabId;

	const url = `ws://127.0.0.1:${port}/extension?token=${encodeURIComponent(token)}`;
	await new Promise((resolve, reject) => {
		const socket = new WebSocket(url);
		socket.onopen = () => {
			ws = socket;
			resolve();
		};
		socket.onerror = () => reject(new Error("Failed to connect to Argon bridge"));
		socket.onclose = () => {
			if (ws === socket) ws = null;
		};
		socket.onmessage = async (event) => {
			let msg;
			try {
				msg = JSON.parse(event.data);
			} catch {
				return;
			}
			if (!msg.method || attachedTabId == null) return;
			try {
				const result = await chrome.debugger.sendCommand({ tabId: attachedTabId }, msg.method, msg.params ?? {});
				sendJson({ id: msg.id, result: result ?? {} });
			} catch (err) {
				sendJson({ id: msg.id, error: { code: -32000, message: String(err?.message ?? err) } });
			}
		};
	});
}

async function disconnect() {
	if (ws) {
		ws.close();
		ws = null;
	}
	if (attachedTabId != null) {
		await chrome.debugger.detach({ tabId: attachedTabId }).catch(() => {});
		attachedTabId = null;
	}
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
	if (msg.type === "status") {
		sendResponse({ connected: Boolean(ws && ws.readyState === WebSocket.OPEN), tabId: attachedTabId });
		return false;
	}
	if (msg.type === "connect") {
		connectToArgon(msg.port, msg.token, msg.tabId)
			.then(() => sendResponse({ ok: true }))
			.catch((err) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
		return true;
	}
	if (msg.type === "disconnect") {
		disconnect().then(() => sendResponse({ ok: true }));
		return true;
	}
	return false;
});
