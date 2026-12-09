import { describe, expect, it } from "vitest";
import {
	formatCliAccumulated,
	formatConversationForClaudeStdin,
	formatPromptForAgyPrint,
	parseAgyModelsOutput,
	parseAgyStreamLine,
	parseClaudeStreamLine,
	type CliStreamAccumulator,
} from "../src/cliProviders";
import { ensureDefaultSubscriptionProviders } from "../src/builtinProviders";
import type { LocalGPTSettings } from "../src/interfaces";

describe("cliProviders", () => {
	it("parses Google Antigravity headless stream-json events", () => {
		const acc: CliStreamAccumulator = { thinking: "", answer: "" };

		expect(
			parseAgyStreamLine(
				'{"event":"init","conversation_id":"c1"}',
				acc,
			),
		).toEqual({ updated: false });

		expect(
			parseAgyStreamLine(
				'{"event":"step_update","step_update":{"step_type":"agent_response","state":"ACTIVE","text_delta":"First "}}',
				acc,
			),
		).toEqual({ updated: true });

		expect(
			parseAgyStreamLine(
				'{"event":"step_update","step_update":{"step_type":"agent_response","state":"DONE","text_delta":"sentence."}}',
				acc,
			),
		).toEqual({ updated: true });

		expect(formatCliAccumulated(acc)).toBe("First sentence.");
	});

	it("parses Claude subscription headless stream-json thinking and text deltas", () => {
		const acc: CliStreamAccumulator = { thinking: "", answer: "" };

		expect(
			parseClaudeStreamLine(
				'{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Check tone"}}}',
				acc,
			),
		).toEqual({ updated: true });

		expect(formatCliAccumulated(acc)).toBe("<think>Check tone");

		expect(
			parseClaudeStreamLine(
				'{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"Clean draft"}}}',
				acc,
			),
		).toEqual({ updated: true });

		expect(formatCliAccumulated(acc)).toBe(
			"<think>Check tone</think>\n\nClean draft",
		);
	});

	it("parses agy models output in both piped tab and TTY column formats", () => {
		const raw = [
			"Fetching available models...",
			"gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
			"\r⠋ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)",
			"claude-opus-5-5-high\tClaude Opus 5.5 (High)",
		].join("\n");

		expect(parseAgyModelsOutput(raw)).toEqual([
			"default",
			"gemini-4-carbon-medium",
			"gemini-4-neon-high",
			"claude-opus-5-5-high",
		]);
	});

	it("formats multi-turn history cleanly for Claude stdin and Antigravity print mode", () => {
		const stdin = formatConversationForClaudeStdin([
			{ role: "user", text: "What could happen next?" },
			{ role: "assistant", text: "Two possibilities..." },
			{ role: "user", text: "Expand the second one." },
		]);
		expect(stdin).toContain("<conversation_history>");
		expect(stdin).toContain("Two possibilities...");
		expect(stdin).toContain("Expand the second one.");

		const agyPrompt = formatPromptForAgyPrint([
			{ role: "system", content: "Third-person limited POV" },
			{ role: "user", content: "Tighten this paragraph" },
		]);
		expect(agyPrompt).toContain("<system_instructions>");
		expect(agyPrompt).toContain("Third-person limited POV");
		expect(agyPrompt).toContain("Tighten this paragraph");
	});

	it("seeds Antigravity and Claude subscription providers on fresh settings", () => {
		const settings: LocalGPTSettings = {
			aiProviders: { main: null, embedding: null, vision: null },
			defaults: {},
			actions: [],
			_version: 11,
		};

		const changed = ensureDefaultSubscriptionProviders(settings);
		expect(changed).toBe(true);
		expect(settings.builtinProviders?.map((p) => p.type)).toEqual([
			"antigravity-cli",
			"claude-cli",
		]);
		expect(settings.aiProviders.main).toBe("builtin-antigravity");
	});
});
