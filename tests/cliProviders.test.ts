import { describe, expect, it } from "vitest";
import {
	buildAgyCliArgs,
	buildClaudeCliArgs,
	formatCliAccumulated,
	formatConversationForClaudeStdin,
	formatPromptForAgyPrint,
	formatTurnModeSuffix,
	normalizeVaultRelativePath,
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
		).toEqual({ updated: false, sessionId: "c1" });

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

	it("parses Claude subscription headless stream-json init, thinking, and text deltas", () => {
		const acc: CliStreamAccumulator = { thinking: "", answer: "" };

		expect(
			parseClaudeStreamLine(
				'{"type":"system","subtype":"init","session_id":"sid-42"}',
				acc,
			),
		).toEqual({ updated: false, sessionId: "sid-42" });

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
			aiProviders: { main: null },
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

	it("normalizes vault-relative paths including macOS /private/tmp alias", () => {
		expect(
			normalizeVaultRelativePath(
				"/private/tmp/my-vault/notes/hero.md",
				"/tmp/my-vault",
			),
		).toBe("notes/hero.md");
		expect(
			normalizeVaultRelativePath(
				"/Users/writer/vault/world/rules.md",
				"/Users/writer/vault/",
			),
		).toBe("world/rules.md");
	});

	it("extracts read, search, and write tool activity from agy and claude stream-json events", () => {
		const acc: CliStreamAccumulator = { thinking: "", answer: "" };
		const agyRead = parseAgyStreamLine(
			'{"event":"step_update","step_update":{"step_type":"tool","state":"ACTIVE","tool_name":"read_file","tool_info":{"name":"read_file","parameters":{"Path":"/tmp/vault/notes/hero.md"}}}}',
			acc,
			"/tmp/vault",
		);
		expect(agyRead).toEqual({
			updated: false,
			toolActivities: [
				{
					tool: "read_file",
					target: "notes/hero.md",
					kind: "read",
				},
			],
		});

		const agyEdit = parseAgyStreamLine(
			'{"event":"step_update","step_update":{"step_type":"tool","state":"ACTIVE","tool_name":"edit_file","tool_info":{"name":"edit_file","parameters":{"Path":"/tmp/vault/notes/backlink.md"}}}}',
			acc,
			"/tmp/vault",
		);
		expect(agyEdit).toEqual({
			updated: false,
			toolActivities: [
				{
					tool: "edit_file",
					target: "notes/backlink.md",
					kind: "write",
				},
			],
		});

		const claudeTools = parseClaudeStreamLine(
			'{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"/private/tmp/vault/notes/style.md"}},{"type":"tool_use","name":"Grep","input":{"pattern":"harbor"}},{"type":"tool_use","name":"Edit","input":{"file_path":"/private/tmp/vault/notes/backlink.md"}}]}}',
			acc,
			"/tmp/vault",
		);
		expect(claudeTools).toEqual({
			updated: false,
			toolActivities: [
				{
					tool: "Read",
					target: "notes/style.md",
					kind: "read",
				},
				{
					tool: "Grep",
					target: "harbor",
					kind: "search",
				},
				{
					tool: "Edit",
					target: "notes/backlink.md",
					kind: "write",
				},
			],
		});
	});

	it("builds cache-preserving CLI args and resumable payloads for off, read, and write vault modes", () => {
		const plainArgs = buildClaudeCliArgs("sonnet", "Be concise", "off");
		expect(plainArgs).toContain("--safe-mode");
		expect(plainArgs).toContain("--no-session-persistence");
		expect(plainArgs[plainArgs.indexOf("--tools") + 1]).toBe("");

		const readArgs = buildClaudeCliArgs("sonnet", "Be concise", "read");
		expect(readArgs).toContain("--restricted");
		expect(readArgs).not.toContain("--no-session-persistence");
		expect(readArgs[readArgs.indexOf("--tools") + 1]).toBe(
			"Read,Glob,Grep,Edit,Write",
		);
		expect(readArgs[readArgs.indexOf("--permission-mode") + 1]).toBe(
			"plan",
		);
		expect(readArgs[readArgs.indexOf("--allowedTools") + 1]).toBe(
			"Read,Glob,Grep",
		);

		const writeArgs = buildClaudeCliArgs(
			"sonnet",
			"Be concise",
			"write",
			"sid-42",
		);
		expect(writeArgs).toContain("--restricted");
		expect(writeArgs[writeArgs.indexOf("--resume") + 1]).toBe("sid-42");
		expect(writeArgs[writeArgs.indexOf("--tools") + 1]).toBe(
			"Read,Glob,Grep,Edit,Write",
		);
		expect(writeArgs[writeArgs.indexOf("--permission-mode") + 1]).toBe(
			"acceptEdits",
		);
		expect(writeArgs[writeArgs.indexOf("--allowedTools") + 1]).toBe(
			"Read,Glob,Grep,Edit,Write",
		);
		// Identical unified system prompt across read & write preserves prefix cache
		expect(readArgs[readArgs.indexOf("--system-prompt") + 1]).toBe(
			writeArgs[writeArgs.indexOf("--system-prompt") + 1],
		);
		expect(readArgs[readArgs.indexOf("--system-prompt") + 1]).toContain(
			"Obsidian vault assistant mode",
		);

		expect(buildAgyCliArgs("default", "hi", "read")).toContain(
			"--mode=plan",
		);
		const agyWriteArgs = buildAgyCliArgs("default", "hi", "write", "c1");
		expect(agyWriteArgs).toContain("--mode=accept-edits");
		expect(agyWriteArgs).toContain("--conversation=c1");

		const agyFirstPrompt = formatPromptForAgyPrint(
			[{ role: "user", content: "Check style" }],
			"read",
			false,
		);
		expect(agyFirstPrompt).toContain("Obsidian vault assistant mode");
		expect(agyFirstPrompt).toContain(formatTurnModeSuffix("read"));

		const agyResumedPrompt = formatPromptForAgyPrint(
			[
				{ role: "system", content: "Keep tone crisp" },
				{ role: "user", content: "Check style" },
				{ role: "assistant", content: "Checked." },
				{ role: "user", content: "Batch rename" },
			],
			"write",
			true,
		);
		expect(agyResumedPrompt).not.toContain("<conversation_history>");
		expect(agyResumedPrompt).toContain("Batch rename");
		expect(agyResumedPrompt).toContain(formatTurnModeSuffix("write"));

		const claudeResumedStdin = formatConversationForClaudeStdin(
			[
				{ role: "user", text: "Turn 1" },
				{ role: "assistant", text: "Reply 1" },
				{ role: "user", text: "Turn 2 edit" },
			],
			"write",
			true,
		);
		expect(claudeResumedStdin).not.toContain("<conversation_history>");
		expect(claudeResumedStdin).toContain("Turn 2 edit");
		expect(claudeResumedStdin).toContain(formatTurnModeSuffix("write"));
	});
});
