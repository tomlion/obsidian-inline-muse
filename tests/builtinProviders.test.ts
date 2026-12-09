import { afterEach, describe, expect, it, vi } from "vitest";
import { requestUrl } from "obsidian";
import {
	executeBuiltinProvider,
	fetchBuiltinProviderModels,
} from "../src/builtinProviders";

vi.mock("obsidian", async () => {
	const actual = await vi.importActual<typeof import("obsidian")>("obsidian");
	return {
		...actual,
		requestUrl: vi.fn(),
	};
});

function createSseResponse(lines: string[]): Response {
	const payload = lines.join("\n") + "\n";
	const bytes = new TextEncoder().encode(payload);
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
	return new Response(stream, {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

describe("builtinProviders", () => {
	const originalFetch = globalThis.fetch;

	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.clearAllMocks();
	});

	it("streams OpenAI-compatible SSE chunks including reasoning_content", async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			createSseResponse([
				'data: {"choices":[{"delta":{"reasoning_content":"Think step"}}]}',
				'data: {"choices":[{"delta":{"content":"Hello "}}]}',
				'data: {"choices":[{"delta":{"content":"world"}}]}',
				"data: [DONE]",
			]),
		);
		globalThis.fetch = fetchMock as any;

		const updates: string[] = [];
		const out = await executeBuiltinProvider({
			provider: {
				id: "p-openai",
				name: "DeepSeek",
				type: "deepseek",
				url: "https://api.deepseek.com/v1",
				apiKey: "sk-test",
				model: "deepseek-reasoner",
			},
			messages: [{ role: "user", content: "Hi" }],
			onProgress: (_chunk, acc) => updates.push(acc),
		});

		expect(out).toBe("<think>Think step</think>\n\nHello world");
		expect(updates.at(-1)).toBe("<think>Think step</think>\n\nHello world");
		expect(fetchMock).toHaveBeenCalledWith(
			"https://api.deepseek.com/v1/chat/completions",
			expect.objectContaining({
				method: "POST",
				headers: expect.objectContaining({
					Authorization: "Bearer sk-test",
				}),
			}),
		);
	});

	it("streams Anthropic Messages SSE with system prompt extraction", async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			createSseResponse([
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Crisp "}}',
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"prose."}}',
			]),
		);
		globalThis.fetch = fetchMock as any;

		const out = await executeBuiltinProvider({
			provider: {
				id: "p-claude",
				name: "Claude",
				type: "anthropic",
				url: "https://api.anthropic.com/v1",
				apiKey: "sk-ant",
				model: "claude-sonnet-4-5",
			},
			messages: [
				{ role: "system", content: "Be concise" },
				{ role: "user", content: "Draft" },
			],
		});

		expect(out).toBe("Crisp prose.");
		const body = JSON.parse(fetchMock.mock.calls[0][1].body);
		expect(body.system).toBe("Be concise");
		expect(body.messages).toEqual([{ role: "user", content: "Draft" }]);
	});

	it("streams Google Gemini SSE with thought and text parts", async () => {
		const fetchMock = vi.fn().mockResolvedValue(
			createSseResponse([
				'data: {"candidates":[{"content":{"parts":[{"text":"Plan","thought":true}]}}]}',
				'data: {"candidates":[{"content":{"parts":[{"text":"Answer text"}]}}]}',
			]),
		);
		globalThis.fetch = fetchMock as any;

		const out = await executeBuiltinProvider({
			provider: {
				id: "p-gemini",
				name: "Gemini",
				type: "gemini",
				apiKey: "gm-key",
				model: "gemini-2.5-pro",
			},
			messages: [
				{ role: "system", content: "Sys" },
				{ role: "user", content: "Ask" },
			],
		});

		expect(out).toBe("<think>Plan</think>\n\nAnswer text");
		expect(fetchMock.mock.calls[0][0]).toContain(
			"/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=gm-key",
		);
	});

	it("falls back to Obsidian requestUrl when fetch fails with CORS TypeError", async () => {
		globalThis.fetch = vi
			.fn()
			.mockRejectedValue(new TypeError("Failed to fetch")) as any;
		vi.mocked(requestUrl).mockResolvedValue({
			json: {
				choices: [{ message: { content: "Fallback answer" } }],
			},
		} as any);

		const out = await executeBuiltinProvider({
			provider: {
				id: "p-proxy",
				name: "Proxy",
				type: "openai",
				url: "https://proxy.example.com/v1",
				apiKey: "k",
				model: "gpt-4.1",
			},
			prompt: "Test",
		});

		expect(out).toBe("Fallback answer");
		expect(requestUrl).toHaveBeenCalledTimes(1);
	});

	it("fetches available models across OpenAI and Gemini formats", async () => {
		vi.mocked(requestUrl)
			.mockResolvedValueOnce({
				json: { data: [{ id: "gpt-4.1" }, { id: "gpt-4o-mini" }] },
			} as any)
			.mockResolvedValueOnce({
				json: {
					models: [
						{
							name: "models/gemini-2.5-pro",
							supportedGenerationMethods: ["generateContent"],
						},
						{
							name: "models/text-embedding-004",
							supportedGenerationMethods: ["embedContent"],
						},
					],
				},
			} as any);

		const openaiModels = await fetchBuiltinProviderModels({
			id: "1",
			name: "OpenAI",
			type: "openai",
			apiKey: "k",
		});
		expect(openaiModels).toEqual(["gpt-4.1", "gpt-4o-mini"]);

		const geminiModels = await fetchBuiltinProviderModels({
			id: "2",
			name: "Gemini",
			type: "gemini",
			apiKey: "k",
		});
		expect(geminiModels).toEqual(["gemini-2.5-pro"]);
	});
});
