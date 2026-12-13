/**
 * Self-contained ESM worker source spawned with `new Worker(WORKER_SOURCE, { eval: true })`.
 * Uses only Node built-ins so it works identically under tsx, vitest, Electron, and bundled builds.
 */
export const WORKER_SOURCE = `
import { parentPort } from "node:worker_threads";
import { createContext, runInContext } from "node:vm";

const GUEST_PRELUDE = ${JSON.stringify(String.raw`(hostBridge => {
  const parse = JSON.parse, stringify = JSON.stringify;
  const GuestError = Error, define = Object.defineProperty;

  class ToolCallError extends GuestError {
    constructor(toolName, message) {
      super(message);
      this.name = "ToolCallError";
      this.toolName = toolName;
    }
  }

  const bridge = (kind, payload) => {
    const err = hostBridge(kind, payload);
    if (err !== undefined) throw new GuestError(err);
  };

  const state = Object.create(null);
  const kinds = new Map();
  const inspectMeta = new WeakMap();
  let stored = new Map();
  const pending = new Map();
  let nextCallId = 0;
  let tools = Object.freeze(Object.create(null));
  let metadata = Object.freeze([]);
  let activeErrorClass = "Error";

  const describeError = (e) => {
    try {
      return e instanceof GuestError ? String(e.name) + ": " + String(e.message) : String(e);
    } catch {
      return "The script threw a value that cannot be described";
    }
  };

  const formatPlain = (value) => {
    if (typeof value === "string") return value;
    if (value instanceof GuestError) return describeError(value);
    try {
      return stringify(value, (_, v) => typeof v === "bigint" ? String(v) + "n" : v, 2) ?? String(value);
    } catch {
      return String(value);
    }
  };

  const getUnchangedInspectMeta = (value) => {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return undefined;
    const meta = inspectMeta.get(value);
    if (!meta) return undefined;
    try {
      if (stringify(value) === meta.snapshot) return meta;
    } catch {
      return undefined;
    }
    return undefined;
  };

  const extractImage = (value) => {
    if (!value || typeof value !== "object") return undefined;
    if (value.type === "image" && typeof value.data === "string" && typeof value.mimeType === "string") {
      const raw = value.data.startsWith("data:") ? value.data.replace(/^data:[^;]+;base64,/, "") : value.data;
      return { data: raw, mimeType: value.mimeType, detail: typeof value.detail === "string" ? value.detail : undefined };
    }
    if (typeof value.image_url === "string") {
      const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i.exec(value.image_url);
      if (m) return { data: m[2], mimeType: m[1], detail: typeof value.detail === "string" ? value.detail : undefined };
    }
    return undefined;
  };

  const emitText = (s) => bridge("text", String(s));

  const emitImage = (value, detail) => {
    let img = extractImage(value);
    if (!img && typeof value === "string") {
      const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([a-z0-9+/=]+)$/i.exec(value);
      if (m) img = { data: m[2], mimeType: m[1], detail };
    }
    if (!img) throw new TypeError("image expects base64 image data or an image block");
    const chosenDetail = detail ?? img.detail ?? "high";
    bridge("image", stringify({ data: img.data, mimeType: img.mimeType, detail: chosenDetail }));
  };

  const text = (value) => {
    const meta = getUnchangedInspectMeta(value);
    if (meta) {
      if (meta.text) emitText(meta.text);
      return;
    }
    emitText(formatPlain(value));
  };

  const inspect = (...values) => {
    if (values.length === 0) return;
    let buffer = [];
    const flushBuffer = () => {
      if (buffer.length > 0) {
        emitText(buffer.join(" "));
        buffer = [];
      }
    };
    for (const v of values) {
      const meta = getUnchangedInspectMeta(v);
      if (meta?.blocks !== undefined) {
        flushBuffer();
        content(meta.blocks);
        continue;
      }
      if (meta?.text !== undefined) {
        flushBuffer();
        if (meta.text.length > 0) emitText(meta.text);
        continue;
      }
      const img = extractImage(v);
      if (img) {
        flushBuffer();
        emitImage(img, img.detail);
        continue;
      }
      buffer.push(formatPlain(v));
    }
    flushBuffer();
  };

  const content = (blocks) => {
    const list = getUnchangedInspectMeta(blocks)?.blocks ?? (Array.isArray(blocks) ? blocks : [blocks]);
    for (const block of list) {
      if (!block || typeof block !== "object") {
        text(block);
        continue;
      }
      if (block.type === "text" && typeof block.text === "string") {
        emitText(block.text);
      } else if (block.type === "image") {
        emitImage(block);
      } else {
        text(block);
      }
    }
  };

  const publish = (name, kind, value) => {
    state[name] = value;
    if (kind !== "mutated" || !kinds.has(name)) {
      kinds.set(name, kind);
    }
  };

  const summarizeValue = (v) => {
    if (v === null) return "null";
    if (v === undefined) return "undefined";
    const t = typeof v;
    if (t === "string") return "string(" + v.length + ")";
    if (t === "number" || t === "boolean" || t === "bigint") return t;
    if (t === "function") return "function";
    if (Array.isArray(v)) return "Array(" + v.length + ")";
    try {
      const keys = Object.keys(v);
      return "Object(" + keys.length + " keys)";
    } catch {
      return "object";
    }
  };

  const helpers = {
    text,
    image: emitImage,
    content,
    inspect,
    ToolCallError,
    exit: () => {
      const err = new GuestError("exit");
      err.name = "VmExit";
      throw err;
    },
    store: (key, value) => {
      if (typeof key !== "string") throw new TypeError("store key must be a string");
      const json = value === undefined ? undefined : stringify(value);
      if (value !== undefined && json === undefined) throw new TypeError("store expects JSON-compatible data");
      if (json !== undefined && json.length > 262144) throw new Error("Stored value is too large");
      let size = json === undefined ? 0 : key.length + json.length;
      for (const [k, v] of stored) if (k !== key) size += k.length + v.length;
      if (size > 1048576) throw new Error("Store is full; delete keys with store(key, undefined)");
      if (json === undefined) stored.delete(key);
      else stored.set(key, json);
      bridge("store", stringify({ key, json }));
    },
    load: (key) => {
      if (typeof key !== "string") throw new TypeError("load key must be a string");
      const json = stored.get(key);
      return json === undefined ? undefined : parse(json);
    },
    console: Object.freeze(Object.fromEntries(
      ["log", "info", "warn", "error", "debug"].map((lvl) => [
        lvl,
        (...args) => bridge("console", args.map(formatPlain).join(" ")),
      ])
    )),
  };

  for (const [name, value] of Object.entries(helpers)) {
    define(globalThis, name, { value, configurable: false, writable: false });
  }
  define(globalThis, "tools", { get: () => tools, configurable: false });
  define(globalThis, "ALL_TOOLS", { get: () => metadata, configurable: false });

  return Object.freeze({
    configure(toolsJson, errorClass, prefixesJson, storedJson, enableNotify) {
      stored = new Map(parse(storedJson));
      if (enableNotify) {
        define(globalThis, "notify", { configurable: true, value: value => {
          const meta = getUnchangedInspectMeta(value);
          const message = meta ? meta.text ?? "" : formatPlain(value);
          bridge("notify", message.slice(0, 16385));
        } });
      } else {
        delete globalThis.notify;
      }
      activeErrorClass = errorClass === "ToolCallError" ? "ToolCallError" : "Error";
      const defs = parse(toolsJson);
      const table = Object.create(null);
      const bind = name => (...args) => new Promise((resolve, reject) => {
        const arg = args.length <= 1 ? args[0] : args;
        let json = "";
        try {
          json = arg === undefined ? "" : stringify(arg);
        } catch (e) {
          reject(new GuestError("Tool arguments must be JSON-serializable: " + describeError(e)));
          return;
        }
        const id = ++nextCallId;
        pending.set(id, { resolve, reject, toolName: name });
        try {
          bridge("call", stringify({ id, name, json }));
        } catch (e) {
          pending.delete(id);
          reject(e);
        }
      });
      for (const def of defs) {
        define(table, def.exposed, { enumerable: true, value: bind(def.name) });
      }
      const prefixes = parse(prefixesJson);
      Object.freeze(table);
      tools = prefixes.length ? new Proxy(table, {
        get(target, key) {
          if (typeof key !== "string" || key in target) return target[key];
          if (prefixes.some(prefix => key.startsWith(prefix) && key.length > prefix.length)) return bind(key);
        }
      }) : table;
      metadata = Object.freeze(
        defs
          .map((d) => Object.freeze({ name: d.exposed, ...(d.signature ? { signature: d.signature } : {}), description: d.description ?? "", guidelines: Object.freeze(d.guidelines ?? []) }))
      );
    },
    settle(id, valueJson, inspectText, inspectBlocksJson, errorMsg, toolName) {
      const req = pending.get(id);
      if (!req) return;
      pending.delete(id);
      if (errorMsg !== undefined) {
        if (activeErrorClass === "ToolCallError") {
          req.reject(new ToolCallError(toolName || req.toolName, errorMsg));
        } else {
          req.reject(new GuestError(errorMsg));
        }
        return;
      }
      const value = valueJson === "" || valueJson === undefined ? undefined : parse(valueJson);
      if ((typeof inspectText === "string" || inspectBlocksJson !== undefined) && value !== null && typeof value === "object") {
        try {
          const blocks = inspectBlocksJson === undefined ? undefined : parse(inspectBlocksJson);
          inspectMeta.set(value, { snapshot: stringify(value), text: inspectText, blocks });
        } catch {}
      }
      req.resolve(value);
    },
    getState() { return state; },
    getPublish() { return publish; },
    inventory() {
      const out = [];
      for (const name of Object.keys(state)) {
        out.push({ name, kind: kinds.get(name) || "var", summary: summarizeValue(state[name]) });
      }
      return out;
    },
    reset() {
      for (const k of Object.keys(state)) delete state[k];
      kinds.clear();
      stored.clear();
      for (const req of pending.values()) req.reject(new GuestError("VM state reset"));
      pending.clear();
    },
    failAll(message) {
      for (const req of pending.values()) req.reject(new GuestError(message));
      pending.clear();
    },
  });
})`)};

const context = createContext(Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});

const factory = runInContext(GUEST_PRELUDE, context, { filename: "vm-codemode-prelude.js" });

let activeRunId = undefined;
let activeStateMode = "stateless";

const formatWorkerError = (err) =>
  err && typeof err === "object" && typeof err.message === "string"
    ? (err.name && err.name !== "Error" ? err.name + ": " + err.message : err.message)
    : String(err);

function send(msg) {
  parentPort?.postMessage(msg);
}

function bridge(kind, payload) {
  if (activeRunId === undefined) throw new Error("Operation requires an active cell");
  switch (kind) {
    case "store": {
      const { key, json } = JSON.parse(payload);
      send({ runId: activeRunId, kind: "store", key, json });
      break;
    }
    case "notify":
      send({ runId: activeRunId, kind: "notify", text: payload });
      break;
    case "text":
      send({ runId: activeRunId, kind: "output", item: { type: "text", text: payload } });
      break;
    case "console":
      send({ runId: activeRunId, kind: "output", item: { type: "console", text: payload } });
      break;
    case "image": {
      const img = JSON.parse(payload);
      send({ runId: activeRunId, kind: "output", item: { type: "image", data: img.data, mimeType: img.mimeType, detail: img.detail } });
      break;
    }
    case "call": {
      const call = JSON.parse(payload);
      send({ runId: activeRunId, kind: "tool_call", callId: call.id, name: call.name, json: call.json });
      break;
    }
    default:
      throw new Error("Unknown bridge kind: " + kind);
  }
}

const control = factory((kind, payload) => {
  try {
    bridge(String(kind), payload === undefined ? "" : String(payload));
    return undefined;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
});

parentPort?.on("message", async (msg) => {
  if (!msg || typeof msg !== "object") return;
  switch (msg.kind) {
    case "run": {
      activeRunId = msg.runId;
      activeStateMode = msg.stateMode;
      try {
        control.configure(msg.toolsJson, msg.errorClass, msg.dynamicPrefixesJson, msg.storedJson, msg.enableNotify);
        const fn = runInContext(msg.code, context, { filename: "vm-codemode-cell.js" });
        const result = msg.stateMode === "scoped-repl"
          ? await fn(control.getState(), control.getPublish())
          : await fn();
        let valueJson = undefined;
        if (!msg.discardReturn && result !== undefined) {
          try {
            valueJson = JSON.stringify(result);
          } catch {
            valueJson = JSON.stringify(String(result));
          }
        }
        const bindings = msg.stateMode === "scoped-repl" ? control.inventory() : [];
        if (activeRunId === msg.runId) {
          activeRunId = undefined;
          send({ runId: msg.runId, kind: "done", valueJson, bindings });
        }
      } catch (err) {
        const isExit = Boolean(err && typeof err === "object" && err.name === "VmExit");
        const bindings = msg.stateMode === "scoped-repl" ? control.inventory() : [];
        if (activeRunId === msg.runId) {
          activeRunId = undefined;
          if (isExit) {
            send({ runId: msg.runId, kind: "done", valueJson: undefined, bindings });
          } else {
            send({ runId: msg.runId, kind: "error", error: formatWorkerError(err), bindings });
          }
        }
      }
      break;
    }
    case "tool_result": {
      control.settle(msg.callId, msg.valueJson, msg.inspectText, msg.inspectBlocksJson, msg.error, msg.toolName);
      break;
    }
    case "cancel": {
      control.failAll(msg.reason || "Cancelled");
      break;
    }
    case "reset": {
      control.reset();
      send({ kind: "reset_done" });
      break;
    }
  }
});

process.on("unhandledRejection", (reason) => {
  if (activeRunId === undefined) return;
  send({
    runId: activeRunId,
    kind: "output",
    item: { type: "console", text: "[unhandledRejection] " + formatWorkerError(reason) },
  });
});

process.on("uncaughtException", (err) => {
  if (activeRunId === undefined) return;
  const runId = activeRunId;
  activeRunId = undefined;
  const bindings = activeStateMode === "scoped-repl" ? control.inventory() : [];
  send({ runId, kind: "error", error: formatWorkerError(err), bindings });
});
`;
