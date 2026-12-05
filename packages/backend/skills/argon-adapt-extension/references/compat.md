# What Argon does with an unmodified pi extension

Argon reports `ctx.mode === "tui"` and `ctx.hasUI === true`, then translates the TUI into GUI.

## Works as native GUI

- `pi.registerCommand`, `pi.registerTool`, events, `pi.sendMessage`: as in pi.
- `ctx.ui.select` / `confirm` / `input` / `editor`: native dialogs. They survive reconnects, and the first answer from any client wins.
- `ctx.ui.notify`, `setStatus`, `setWorkingMessage`, `setWidget`: shown in the app.
- `ctx.ui.custom()` whose component renders a pi-tui `SettingsList` or `SelectList` (including submenus): a native settings panel or picker list.

## Works, shown as terminal output

- Any other `ctx.ui.custom()` component: rendered in an embedded terminal view with keys forwarded. Games and interactive views run, but they do not look native.
- Tool `renderCall` / `renderResult`, `registerToolRenderer`, `registerMessageRenderer`, `registerEntryRenderer`, `setHeader` / `setFooter`: rendered as coloured text blocks (pi's dark theme). Tool cards can switch back to Argon's own view.

## Does nothing in Argon

- `ctx.ui.getEditorText()` returns `""`; `setEditorText`, `setEditorComponent`, and the editor component are not supported.
- Key bindings and raw terminal input (`onTerminalInput`).
- Theme switching (`setTheme`, `getAllThemes`).
- CLI flags.

An extension that depends on these needs Argon GUI instead (a `composer.action` button rather than a key binding), or it cannot be fully adapted yet. Say so.

## Argon GUI an adaptation can add

`sidePanel.tab`, `settings.section`, `composer.action`, `composer.status`, plus `call` / state / events between the extension and its UI. See the `argon-extension` skill.
