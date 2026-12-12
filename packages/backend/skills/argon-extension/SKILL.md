---
name: argon-extension
description: Write a pi extension that also adds GUI to Argon (this app) — a side panel tab, a settings page, a composer button or status bar — and talks to it. Use when the user asks to create an extension, plugin or add-on for Argon, or asks for any new button, panel or setting in Argon's interface.
---

# Writing an Argon extension

Argon runs pi extensions. An Argon extension is an ordinary pi extension whose GUI half is declared over `pi.events`.

## Read first

- pi extensions in general: pi's own documentation (`docs/extensions.md`, linked from your system prompt). Read it before writing the backend half.
- Argon's GUI API: [references/extension-ui.md](references/extension-ui.md) (in Chinese; the code is the contract).
- Types: [references/argon-extension.d.ts](references/argon-extension.d.ts).
- Start from [references/argon-ui-counter/](references/argon-ui-counter/): `index.ts` (backend), `client.js` (sandbox), `ui.mjs` (legacy trusted module). Point `module` at [scoped.mjs](references/argon-ui-counter/scoped.mjs) instead for the new scoped API.

## Decide before writing

1. **Where it goes.** Ask the user: all projects → `~/.argon/agent/extensions/<name>/` (or `$ARGON_HOME/agent/extensions` if set); one project → `<project>/.argon/extensions/<name>/` (loads only in trusted projects). Never write to pi CLI directories (`~/.pi`) unless the user asks.
2. **Which machine a capability belongs to.** The extension's backend half runs where Argon's backend runs, which may be a remote server. Files, commands and model/API calls belong there. Microphone, camera, clipboard, notifications and anything about the user's own screen belong to the user's computer: do them in the trusted module (browser APIs), and send results to the backend with `call()`.
3. **Which frontend.** Prefer a trusted module (`module`): it uses the app's own components and can use every slot. Add a sandboxed script (`path`) only if the user wants it to work with UI trust turned off; it supports only `sidePanel.tab` and `settings.section`.

## Rules that are easy to miss

- Make the extension a **directory** with a single entry `index.ts`. pi loads every `.js`/`.ts` file directly inside an extensions directory, so a loose browser file would run as Node code.
- Declare the client and handlers inside `pi.events.on("argon:ui:hello", …)` after every reload. Check `hello.scope ?? "session"`; the global host is separate and should not run session-only code. Always send `contributes: []` for a module without a sandbox script. Keep pi CLI behaviour independent of this handshake.
- In `activate(host)` prefer `host.gui.add`. If `!host.gui`, return or use only the legacy API. Components receive `{ scope }`: use `scope.extension.useState/useEvent/call` together, not the legacy implicit target. Choose `scope: "global"` or `"session"` for settings. Stop async UI work on `scope.signal`; never retry an unknown outcome automatically.
- Frontend files: no `import` statements at all. In a trusted module, React and components come from `host` (`host.React`, `host.ui`); never bundle React. Write `const h = host.React.createElement` by hand rather than adding a bundler for one extension.
- Styling: only Tailwind classes the app already uses take effect. When unsure, use inline `style`. Use the theme variables (`var(--border)`, `var(--muted-foreground)`, …) for colours so light and dark both work.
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

There is no API yet to read or write the composer's text, and pi's `ctx.ui.getEditorText` / `setEditorText` do nothing in Argon. If a feature needs it, tell the user instead of working around it.

## After writing

1. Tell the user the files you wrote and that the extension runs as code with full access on the next reload.
2. Ask them to reload (Settings → Extensions → "Reload / retry"), or start a new session.
3. If it does not appear: backend warnings mention `argon:ui:client`; trusted module errors appear as a toast and in the browser console.
