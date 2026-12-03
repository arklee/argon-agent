// Compile-time check that entry.d.ts matches the upstream exports (only run by ./tsconfig.json).
import type * as declared from "./entry.js";
import { callApiStream, getConfig, getProviderKind } from "./src/api.ts";
import { formatResult, formatUrlContextResult, formatWebSearchResult } from "./src/format.ts";
import { callOllamaUrlContext } from "./src/providers/ollama.ts";

export const checkCallApiStream: typeof declared.callApiStream = callApiStream;
export const checkGetConfig: typeof declared.getConfig = getConfig;
export const checkGetProviderKind: typeof declared.getProviderKind = getProviderKind;
export const checkCallOllamaUrlContext: typeof declared.callOllamaUrlContext = callOllamaUrlContext;
export const checkFormatResult: typeof declared.formatResult = formatResult;
export const checkFormatWebSearchResult: typeof declared.formatWebSearchResult = formatWebSearchResult;
export const checkFormatUrlContextResult: typeof declared.formatUrlContextResult = formatUrlContextResult;
