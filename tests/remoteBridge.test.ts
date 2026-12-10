import { afterEach, describe, expect, it, vi } from "vitest";
import { Platform, requestUrl } from "obsidian";
import { setRemoteBridgeSource, type IAIProvider } from "../src/aiClient";
import {
	executeBuiltinProvider,
	fetchBuiltinProviderModels,
} from "../src/builtinProviders";
import {
	executeViaRemoteBridge,
	isRemoteVaultAccessEnabled,
	parseSseBlock,
	shouldUseRemoteBridge,
	testRemoteBridgeHealth,
} from "../src/remoteBridge";
import type { RemoteBridgeSettings } from "../src/interfaces";

const SAMPLE_BRIDGE: RemoteBridgeSettings = {
	mode: "auto",
	url: "https://example-host.tailnet.ts.net:8787/",
	token: "secret-test-token",
	allowVaultAccess: true,
};

const AGY_PROVIDER: IAIProvider = {
	id: "builtin-antigravity",
	name: "Antigravity",
	type: "antigravity-cli",
	url: "agy",
	model: "default",
};

describe("remoteBridge auto-routing & SSE client", () => {
	afterEach(() => {
		Platform.isMobile = false;
		Platform.isMobileApp = false;
		setRemoteBridgeSource(() => undefined);
		vi.restoreAllMocks();
	});

	it("auto-selects local CLI on desktop and remote bridge on mobile", () => {
		expect(shouldUseRemoteBridge(SAMPLE_BRIDGE, false)).toBe(false);
		expect(shouldUseRemoteBridge(SAMPLE_BRIDGE, true)).toBe(true);
		expect(
			shouldUseRemoteBridge({ ...SAMPLE_BRIDGE, mode: "always" }, false),
		).toBe(true);
		expect(
			shouldUseRemoteBridge({ ...SAMPLE_BRIDGE, mode: "off" }, true),
		).toBe(false);
		expect(
			shouldUseRemoteBridge({ ...SAMPLE_BRIDGE, url: "" }, true),
		).toBe(false);

		expect(isRemoteVaultAccessEnabled(SAMPLE_BRIDGE, true)).toBe(true);
		expect(
			isRemoteVaultAccessEnabled(
				{ ...SAMPLE_BRIDGE, allowVaultAccess: false },
				true,
			),
		).toBe(false);
		expect(isRemoteVaultAccessEnabled(SAMPLE_BRIDGE, false)).toBe(false);
	});

	it("parses SSE event blocks accurately", () => {
		expect(
			parseSseBlock('event: session\ndata: {"sessionId":"conv-99"}'),
		).toEqual({
			event: "session",
			data: '{"sessionId":"conv-99"}',
		});
		expect(parseSseBlock(": keep-alive")).toBeNull();
	});

	it("streams session, tool activity, and progress events over SSE", async () => {
		const sseBody = [
			'event: session\ndata: {"sessionId":"sid-123"}\n\n',
			'event: tool\ndata: {"tool":"read_file","target":"notes/hero.md","kind":"read"}\n\n',
			'event: progress\ndata: {"text":"Draft "}\n\n',
			'event: progress\ndata: {"text":"Draft ready."}\n\n',
			'event: done\ndata: {"text":"Draft ready.","sessionId":"sid-123"}\n\n',
		].join("");

		const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(sseBody, {
				status: 200,
				headers: { "Content-Type": "text/event-stream" },
			}),
		);

		const onSessionId = vi.fn();
		const onToolActivity = vi.fn();
		const onProgress = vi.fn();

		const result = await executeViaRemoteBridge(
			SAMPLE_BRIDGE,
			"antigravity-cli",
			"default",
			[{ role: "user", content: "Check style" }],
			{
				provider: AGY_PROVIDER,
				messages: [{ role: "user", content: "Check style" }],
				vaultAccess: { vaultName: "demo-vault", mode: "read" },
				cliSession: { resumeId: "sid-prev", onSessionId },
				onToolActivity,
				onProgress,
			},
		);

		expect(result).toBe("Draft ready.");
		expect(onSessionId).toHaveBeenCalledWith("sid-123");
		expect(onToolActivity).toHaveBeenCalledWith({
			tool: "read_file",
			target: "notes/hero.md",
			kind: "read",
		});
		expect(onProgress).toHaveBeenLastCalledWith("", "Draft ready.");

		const [calledUrl, calledInit] = fetchMock.mock.calls[0];
		expect(calledUrl).toBe(
			"https://example-host.tailnet.ts.net:8787/v1/inline-muse/execute",
		);
		expect(
			(calledInit?.headers as Record<string, string>).Authorization,
		).toBe("Bearer secret-test-token");
		expect(JSON.parse(String(calledInit?.body))).toMatchObject({
			providerType: "antigravity-cli",
			model: "default",
			vaultName: "demo-vault",
			vaultMode: "read",
			resumeId: "sid-prev",
			stream: true,
		});
	});

	it("falls back transparently to requestUrl when mobile fetch throws TypeError", async () => {
		vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
			new TypeError("Failed to fetch"),
		);
		vi.mocked(requestUrl).mockResolvedValueOnce({
			json: {
				text: "Fallback reply",
				sessionId: "sid-fallback",
				toolActivities: [
					{
						tool: "edit_file",
						target: "notes/backlink.md",
						kind: "write",
					},
				],
			},
		} as any);

		const onSessionId = vi.fn();
		const onToolActivity = vi.fn();
		const onProgress = vi.fn();

		const text = await executeViaRemoteBridge(
			SAMPLE_BRIDGE,
			"claude-cli",
			"sonnet",
			[{ role: "user", content: "Fix link" }],
			{
				provider: { ...AGY_PROVIDER, type: "claude-cli" },
				messages: [{ role: "user", content: "Fix link" }],
				vaultAccess: { vaultName: "demo-vault", mode: "write" },
				cliSession: { onSessionId },
				onToolActivity,
				onProgress,
			},
		);

		expect(text).toBe("Fallback reply");
		expect(onSessionId).toHaveBeenCalledWith("sid-fallback");
		expect(onToolActivity).toHaveBeenCalledWith({
			tool: "edit_file",
			target: "notes/backlink.md",
			kind: "write",
		});
		expect(onProgress).toHaveBeenCalledWith(
			"Fallback reply",
			"Fallback reply",
		);
	});

	it("transparently routes executeBuiltinProvider & fetchBuiltinProviderModels on mobile", async () => {
		Platform.isMobile = true;
		setRemoteBridgeSource(() => SAMPLE_BRIDGE);

		vi.mocked(requestUrl).mockResolvedValueOnce({
			json: { models: ["default", "gemini-4-neon-high"] },
		} as any);
		const models = await fetchBuiltinProviderModels(AGY_PROVIDER);
		expect(models).toEqual(["default", "gemini-4-neon-high"]);

		vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response('event: done\ndata: {"text":"Mobile OK"}\n\n', {
				status: 200,
			}),
		);
		const out = await executeBuiltinProvider({
			provider: AGY_PROVIDER,
			messages: [{ role: "user", content: "Ping" }],
		});
		expect(out).toBe("Mobile OK");

		vi.mocked(requestUrl).mockResolvedValueOnce({
			json: { ok: true, hostname: "host-a", vaults: ["demo"] },
		} as any);
		const health = await testRemoteBridgeHealth(SAMPLE_BRIDGE);
		expect(health).toEqual({
			ok: true,
			hostname: "host-a",
			vaults: ["demo"],
		});
	});
});
