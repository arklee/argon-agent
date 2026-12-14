---
name: argon-extension
description: Write a pi extension that adds GUI to Argon and talks to it. Use for extensions, plugins, floating windows, desktop overlays, custom pet behavior, reminder channels, approval cards, side panel tabs, settings, composer buttons, status bars, read-only conversations, subagent views, or custom tool and message renderers.
---

# Writing an Argon extension

Argon runs pi extensions. An Argon extension is an ordinary pi extension whose GUI half is declared over `pi.events`.

## Read first

- pi extensions in general: pi's own documentation (`docs/extensions.md`, linked from your system prompt). Read it before writing the backend half.
- Argon's GUI API: [references/extension-ui.md](references/extension-ui.md) (in Chinese; the code is the contract).
- Types: [references/argon-extension.d.ts](references/argon-extension.d.ts).
- Start from [references/argon-ui-counter/](references/argon-ui-counter/): `index.ts` (backend), `client.js` (sandbox), `ui.mjs` (legacy trusted module). Point `module` at [scoped.mjs](references/argon-ui-counter/scoped.mjs) instead for the new scoped API.
- See [conversation.mjs](references/argon-ui-counter/conversation.mjs) for a read-only conversation driven by the extension's state.

## Decide before writing

1. **Where it goes.** Ask the user: all projects → `~/.argon/agent/extensions/<name>/` (or `$ARGON_HOME/agent/extensions` if set); one project → `<project>/.argon/extensions/<name>/` (loads only in trusted projects). Never write to pi CLI directories (`~/.pi`) unless the user asks.
2. **Which machine a capability belongs to.** The extension's backend half runs where Argon's backend runs, which may be a remote server. Files, commands and model/API calls belong there. Microphone, camera, clipboard and anything about the user's own screen belong to the user's computer: do them in the trusted module (browser APIs), and send results to the backend with `call()`. For system notifications, emit `argon:notifications:show` / `argon:notifications:close` from the backend instead. No GUI module or handshake needed. See the [contract](references/extension-ui.md#系统通知) and [command example](references/argon-notifications/index.ts).
3. **Which frontend.** Prefer a trusted module (`module`): it uses the app's own components and can use every slot. Add a sandboxed script (`path`) only if the user wants it to work with UI trust turned off; it supports only `sidePanel.tab` and `settings.section`.

## Rules that are easy to miss

- Make the extension a **directory** with a single entry `index.ts`. pi loads every `.js`/`.ts` file directly inside an extensions directory, so a loose browser file would run as Node code.
- Declare the client and handlers inside `pi.events.on("argon:ui:hello", …)` after every reload. Check `hello.scope ?? "session"`; the global host is separate and should not run session-only code. Always send `contributes: []` for a module without a sandbox script. Keep pi CLI behaviour independent of this handshake.
- In `activate(host)` prefer `host.gui.add`. If `!host.gui`, return or use only the legacy API. Components receive `{ scope }`: use `scope.extension.useState/useEvent/call` together, not the legacy implicit target. Choose `scope: "global"` or `"session"` for settings. Stop async UI work on `scope.signal`; never retry an unknown outcome automatically.
- Frontend files: no `import` statements at all. In a trusted module, React and components come from `host` (`host.React`, `host.ui`); never bundle React. Write `const h = host.React.createElement` by hand rather than adding a bundler for one extension.
- Styling: only Tailwind classes the app already uses take effect. Register CSS for your own prefixed classes with `gui.styles?.add(css)` during activation, or use inline `style`. Use theme variables (`var(--border)`, `var(--muted-foreground)`, …) for light and dark modes.
- Everything crossing `call`, state and events must be JSON. `call` times out after 60 s.
- Paths in `argon:ui:client` are absolute paths on the backend machine: build them with `fileURLToPath(new URL("./ui.mjs", import.meta.url))`.
- Titles are shown as written; Argon does not translate them. Match the user's language.
- Namespace: `author.extension`, stable across versions.

## Tools registered asynchronously (pi 1.10+)

Register ordinary tools immediately, independently of the GUI handshake. If tools are still being discovered, call `pi.registerPendingNamespace({ name: "catalog" }, ready)` when discovery starts. Name the tools `catalog__<tool>`; resolve `ready` only after calling `pi.registerTool` for them, or reject it with the reason discovery failed. Declare the namespace again for a new attempt. This is a tool namespace, not the GUI event namespace.

Native codemode now returns `[]` from `reachesTools`. Do not wait for its `tool_call` to discover which tools a script names. A call or lookup for a pending namespace waits up to a minute; unrelated scripts can run immediately.

## Slots

| slot               | where                          | trusted module | sandboxed script |
| ------------------ | ------------------------------ | -------------- | ---------------- |
| `sidePanel.tab`    | right side panel               | yes            | yes              |
| `settings.section` | settings dialog                | yes            | yes              |
| `composer.action`  | button in the composer toolbar | yes            | no               |
| `composer.status`  | bar above the composer         | yes            | no               |
| `composer.pill`    | status pill with optional menu | yes (GUI SDK)  | no               |
| `composer.menu`    | row in the composer "+" menu   | yes (GUI SDK)  | no               |
| `overlay.window`   | floating overlay in the window | yes (GUI SDK)  | no               |
| `overlay.desktop`  | floating window on the desktop | yes (GUI SDK)  | no               |
| `pet.skin`         | a look for the pet (data only) | yes (GUI SDK)  | no               |

Check `host.gui?.composer` before using the pill or composer APIs. A session scope can read or edit its mounted draft with `getText(scope)`, `setText(scope, text)` and `insertText(scope, text)`, not send it. Register `@` sources during activation with `registerMention`. Check `gui.dialogs`, `gui.files` and `gui.icons` independently. See [interaction primitives](references/extension-ui.md#宿主交互原语).

On backends with `editor.text`, pi's `ctx.ui.getEditorText()` reads the last reported draft, `setEditorText` replaces it and `pasteToEditor` inserts at the caret.

## Conversation, subagents and renderers

Check `host.gui?.Conversation` and `host.gui?.renderers` separately. Both are optional on version 1 hosts and available only in trusted modules. Preserve a text fallback.

- To show a read-only conversation, pass the session slot's `scope` and a stable `source` to `gui.Conversation`. Keep snapshots immutable, preserve message ids when streaming, and return a cleanup function from `subscribe`. The host owns approvals and the actual chat session.
- For a [subagent source](references/extension-ui.md#子代理数据源), register a pure projection with `gui.subagents?.register` during activation. Keep ids stable per session. Offer only supported actions through `scope.extension.call`. Argon uses this source when the built-in subagent tools are unavailable.
- During activation, use `gui.renderers.tool` for one exact `npm:…` or `git:…` source and tool name. Match the literal installation string, including any version or ref. Bare HTTPS and SSH URLs do not qualify. Argon requires the backend's call-time `recordedSource`. Old records without it use the native display. Use `gui.renderers.message` for a custom message named after your namespace or `namespace:subtype`. Treat message text as untrusted input. The namespace is a routing convention and does not authenticate the sender. Handle missing arguments and output. Existing pi rendering takes precedence. See [the renderer examples](references/extension-ui.md#工具与自定义消息的渲染器).

## Floating UI

For artwork or an importable .argonpet skin alone, use argon-pet instead. Use `pet.skin` to distribute a skin as part of an extension.

For a custom interactive pet, timer, radar or anything that floats outside the panels, read [floating UI](references/extension-ui.md#浮动界面) and start from [argon-floating/](references/argon-floating/). `overlay.window` and `overlay.desktop` are two separate interfaces: pick one or register both with the same `id` and let `useEnabled` choose; the desktop one exists only when `gui.desktopWindows` is present. Register them from the global host only. Inside, use `gui.useOverlay()` (its `document`, not the global one), mark clickable parts `data-overlay-hit` and the drag handle `data-overlay-drag`. Optional: `gui.activity`, `gui.reminders.useChannel` (become a reminder channel), `gui.ApprovalCard` (the host answers approvals), and `pet.skin` with data-URL images.

## Replacing built-in features

To replace built-in Todo, Goal, or subagents, no private API is needed: register your own public slots or `gui.subagents` source, and tell the user to disable the corresponding built-in extension in Settings → Extensions and reload (Argon automatically yields and hides the disabled or overridden built-in UI).

## After writing

1. Tell the user the files you wrote and that the extension runs as code with full access on the next reload.
2. Ask them to reload (Settings → Extensions → "Reload / retry"), or start a new session.
3. If it does not appear: backend warnings mention `argon:ui:client`; trusted module errors appear as a toast and in the browser console.
