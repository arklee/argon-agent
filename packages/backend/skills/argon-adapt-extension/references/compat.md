# What Argon does with an unmodified pi extension

Argon reports `ctx.mode === "tui"` and `ctx.hasUI === true`, then translates the TUI into GUI.

## Works as native GUI

- `pi.registerCommand`, `pi.registerTool`, events, `pi.sendMessage`: as in pi.
- `ctx.ui.select` / `confirm` / `input` / `editor`: native dialogs. They survive reconnects, and the first answer from any client wins.
- `ctx.ui.notify`, `setStatus`, `setWorkingMessage`, `setWidget`: shown in the app.
- With `editor.text`, `ctx.ui.getEditorText()` reads the most recently reported composer draft. `setEditorText` replaces it and `pasteToEditor` inserts at the caret.
- `ctx.ui.custom()` whose component renders a pi-tui `SettingsList` or `SelectList` (including submenus): a native settings panel or picker list.

## Works, shown as terminal output

- Any other `ctx.ui.custom()` component: rendered in an embedded terminal view with keys forwarded. Games and interactive views run, but they do not look native.
- Tool `renderCall` / `renderResult`, `registerToolRenderer`, `registerMessageRenderer`, `registerEntryRenderer`, `setHeader` / `setFooter`: rendered as coloured text blocks (pi's dark theme). Tool cards can switch back to Argon's own view.

## Does nothing in Argon

- `setEditorComponent` and access to the editor component.
- Key bindings and raw terminal input (`onTerminalInput`).
- Theme switching (`setTheme`, `getAllThemes`).
- CLI flags.

An extension that depends on these needs Argon GUI instead (a `composer.action` button rather than a key binding), or it cannot be fully adapted yet. Say so.

## Argon GUI an adaptation can add

`sidePanel.tab`, `settings.section`, `composer.action`, `composer.status`, `composer.pill`, plus `call` / state / events between the extension and its UI, and host interaction primitives (`gui.dialogs`, `gui.composer` draft read/write and `@` mentions, `gui.files.open`, `gui.icons`, `gui.styles`, and the full `host.ui` component set). See the `argon-extension` skill.

Use `hello.scope ?? "session"` and emit `contributes: []` even for module-only clients. Prefer `host.gui.add` with `{ scope }` components. For a migration, keep the local id, move state, events and calls together to `scope.extension`, and declare the settings scope explicitly. A global page requires its own global declaration and handler. Never look for another session if the scope expires. Use the old `registerSlot` version only inside a `!host.gui` branch, or leave the original TUI as fallback.

For trusted modules, check each optional feature even on a host with `gui`.

- Use `gui.Conversation` for a read-only transcript backed by the extension's own stable source. Pass the session slot's scope, expose immutable snapshots and unsubscribe on cleanup. Leave approvals to Argon.
- Use `gui.subagents?.register` to supply a per-session list when the built-in tools are unavailable. Project the extension's state, keep ids stable and omit unsupported actions. Provide a read-only conversation source or just a summary. A session file path grants no access to Argon sessions.
- Use `gui.renderers.tool` when the exact pi package source (`npm:…` or `git:…`) and tool name are known. Older records and backends without call-time `recordedSource` use the native display. Use `gui.renderers.message` for a custom message whose type is the extension namespace or `namespace:subtype`. Existing pi drawings take precedence. Keep the native text fallback readable if a source is unavailable, the module unloads or UI trust is off.
- If the adapted extension replaces a built-in feature (such as Todo, Goal, or subagents), tell the user to disable the built-in one in Settings → Extensions so Argon yields and hides the built-in UI automatically.
