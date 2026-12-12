import { requestUrl } from "obsidian";
import {
	getRemoteBridgeSettings,
	type AIProviderType,
	type IAIProvider,
	type IAIProvidersExecuteParams,
	type IChatMessage,
} from "./aiClient";
import type { LocalGPTSettings } from "./interfaces";
import {
	executeAntigravityCli,
	executeClaudeCli,
	fetchAntigravityCliModels,
	getClaudeCliModels,
} from "./cliProviders";
import {
	executeViaRemoteBridge,
	fetchRemoteBridgeModels,
	hasConfiguredRemoteBridge,
	shouldUseRemoteBridge,
	type BridgeCliProviderType,
} from "./remoteBridge";

export interface ProviderPreset {
	type: AIProviderType;
	label: string;
	defaultName: string;
	defaultUrl: string;
	defaultModel: string;
	requiresKey: boolean;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
	{
		type: "antigravity-cli",
		label: "Google Antigravity (Subscription Headless)",
		defaultName: "Antigravity",
		defaultUrl: "agy",
		defaultModel: "default",
		requiresKey: false,
	},
	{
		type: "claude-cli",
		label: "Claude (Subscription / Token Reuse)",
		defaultName: "Claude Sub",
		defaultUrl: "claude",
		defaultModel: "default",
		requiresKey: false,
	},
	{
		type: "openai",
		label: "OpenAI / OpenAI Compatible",
		defaultName: "OpenAI",
		defaultUrl: "https://api.openai.com/v1",
		defaultModel: "gpt-4.1",
		requiresKey: true,
	},
	{
		type: "anthropic",
		label: "Anthropic (Claude)",
		defaultName: "Claude",
		defaultUrl: "https://api.anthropic.com/v1",
		defaultModel: "claude-sonnet-4-5",
		requiresKey: true,
	},
	{
		type: "gemini",
		label: "Google Gemini",
		defaultName: "Gemini",
		defaultUrl: "https://generativelanguage.googleapis.com/v1beta",
		defaultModel: "gemini-2.5-pro",
		requiresKey: true,
	},
	{
		type: "openrouter",
		label: "OpenRouter",
		defaultName: "OpenRouter",
		defaultUrl: "https://openrouter.ai/api/v1",
		defaultModel: "anthropic/claude-sonnet-4.5",
		requiresKey: true,
	},
	{
		type: "deepseek",
		label: "DeepSeek",
		defaultName: "DeepSeek",
		defaultUrl: "https://api.deepseek.com/v1",
		defaultModel: "deepseek-chat",
		requiresKey: true,
	},
	{
		type: "ollama",
		label: "Ollama (Local)",
		defaultName: "Ollama",
		defaultUrl: "http://localhost:11434/v1",
		defaultModel: "qwen2.5:latest",
		requiresKey: false,
	},
];

const ANTHROPIC_FALLBACK_MODELS = [
	"claude-sonnet-4-5",
	"claude-opus-4-5",
	"claude-3-7-sonnet-latest",
	"claude-3-5-sonnet-latest",
	"claude-3-5-haiku-latest",
];

function trimSlash(url: string): string {
	return url.trim().replace(/\/+$/, "");
}

function resolveBaseUrl(provider: IAIProvider): string {
	if (provider.url?.trim()) {
		return trimSlash(provider.url);
	}
	const preset = PROVIDER_PRESETS.find((p) => p.type === provider.type);
	return preset ? preset.defaultUrl : "https://api.openai.com/v1";
}

function normalizeToMessages(
	params: IAIProvidersExecuteParams,
): IChatMessage[] {
	if ("messages" in params && Array.isArray(params.messages)) {
		return params.messages;
	}
	const promptParams = params as {
		prompt: string;
		systemPrompt?: string;
		images?: string[];
	};
	const list: IChatMessage[] = [];
	if (promptParams.systemPrompt?.trim()) {
		list.push({ role: "system", content: promptParams.systemPrompt });
	}
	list.push({
		role: "user",
		content: promptParams.prompt || "",
		...(promptParams.images?.length ? { images: promptParams.images } : {}),
	});
	return list;
}

function parseDataUri(raw: string): { mimeType: string; base64: string } {
	const match = raw.match(/^data:([^;]+);base64,([\s\S]+)$/);
	if (match) {
		return { mimeType: match[1], base64: match[2] };
	}
	return { mimeType: "image/png", base64: raw };
}

function messageText(msg: IChatMessage): string {
	if (typeof msg.content === "string") return msg.content;
	if (!Array.isArray(msg.content)) return "";
	return msg.content
		.filter((b) => b.type === "text")
		.map((b) => (b as { type: "text"; text: string }).text)
		.join("\n");
}

