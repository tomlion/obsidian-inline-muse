import { Platform, requestUrl } from "obsidian";
import type {
	IAIProvidersExecuteParams,
	IChatMessage,
	IVaultToolActivity,
} from "./aiClient";
import type { RemoteBridgeSettings } from "./interfaces";

export type BridgeCliProviderType = "antigravity-cli" | "claude-cli";

export interface RemoteBridgeHealth {
	ok: boolean;
	hostname?: string;
	providers?: string[];
	vaults?: string[];
	hasDefaultVault?: boolean;
}

interface ParsedSseEvent {
	event: string;
	data: string;
}

function hasDesktopNodeRuntime(): boolean {
	try {
		const req =
			typeof require === "function"
				? require
				: (globalThis as { require?: NodeRequire }).require;
		if (typeof req !== "function") return false;
		const cp = req("child_process") as { spawn?: unknown } | undefined;
		const os = req("os") as { homedir?: unknown } | undefined;
		return (
			typeof cp?.spawn === "function" && typeof os?.homedir === "function"
		);
	} catch {
		return false;
	}
}

export function isMobileEnvironment(): boolean {
	if (
		Platform?.isMobile ||
		Platform?.isMobileApp ||
		Platform?.isIosApp ||
		Platform?.isAndroidApp
	) {
		return true;
	}
	return !hasDesktopNodeRuntime();
}

export function hasConfiguredRemoteBridge(
	bridge?: RemoteBridgeSettings,
): boolean {
	return Boolean(bridge?.url?.trim()) && bridge?.mode !== "off";
}

export function shouldUseRemoteBridge(
	bridge?: RemoteBridgeSettings,
	isMobile = isMobileEnvironment(),
): boolean {
	if (!hasConfiguredRemoteBridge(bridge)) return false;
	if (bridge?.mode === "always") return true;
	return isMobile;
}

export function isRemoteVaultAccessEnabled(
	bridge?: RemoteBridgeSettings,
	isMobile = isMobileEnvironment(),
): boolean {
	return (
		shouldUseRemoteBridge(bridge, isMobile) &&
		bridge?.allowVaultAccess !== false
	);
}

export function normalizeBridgeBaseUrl(rawUrl: string): string {
	return rawUrl.trim().replace(/\/+$/, "");
}

function buildBridgeHeaders(
	token?: string,
	acceptSse = false,
): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	if (acceptSse) {
		headers.Accept = "text/event-stream";
	}
	const trimmed = token?.trim();
	if (trimmed) {
		headers.Authorization = `Bearer ${trimmed}`;
	}
	return headers;
}

export function parseSseBlock(block: string): ParsedSseEvent | null {
	let eventName = "message";
	const dataLines: string[] = [];
	for (const rawLine of block.split(/\r?\n/)) {
		if (rawLine.startsWith("event:")) {
			eventName = rawLine.slice(6).trim();
		} else if (rawLine.startsWith("data:")) {
			dataLines.push(rawLine.slice(5).trim());
		}
	}
	if (dataLines.length === 0) return null;
	return { event: eventName, data: dataLines.join("\n") };
}

interface BridgeStreamState {
	finalText: string;
	streamError: string | null;
}

function safeJsonParse(raw: string): any {
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

function applyBridgeDoneEvent(
	parsed: any,
	params: IAIProvidersExecuteParams,
	state: BridgeStreamState,
) {
	if (typeof parsed?.sessionId === "string" && parsed.sessionId) {
		params.cliSession?.onSessionId?.(parsed.sessionId);
	}
	if (typeof parsed?.text === "string") {
		state.finalText = parsed.text;
	}
}

const BRIDGE_EVENT_HANDLERS: Record<
	string,
	(
		parsed: any,
		params: IAIProvidersExecuteParams,
		state: BridgeStreamState,
	) => void
> = {
	session: (parsed, params) => {
		if (typeof parsed.sessionId === "string") {
			params.cliSession?.onSessionId?.(parsed.sessionId);
		}
	},
	tool: (parsed, params) => {
		if (parsed.tool && parsed.target) {
			params.onToolActivity?.(parsed as IVaultToolActivity);
		}
	},
	progress: (parsed, params, state) => {
		if (typeof parsed.text === "string") {
			state.finalText = parsed.text;
			params.onProgress?.("", parsed.text);
		}
	},
	done: applyBridgeDoneEvent,
	error: (parsed, _params, state) => {
		state.streamError = String(parsed.message || "Remote bridge error");
	},
};

function dispatchBridgeEvent(
	evt: ParsedSseEvent,
	params: IAIProvidersExecuteParams,
	state: BridgeStreamState,
) {
	const handler = BRIDGE_EVENT_HANDLERS[evt.event];
	if (!handler) return;
	const parsed = safeJsonParse(evt.data);
	if (parsed) handler(parsed, params, state);
}

function flushSseBlocks(
	blocks: string[],
	params: IAIProvidersExecuteParams,
	state: BridgeStreamState,
) {
	for (const block of blocks) {
		if (!block.trim()) continue;
		const evt = parseSseBlock(block);
		if (evt) dispatchBridgeEvent(evt, params, state);
	}
}

async function readBridgeSseStream(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	params: IAIProvidersExecuteParams,
	state: BridgeStreamState,
) {
	const decoder = new TextDecoder();
	let buffer = "";
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		buffer += decoder.decode(value, { stream: true });
		const blocks = buffer.split(/\r?\n\r?\n/);
		buffer = blocks.pop() ?? "";
		flushSseBlocks(blocks, params, state);
	}
	if (buffer.trim()) {
		flushSseBlocks([buffer], params, state);
	}
}

