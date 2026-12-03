import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { AgentToolResult, AgentToolUpdateCallback, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProviderConfig } from "./src/providers/config.ts";
import type { ProviderKind, StreamResult } from "./src/providers/types.ts";

export type { ProviderConfig, ProviderKind, StreamResult };

export declare function getProviderKind(model: Model<Api>): ProviderKind;
export declare function getConfig(model: Model<Api>): ProviderConfig;
export declare function callApiStream(
	ctx: ExtensionContext,
	model: Model<Api>,
	body: unknown,
	onUpdate?: AgentToolUpdateCallback,
	signal?: AbortSignal,
	thinkingLevel?: ModelThinkingLevel,
	urls?: string[],
): Promise<StreamResult>;
export declare function callOllamaUrlContext(
	ctx: ExtensionContext,
	model: Model<Api>,
	query: string,
	urls: string[],
	signal?: AbortSignal,
): Promise<StreamResult>;
export declare function formatResult(text: string, details: unknown): AgentToolResult<unknown>;
export declare function formatWebSearchResult(
	result: StreamResult,
	options: { modelId: string },
): AgentToolResult<unknown>;
export declare function formatUrlContextResult(
	result: StreamResult,
	options: { modelId: string },
): AgentToolResult<unknown>;
