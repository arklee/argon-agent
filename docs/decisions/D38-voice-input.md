# D38. 语音输入：前端录音，backend 转写

状态：2026-12-06 决定。前置的"扩展读写输入框"已实施，语音输入本身未实现。

## 背景

想要和 ChatGPT / Codex / Antigravity 桌面应用一样的听写：点一下麦克风开始，再点一下结束，转出的文字放进输入框，不自动发送。

调研结论：

- pi 本身没有语音转文字能力，扩展 API 里也没有录音入口。
- 账号登录即可用的听写，走的都是厂商的内部接口：Codex 把整段录音传到 ChatGPT 的内部转写接口；Antigravity 的接口没有公开资料。都没有文档，随时可能变。
- 有社区 pi 扩展做了听写，供应商有三家：OpenAI Realtime 转写（用 pi 的 `openai-codex` OAuth 登录，走 ChatGPT 内部接口）、xAI 流式 STT（OAuth 或 API key）、Gemini Live 转写（AI Studio key）。但它在 pi 所在机器上用原生程序读麦克风，用快捷键和斜杠命令触发，还带一个局域网 HTTPS 服务。
- 公开 STT 接口很多：OpenAI `/v1/audio/transcriptions`（`gpt-4o-transcribe` 等）、Groq Whisper、Deepgram、ElevenLabs、阿里云等。都要单独的 API key。

## 决定

1. **扩展可以读写输入框**（已实施，与语音无关的独立能力）：pi 的 `ctx.ui.setEditorText` / `pasteToEditor` / `getEditorText` 接到 GUI 输入框。backend 发 `editor_text` 事件，客户端把自己的草稿用 `sessions.reportEditorText` 报给 backend，`getEditorText` 返回最后一次报告。能力名 `editor.text`。
2. **录音在前端**：输入框加麦克风按钮，`getUserMedia` + `MediaRecorder`。桌面版的权限处理只对主窗口放行 `media`（音频）。
3. **转写在 backend**：新增 `audio.*` 方法，前端把音频（先整段，以后可流式分块）发给 backend，backend 调供应商，结果返回前端插入光标处。能力名单独声明，backend 没有就不显示按钮。
4. **供应商接入只取那个社区扩展的供应商部分**，按 D18 放进 `vendor/`，麦克风、命令、局域网服务都不要。首批：OpenAI 兼容的 `/v1/audio/transcriptions`（API key，覆盖 OpenAI、Groq、自建 whisper）；ChatGPT 账号登录转写作为标明"实验"的选项。

## 理由

- 麦克风只在用户面前的那台机器上。backend 可能是远程的（D4），录音放 backend 等于远程时不能用。
- 写输入框是通用能力，以后别的扩展也会用，不该绑在语音上。
- 内部接口不稳定、可能违反服务条款，不能当唯一方案；公开接口要 key，但稳定。

## 考虑过的方案

- **直接装那个社区扩展**：录音在 backend 机器上、没有 GUI 入口、依赖重，否决。
- **Web Speech API**：Electron 里依赖 Google 的私有 key，基本不可用，否决。
- **本地 whisper.cpp / 系统识别**：免费离线，但要在 backend 机器装模型或做桌面原生实现，以后再考虑。

## 何时重新评估

- pi 官方提供语音或转写接口时。
- 厂商公开账号登录可用的转写接口时。