async function consumeBridgeSse(
	response: Response,
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const state: BridgeStreamState = { finalText: "", streamError: null };
	const reader = response.body?.getReader();
	if (reader) {
		await readBridgeSseStream(reader, params, state);
	} else {
		const text = await response.text();
		flushSseBlocks(text.split(/\r?\n\r?\n/), params, state);
	}
	if (state.streamError && !state.finalText) {
		throw new Error(state.streamError);
	}
	return state.finalText;
}

async function extractBridgeHttpError(response: Response): Promise<Error> {
	let detail = response.statusText || `HTTP ${response.status}`;
	try {
		const text = await response.text();
		const json = JSON.parse(text);
		detail = json?.error?.message || json?.message || text.slice(0, 240);
	} catch {
		// keep default detail
	}
	return new Error(`Bridge ${response.status}: ${detail}`);
}

async function executeBridgeFallbackSync(
	url: string,
	headers: Record<string, string>,
	payload: Record<string, unknown>,
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const res = await requestUrl({
		url,
		method: "POST",
		headers,
		body: JSON.stringify({ ...payload, stream: false }),
	});
	const data = res.json || {};
	if (typeof data.sessionId === "string" && data.sessionId) {
		params.cliSession?.onSessionId?.(data.sessionId);
	}
	if (Array.isArray(data.toolActivities)) {
		for (const act of data.toolActivities) {
			params.onToolActivity?.(act as IVaultToolActivity);
		}
	}
	const text = typeof data.text === "string" ? data.text : "";
	if (text) {
		params.onProgress?.(text, text);
	}
	return text;
}

export async function executeViaRemoteBridge(
	bridge: RemoteBridgeSettings,
	providerType: BridgeCliProviderType,
	model: string,
	messages: IChatMessage[],
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const baseUrl = normalizeBridgeBaseUrl(bridge.url);
	const url = `${baseUrl}/v1/inline-muse/execute`;
	const allowVault = bridge.allowVaultAccess !== false;
	const vaultMode =
		allowVault && params.vaultAccess?.mode
			? params.vaultAccess.mode
			: "off";
	const payload: Record<string, unknown> = {
		providerType,
		model,
		messages,
		vaultMode,
		vaultName: params.vaultAccess?.vaultName || "",
		resumeId: vaultMode === "off" ? undefined : params.cliSession?.resumeId,
		stream: true,
	};

	try {
		const response = await fetch(url, {
			method: "POST",
			headers: buildBridgeHeaders(bridge.token, true),
			body: JSON.stringify(payload),
			signal: params.abortController?.signal,
		});
		if (!response.ok) {
			throw await extractBridgeHttpError(response);
		}
		return await consumeBridgeSse(response, params);
	} catch (error) {
		if (
			params.abortController?.signal.aborted ||
			!(error instanceof TypeError)
		) {
			throw error;
		}
		return executeBridgeFallbackSync(
			url,
			buildBridgeHeaders(bridge.token, false),
			payload,
			params,
		);
	}
}

export async function fetchRemoteBridgeModels(
	bridge: RemoteBridgeSettings,
	providerType: BridgeCliProviderType,
): Promise<string[]> {
	const baseUrl = normalizeBridgeBaseUrl(bridge.url);
	const res = await requestUrl({
		url: `${baseUrl}/v1/inline-muse/models?providerType=${encodeURIComponent(providerType)}`,
		method: "GET",
		headers: buildBridgeHeaders(bridge.token),
	});
	const list = res.json?.models;
	return Array.isArray(list) ? list.map(String).filter(Boolean) : [];
}

export async function testRemoteBridgeHealth(
	bridge: RemoteBridgeSettings,
): Promise<RemoteBridgeHealth> {
	const baseUrl = normalizeBridgeBaseUrl(bridge.url);
	if (!baseUrl) {
		throw new Error("Remote Bridge URL is empty.");
	}
	const res = await requestUrl({
		url: `${baseUrl}/health`,
		method: "GET",
		headers: buildBridgeHeaders(bridge.token),
	});
	return (res.json || { ok: false }) as RemoteBridgeHealth;
}
