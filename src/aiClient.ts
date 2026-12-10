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

export type IAIProvidersTextProgressCallback = (
	chunk: string,
	accumulatedText: string,
) => void;

export type VaultAccessMode = "off" | "read" | "write";

export interface IVaultToolActivity {
	tool: string;
	target: string;
	kind: "read" | "search" | "write";
}

export interface ICliSessionOptions {
	resumeId?: string;
	onSessionId?: (sessionId: string) => void;
}

export interface IAIProvidersExecuteParamsBase {
	provider: IAIProvider;
	model?: string;
	images?: string[];
	vaultAccess?: {
		rootPath?: string;
		vaultName?: string;
		mode: "read" | "write";
	};
	cliSession?: ICliSessionOptions;
	onToolActivity?: (activity: IVaultToolActivity) => void;
	options?: {
		temperature?: number;
		max_tokens?: number;
		top_p?: number;
		[key: string]: any;
	};
	abortController?: AbortController;
	onProgress?: IAIProvidersTextProgressCallback;
}

export interface IAIProvidersExecutePromptParams extends IAIProvidersExecuteParamsBase {
	messages?: never;
	prompt: string;
	systemPrompt?: string;
}

export interface IAIProvidersExecuteMessagesParams extends IAIProvidersExecuteParamsBase {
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
}

let providersGetter: () => IAIProvider[] = () => [];
let remoteBridgeGetter: () =>
	| import("./interfaces").RemoteBridgeSettings
	| undefined = () => undefined;

export function setBuiltinProvidersSource(getter: () => IAIProvider[]) {
	providersGetter = getter;
}

export function setRemoteBridgeSource(
	getter: () => import("./interfaces").RemoteBridgeSettings | undefined,
) {
	remoteBridgeGetter = getter;
}

export function getRemoteBridgeSettings():
	| import("./interfaces").RemoteBridgeSettings
	| undefined {
	return remoteBridgeGetter();
}

function createBuiltinService(): IAIProvidersService {
	return {
		version: 5,
		pluginVersion: "builtin-1.2.0",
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
	};
}

const builtinService = createBuiltinService();

export async function initAI(
	_app: App,
	_plugin: Plugin,
	onDone: () => Promise<void>,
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
