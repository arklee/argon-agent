// Argon-owned entry point (decisions D18). Backend code imports this file instead of src/ so that the
// upstream sources, written without noUncheckedIndexedAccess, stay out of the backend's type program;
// they are checked by ./tsconfig.json instead. entry.d.ts holds the types; entry.check.ts keeps the
// two in sync.
export { callApiStream, getConfig, getProviderKind } from "./src/api.ts";
export { formatResult, formatUrlContextResult, formatWebSearchResult } from "./src/format.ts";
export { callOllamaUrlContext } from "./src/providers/ollama.ts";