interface StreamAccumulator {
	thinking: string;
	answer: string;
}

function formatAccumulated(acc: StreamAccumulator): string {
	if (!acc.thinking) return acc.answer;
	if (!acc.answer) return `<think>${acc.thinking}`;
	return `<think>${acc.thinking}</think>\n\n${acc.answer}`;
}

async function consumeSseResponse(
	response: Response,
	onEventData: (data: string) => void,
): Promise<void> {
	const reader = response.body?.getReader();
	if (!reader) {
		const text = await response.text();
		processSseChunkLines(text, onEventData);
		return;
	}
	const decoder = new TextDecoder();
	let buffer = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		const lines = buffer.split(/\r?\n/);
		buffer = lines.pop() ?? "";
		for (const line of lines) {
			handleSseLine(line, onEventData);
		}
	}
	if (buffer.trim()) {
		processSseChunkLines(buffer, onEventData);
	}
}

function processSseChunkLines(
	chunk: string,
	onEventData: (data: string) => void,
) {
	for (const line of chunk.split(/\r?\n/)) {
		handleSseLine(line, onEventData);
	}
}

function handleSseLine(line: string, onEventData: (data: string) => void) {
	const trimmed = line.trim();
	if (!trimmed.startsWith("data:")) return;
	const payload = trimmed.slice(5).trim();
	if (!payload || payload === "[DONE]") return;
	onEventData(payload);
}

async function extractFetchError(response: Response): Promise<Error> {
	let detail = "";
	try {
		const text = await response.text();
		const parsed = JSON.parse(text);
		detail =
			parsed?.error?.message || parsed?.message || text.slice(0, 240);
	} catch {
		detail = response.statusText || `HTTP ${response.status}`;
	}
	return new Error(`${response.status}: ${detail}`);
}

function buildOpenAIMessage(msg: IChatMessage): Record<string, unknown> {
	const text = messageText(msg);
	if (!msg.images?.length || msg.role !== "user") {
		return { role: msg.role, content: text };
	}
	const contentParts: Record<string, unknown>[] = [
		{ type: "text", text },
		...msg.images.map((img) => {
			const { mimeType, base64 } = parseDataUri(img);
			return {
				type: "image_url",
				image_url: { url: `data:${mimeType};base64,${base64}` },
			};
		}),
	];
	return { role: "user", content: contentParts };
}

function applyOpenAIDelta(data: string, acc: StreamAccumulator): boolean {
	try {
		const json = JSON.parse(data);
		const delta = json?.choices?.[0]?.delta;
		if (!delta) return false;
		let changed = false;
		if (
			typeof delta.reasoning_content === "string" &&
			delta.reasoning_content
		) {
			acc.thinking += delta.reasoning_content;
			changed = true;
		}
		if (typeof delta.content === "string" && delta.content) {
			acc.answer += delta.content;
			changed = true;
		}
		return changed;
	} catch {
		return false;
	}
}

async function streamSseOrFallback(options: {
	url: string;
	headers: Record<string, string>;
	streamBody: string;
	onEventData: (data: string) => void;
	getAccumulated: () => string;
	runFallback: () => Promise<string>;
	abortController?: AbortController;
	onProgress?: (chunk: string, accumulated: string) => void;
}): Promise<string> {
	try {
		const res = await fetch(options.url, {
			method: "POST",
			headers: options.headers,
			body: options.streamBody,
			signal: options.abortController?.signal,
		});
		if (!res.ok) throw await extractFetchError(res);
		await consumeSseResponse(res, options.onEventData);
		return options.getAccumulated();
	} catch (error) {
		if (
			options.abortController?.signal.aborted ||
			!(error instanceof TypeError)
		) {
			throw error;
		}
		const full = await options.runFallback();
		options.onProgress?.(full, full);
		return full;
	}
}

function buildAuthHeaders(apiKey?: string): Record<string, string> {
	const trimmed = apiKey?.trim();
	return trimmed ? { Authorization: `Bearer ${trimmed}` } : {};
}

