import type { App, Plugin } from "obsidian";
import {
	executeBuiltinProvider,
	fetchBuiltinProviderModels,
} from "./builtinProviders";

export type AIProviderType =
	| "antigravity-cli"
	| "claude-cli"
	| "openai"
	| "ollama"
	| "ollama-openwebui"
	| "gemini"
	| "openrouter"
	| "lmstudio"
	| "groq"
	| "ai302"
	| "anthropic"
	| "mistral"
	| "together"
	| "fireworks"
	| "perplexity"
	| "deepseek"
	| "xai"
	| "novita"
	| "deepinfra"
	| "sambanova"
	| "cerebras"
	| "zai";

export interface IAIModelCapabilities {
	embedding: boolean;
	text: boolean;
	tools: boolean;
	vision: boolean;
	reasoningModes?: string[];
}

export interface IAIProvider {
	id: string;
	name: string;
	apiKey?: string;
	url?: string;
	type: AIProviderType;
	model?: string;
	availableModels?: string[];
	modelCapabilities?: Record<string, IAIModelCapabilities>;
}

export type IChatMessageRole =
	| "assistant"
	| "developer"
	| "system"
	| "tool"
	| "user";

export type IContentBlock =
	| { type: "text"; text: string }
	| { type: "image_url"; image_url: { url: string } };

export interface IChatMessage {
	role: IChatMessageRole;
	content: string | IContentBlock[] | null;
	images?: string[];
	name?: string;
}

export interface IAIDocument {
	content: string;
	meta?: Record<string, any>;
}

export interface IAIProvidersRetrievalChunk {
	content: string;
	document: IAIDocument;
}

export interface IAIProvidersRetrievalProgressInfo {
	totalDocuments: number;
	totalChunks: number;
	processedDocuments: IAIDocument[];
	processedChunks: IAIProvidersRetrievalChunk[];
	processingType: "embedding";
}

export interface IAIProvidersRetrievalParams {
	query: string;
	documents: IAIDocument[];
	embeddingProvider?: IAIProvider;
	onProgress?: (progress: IAIProvidersRetrievalProgressInfo) => void;
	abortController?: AbortController;
}

export interface IAIProvidersRetrievalResult {
	content: string;
	score: number;
	document: IAIDocument;
}

export type IAIProvidersTextProgressCallback = (
	chunk: string,
	accumulatedText: string,
) => void;

export interface IAIProvidersExecuteParamsBase {
	provider: IAIProvider;
	model?: string;
	reasoningMode?: string;
	images?: string[];
	options?: {
		temperature?: number;
		max_tokens?: number;
		top_p?: number;
		[key: string]: any;
	};
	abortController?: AbortController;
	onProgress?: IAIProvidersTextProgressCallback;
}

export interface IAIProvidersExecutePromptParams
	extends IAIProvidersExecuteParamsBase {
	messages?: never;
	prompt: string;
	systemPrompt?: string;
}

export interface IAIProvidersExecuteMessagesParams
	extends IAIProvidersExecuteParamsBase {
	messages: IChatMessage[];
	prompt?: never;
	systemPrompt?: never;
}

export type IAIProvidersExecuteParams =
	| IAIProvidersExecutePromptParams
	| IAIProvidersExecuteMessagesParams;

export interface IAIProvidersService {
	version: number;
	pluginVersion?: string;
	providers: IAIProvider[];
	fetchModels(
		providerOrParams:
			| IAIProvider
			| { provider: IAIProvider; abortController?: AbortController },
	): Promise<string[]>;
	execute(params: IAIProvidersExecuteParams): Promise<string>;
	getModelCapabilities(params: {
		provider: IAIProvider;
		model?: string;
	}): IAIModelCapabilities | null;
	getModels(params: {
		provider: IAIProvider;
	}): Record<string, IAIModelCapabilities | null>;
	checkCompatibility(requiredVersion: number): void;
	migrateProvider(provider: IAIProvider): Promise<IAIProvider | false>;
	retrieve(
		params: IAIProvidersRetrievalParams,
	): Promise<IAIProvidersRetrievalResult[]>;
}

