# Dictation transport subset

Source: npm `@howaboua/pi-live-voice` **0.1.1**, with its original `LICENSE`.
`vendor.json` maps each tracked file to the immutable upstream baseline.

Additional tracked files:

| Local file                      | Upstream file                             | Adaptation                                                                                     |
| ------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/shared/pcm24-to-16.ts`     | `src/shared/pcm24-to-16.ts`               | Unchanged streaming resampler                                                                  |
| `src/grok/dictation.ts`         | `src/providers/grok/dictation.ts`         | Extract URL construction and finalized transcript handling from the extension controller       |
| `src/gemini/dictation.ts`       | `src/providers/gemini/dictation.ts`       | Redirect imports, inject transport, bound accumulated text                                     |
| `src/gemini/live-connection.ts` | `src/providers/gemini/live-connection.ts` | Replace `ws` with backend connector; retain setup, manual activity and audio message semantics |

Argon owns `xai.ts` (client-fed stream lifecycle), `record.ts`, `auth-types.ts`,
`constants.ts`, and `websocket.ts`. The model constant is taken from upstream
`src/types.ts`. Authentication stays in `backend/src/transcription.ts`, following
the upstream credential resolvers without extension context. All connections use
the backend's current global undici dispatcher. No microphone, extension UI,
ownership guard, realtime conversation, or settings code is included.

The vendor tool's `add` command rejects existing manifests, so these files were
added to the existing 0.1.1 mapping manually. Future `sync` and `diff` use the
ordinary vendor workflow. Upstream adaptations are marked with `// Argon:`.