async function executeOpenAICompatible(
	provider: IAIProvider,
	model: string,
	messages: IChatMessage[],
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const baseUrl = resolveBaseUrl(provider);
	const url = baseUrl.endsWith("/chat/completions")
		? baseUrl
		: `${baseUrl}/chat/completions`;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		...buildAuthHeaders(provider.apiKey),
	};
	const baseBody: Record<string, unknown> = {
		model,
		messages: messages.map(buildOpenAIMessage),
		...(params.options || {}),
	};
	const acc: StreamAccumulator = { thinking: "", answer: "" };

	return streamSseOrFallback({
		url,
		headers,
		streamBody: JSON.stringify({ ...baseBody, stream: true }),
		abortController: params.abortController,
		onProgress: params.onProgress,
		getAccumulated: () => formatAccumulated(acc),
		onEventData: (data) => {
			if (applyOpenAIDelta(data, acc)) {
				params.onProgress?.("", formatAccumulated(acc));
			}
		},
		runFallback: async () => {
			const fallback = await requestUrl({
				url,
				method: "POST",
				headers,
				body: JSON.stringify({ ...baseBody, stream: false }),
			});
			const msg = fallback.json?.choices?.[0]?.message;
			acc.thinking = msg?.reasoning_content || "";
			acc.answer = msg?.content || "";
			return formatAccumulated(acc);
		},
	});
}

function toAnthropicTurn(msg: IChatMessage): Record<string, unknown> | null {
	const text = messageText(msg);
	const role = msg.role === "assistant" ? "assistant" : "user";
	if (msg.images?.length && role === "user") {
		const blocks: Record<string, unknown>[] = msg.images.map((img) => {
			const { mimeType, base64 } = parseDataUri(img);
			return {
				type: "image",
				source: { type: "base64", media_type: mimeType, data: base64 },
			};
		});
		if (text) blocks.push({ type: "text", text });
		return { role, content: blocks };
	}
	return text ? { role, content: text } : null;
}

function extractSystemAndChatMessages(messages: IChatMessage[]): {
	systemText: string;
	nonSystem: IChatMessage[];
} {
	const systemParts: string[] = [];
	const nonSystem: IChatMessage[] = [];
	for (const msg of messages) {
		if (msg.role === "system" || msg.role === "developer") {
			const text = messageText(msg).trim();
			if (text) systemParts.push(text);
		} else {
			nonSystem.push(msg);
		}
	}
	return { systemText: systemParts.join("\n\n"), nonSystem };
}

function buildAnthropicPayload(
	model: string,
	messages: IChatMessage[],
	params: IAIProvidersExecuteParams,
): Record<string, unknown> {
	const { systemText, nonSystem } = extractSystemAndChatMessages(messages);
	const chatTurns = nonSystem
		.map(toAnthropicTurn)
		.filter((turn): turn is Record<string, unknown> => turn !== null);
	const opts = params.options || {};

	return {
		model,
		max_tokens: opts.max_tokens ?? 4096,
		messages: chatTurns,
		...(systemText ? { system: systemText } : {}),
		...(opts.temperature === undefined
			? {}
			: { temperature: opts.temperature }),
	};
}