let providersGetter: () => IAIProvider[] = () => [];

export function setBuiltinProvidersSource(getter: () => IAIProvider[]) {
	providersGetter = getter;
}

export function supportsVersion(
	service: Pick<IAIProvidersService, "version"> | null | undefined,
	requiredVersion: number,
): boolean {
	return (
		typeof service?.version === "number" &&
		service.version >= requiredVersion
	);
}

export function recommendedPluginVersionForApi(apiVersion: number): string {
	return apiVersion >= 5 ? "1.12.0+" : "1.11.0+";
}

function tokenizeForLocalSearch(text: string): string[] {
	const lowered = text.toLowerCase();
	const words = lowered.match(/[a-z0-9_]{2,}/g) ?? [];
	const cjkRuns = lowered.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
	const bigrams: string[] = [];
	for (const run of cjkRuns) {
		for (let i = 0; i < run.length - 1; i++) {
			bigrams.push(run.slice(i, i + 2));
		}
	}
	return [...new Set([...words, ...bigrams])];
}

function appendParagraphChunk(
	chunks: string[],
	current: string,
	trimmed: string,
	maxLen: number,
): string {
	if (current && current.length + trimmed.length + 2 > maxLen) {
		chunks.push(current);
		return trimmed;
	}
	return current ? `${current}\n\n${trimmed}` : trimmed;
}

function splitIntoChunks(content: string, maxLen = 900): string[] {
	const chunks: string[] = [];
	let current = "";
	for (const para of content.split(/\n{2,}/)) {
		const trimmed = para.trim();
		if (trimmed) {
			current = appendParagraphChunk(chunks, current, trimmed, maxLen);
		}
	}
	if (current) chunks.push(current);
	return chunks;
}

function scoreChunkAgainstTokens(chunk: string, queryTokens: string[]): number {
	if (queryTokens.length === 0) return 0.1;
	const lower = chunk.toLowerCase();
	let hits = 0;
	for (const token of queryTokens) {
		if (lower.includes(token)) hits += 1;
	}
	return hits / queryTokens.length;
}

function retrieveLocalChunks(
	params: IAIProvidersRetrievalParams,
): IAIProvidersRetrievalResult[] {
	const queryTokens = tokenizeForLocalSearch(params.query || "");
	const results: IAIProvidersRetrievalResult[] = [];

	for (const doc of params.documents) {
		for (const chunk of splitIntoChunks(doc.content || "")) {
			results.push({
				content: chunk,
				score: scoreChunkAgainstTokens(chunk, queryTokens),
				document: doc,
			});
		}
	}

	return results.sort((a, b) => b.score - a.score);
}

function createBuiltinService(): IAIProvidersService {
	return {
		version: 5,
		pluginVersion: "builtin-1.1.0",
		get providers() {
			return providersGetter();
		},
		async fetchModels(providerOrParams) {
			const provider =
				"provider" in providerOrParams
					? providerOrParams.provider
					: providerOrParams;
			return fetchBuiltinProviderModels(provider);
		},
		async execute(params) {
			return executeBuiltinProvider(params);
		},
		getModelCapabilities({ provider, model }) {
			const key = model || provider.model || "";
			return provider.modelCapabilities?.[key] ?? null;
		},
		getModels({ provider }) {
			return provider.modelCapabilities ?? {};
		},
		checkCompatibility() {
			// Built-in engine natively supports v5+
		},
		async migrateProvider(provider) {
			return provider;
		},
		async retrieve(params) {
			return retrieveLocalChunks(params);
		},
	};
}

const builtinService = createBuiltinService();

export async function initAI(
	_app: App,
	_plugin: Plugin,
	onDone: () => Promise<void>,
	_options?: { minVersion?: number; disableFallback?: boolean },
): Promise<void> {
	await onDone();
}

export async function waitForAI(): Promise<{
	promise: Promise<IAIProvidersService>;
	cancel: () => void;
}> {
	return {
		promise: Promise.resolve(builtinService),
		cancel: () => {},
	};
}