function applyAnthropicDelta(data: string, acc: StreamAccumulator): boolean {
	try {
		const json = JSON.parse(data);
		if (json?.type !== "content_block_delta") return false;
		const delta = json.delta;
		if (delta?.type === "thinking_delta" && delta.thinking) {
			acc.thinking += delta.thinking;
			return true;
		}
		if (delta?.type === "text_delta" && delta.text) {
			acc.answer += delta.text;
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

function collectAnthropicSyncBlocks(blocks: unknown, acc: StreamAccumulator) {
	if (!Array.isArray(blocks)) return;
	for (const block of blocks) {
		if (block?.type === "thinking") acc.thinking += block.thinking || "";
		if (block?.type === "text") acc.answer += block.text || "";
	}
}

async function executeAnthropic(
	provider: IAIProvider,
	model: string,
	messages: IChatMessage[],
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const baseUrl = resolveBaseUrl(provider);
	const url = baseUrl.endsWith("/messages") ? baseUrl : `${baseUrl}/messages`;
	const trimmedKey = provider.apiKey?.trim();
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		"anthropic-version": "2023-06-01",
		"anthropic-dangerous-direct-browser-access": "true",
		...(trimmedKey ? { "x-api-key": trimmedKey } : {}),
	};
	const baseBody = buildAnthropicPayload(model, messages, params);
	const acc: StreamAccumulator = { thinking: "", answer: "" };

	return streamSseOrFallback({
		url,
		headers,
		streamBody: JSON.stringify({ ...baseBody, stream: true }),
		abortController: params.abortController,
		onProgress: params.onProgress,
		getAccumulated: () => formatAccumulated(acc),
		onEventData: (data) => {
			if (applyAnthropicDelta(data, acc)) {
				params.onProgress?.("", formatAccumulated(acc));
			}
		},
		runFallback: async () => {
			const fallback = await requestUrl({
				url,
				method: "POST",
				headers,
				body: JSON.stringify({ ...baseBody, stream: false }),
			});
			collectAnthropicSyncBlocks(fallback.json?.content, acc);
			return formatAccumulated(acc);
		},
	});
}

function toGeminiTurn(
	msg: IChatMessage,
): { role: string; parts: Record<string, unknown>[] } | null {
	const text = messageText(msg);
	const role = msg.role === "assistant" ? "model" : "user";
	const parts: Record<string, unknown>[] = [];
	if (msg.images?.length && role === "user") {
		for (const img of msg.images) {
			const { mimeType, base64 } = parseDataUri(img);
			parts.push({ inlineData: { mimeType, data: base64 } });
		}
	}
	if (text) parts.push({ text });
	return parts.length > 0 ? { role, parts } : null;
}

function buildGeminiPayload(
	messages: IChatMessage[],
	params: IAIProvidersExecuteParams,
): Record<string, unknown> {
	const { systemText, nonSystem } = extractSystemAndChatMessages(messages);
	const contents = nonSystem
		.map(toGeminiTurn)
		.filter(
			(
				turn,
			): turn is { role: string; parts: Record<string, unknown>[] } =>
				turn !== null,
		);
	const opts = params.options || {};

	return {
		contents,
		...(systemText
			? { systemInstruction: { parts: [{ text: systemText }] } }
			: {}),
		...(opts.temperature === undefined
			? {}
			: { generationConfig: { temperature: opts.temperature } }),
	};
}

function applyGeminiChunk(json: any, acc: StreamAccumulator): boolean {
	const parts = json?.candidates?.[0]?.content?.parts;
	if (!Array.isArray(parts)) return false;
	let changed = false;
	for (const part of parts) {
		if (typeof part?.text !== "string" || !part.text) continue;
		if (part.thought === true) {
			acc.thinking += part.text;
		} else {
			acc.answer += part.text;
		}
		changed = true;
	}
	return changed;
}

async function executeGemini(
	provider: IAIProvider,
	model: string,
	messages: IChatMessage[],
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const baseUrl = resolveBaseUrl(provider);
	const cleanModel = model.replace(/^models\//, "");
	const keyParam = provider.apiKey?.trim()
		? `key=${encodeURIComponent(provider.apiKey.trim())}`
		: "";
	const streamUrl = `${baseUrl}/models/${cleanModel}:streamGenerateContent?alt=sse${keyParam ? `&${keyParam}` : ""}`;
	const syncUrl = `${baseUrl}/models/${cleanModel}:generateContent${keyParam ? `?${keyParam}` : ""}`;
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	const body = JSON.stringify(buildGeminiPayload(messages, params));
	const acc: StreamAccumulator = { thinking: "", answer: "" };

	return streamSseOrFallback({
		url: streamUrl,
		headers,
		streamBody: body,
		abortController: params.abortController,
		onProgress: params.onProgress,
		getAccumulated: () => formatAccumulated(acc),
		onEventData: (data) => {
			try {
				if (applyGeminiChunk(JSON.parse(data), acc)) {
					params.onProgress?.("", formatAccumulated(acc));
				}
			} catch {
				// ignore malformed frame
			}
		},
		runFallback: async () => {
			const fallback = await requestUrl({
				url: syncUrl,
				method: "POST",
				headers,
				body,
			});
			applyGeminiChunk(fallback.json, acc);
			return formatAccumulated(acc);
		},
	});
}

export function createDefaultSubscriptionProviders(): IAIProvider[] {
	return [
		{
			id: "builtin-antigravity",
			name: "Antigravity",
			type: "antigravity-cli",
			url: "agy",
			model: "default",
		},
		{
			id: "builtin-claude-sub",
			name: "Claude Sub",
			type: "claude-cli",
			url: "claude",
			model: "default",
		},
	];
}

export function ensureDefaultSubscriptionProviders(
	settings: LocalGPTSettings,
): boolean {
	if (Array.isArray(settings.builtinProviders)) {
		return false;
	}
	settings.builtinProviders = createDefaultSubscriptionProviders();
	if (!settings.aiProviders.main) {
		settings.aiProviders.main = settings.builtinProviders[0].id;
	}
	return true;
}

function resolveEffectiveModel(
	provider: IAIProvider,
	overrideModel?: string,
): string {
	const isCli =
		provider.type === "antigravity-cli" || provider.type === "claude-cli";
	return (overrideModel || provider.model || (isCli ? "default" : "")).trim();
}

function isLocalCliUnavailableError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error || "");
	const code = (error as { code?: string })?.code;
	return (
		code === "ENOENT" ||
		msg.includes("ENOENT") ||
		msg.includes("require Obsidian Desktop") ||
		msg.includes("cannot run local CLI")
	);
}

async function executeCliWithBridgeRouting(
	provider: IAIProvider,
	providerType: BridgeCliProviderType,
	model: string,
	messages: IChatMessage[],
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const bridge = getRemoteBridgeSettings();
	if (shouldUseRemoteBridge(bridge)) {
		return executeViaRemoteBridge(
			bridge!,
			providerType,
			model,
			messages,
			params,
		);
	}
	try {
		return providerType === "antigravity-cli"
			? await executeAntigravityCli(provider, model, messages, params)
			: await executeClaudeCli(provider, model, messages, params);
	} catch (error) {
		if (
			hasConfiguredRemoteBridge(bridge) &&
			isLocalCliUnavailableError(error)
		) {
			return executeViaRemoteBridge(
				bridge!,
				providerType,
				model,
				messages,
				params,
			);
		}
		throw error;
	}
}

export async function executeBuiltinProvider(
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const provider = params.provider;
	const model = resolveEffectiveModel(provider, params.model);
	if (!model) {
		throw new Error(`No model configured for provider "${provider.name}"`);
	}
	const messages = normalizeToMessages(params);

	if (provider.type === "antigravity-cli" || provider.type === "claude-cli") {
		return executeCliWithBridgeRouting(
			provider,
			provider.type,
			model,
			messages,
			params,
		);
	}
	if (provider.type === "anthropic") {
		return executeAnthropic(provider, model, messages, params);
	}
	if (provider.type === "gemini") {
		return executeGemini(provider, model, messages, params);
	}
	return executeOpenAICompatible(provider, model, messages, params);
}

async function fetchGeminiModels(
	baseUrl: string,
	apiKey?: string,
): Promise<string[]> {
	const key = apiKey?.trim()
		? `?key=${encodeURIComponent(apiKey.trim())}`
		: "";
	const res = await requestUrl({
		url: `${baseUrl}/models${key}`,
		method: "GET",
	});
	const list = Array.isArray(res.json?.models) ? res.json.models : [];
	return list
		.filter(
			(m: any) =>
				!Array.isArray(m?.supportedGenerationMethods) ||
				m.supportedGenerationMethods.includes("generateContent"),
		)
		.map((m: any) => String(m.name || "").replace(/^models\//, ""))
		.filter(Boolean);
}

async function fetchAnthropicModels(
	baseUrl: string,
	apiKey?: string,
): Promise<string[]> {
	try {
		const trimmed = apiKey?.trim();
		const res = await requestUrl({
			url: `${baseUrl}/models`,
			method: "GET",
			headers: {
				"anthropic-version": "2023-06-01",
				...(trimmed ? { "x-api-key": trimmed } : {}),
			},
		});
		const list = Array.isArray(res.json?.data) ? res.json.data : [];
		const ids = list.map((m: any) => String(m.id || "")).filter(Boolean);
		return ids.length > 0 ? ids : ANTHROPIC_FALLBACK_MODELS;
	} catch {
		return ANTHROPIC_FALLBACK_MODELS;
	}
}

async function fetchOpenAIModels(
	baseUrl: string,
	apiKey?: string,
): Promise<string[]> {
	const res = await requestUrl({
		url: `${baseUrl}/models`,
		method: "GET",
		headers: buildAuthHeaders(apiKey),
	});
	const list = Array.isArray(res.json?.data) ? res.json.data : [];
	return list
		.map((m: any) => String(m.id || ""))
		.filter(Boolean)
		.sort((a: string, b: string) => a.localeCompare(b));
}

export async function fetchBuiltinProviderModels(
	provider: IAIProvider,
): Promise<string[]> {
	if (provider.type === "antigravity-cli" || provider.type === "claude-cli") {
		const bridge = getRemoteBridgeSettings();
		if (shouldUseRemoteBridge(bridge)) {
			return fetchRemoteBridgeModels(bridge!, provider.type);
		}
		return provider.type === "antigravity-cli"
			? fetchAntigravityCliModels(provider)
			: getClaudeCliModels();
	}
	const baseUrl = resolveBaseUrl(provider);
	if (provider.type === "gemini") {
		return fetchGeminiModels(baseUrl, provider.apiKey);
	}
	if (provider.type === "anthropic") {
		return fetchAnthropicModels(baseUrl, provider.apiKey);
	}
	return fetchOpenAIModels(baseUrl, provider.apiKey);
}
