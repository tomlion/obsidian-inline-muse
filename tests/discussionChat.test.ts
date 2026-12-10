import { describe, expect, it, vi } from "vitest";
import { TFile, type App } from "obsidian";
import {
	DEFAULT_DISCUSSION_SYSTEM_PROMPT,
	buildDiscussionMessages,
	buildVaultMapSummary,
	detectAtMentionQuery,
	executeDiscussionTurn,
	extractSurroundingNoteContext,
	extractThinkingAndAnswer,
	loadDirectContextFiles,
} from "../src/discussionChat";

vi.mock("obsidian");

describe("discussionChat", () => {
	it("extracts streaming and completed thinking blocks", () => {
		const openState = extractThinkingAndAnswer("<think>Drafting options");
		expect(openState).toEqual({
			thinking: "Drafting options",
			answer: "",
			isThinkingOpen: true,
		});

		const closedState = extractThinkingAndAnswer(
			"<think>Check pacing</think>\n\nThe lantern flickered against the wet stone.",
		);
		expect(closedState).toEqual({
			thinking: "Check pacing",
			answer: "The lantern flickered against the wet stone.",
			isThinkingOpen: false,
		});

		const plainState = extractThinkingAndAnswer("Direct prose output");
		expect(plainState).toEqual({
			thinking: "",
			answer: "Direct prose output",
			isThinkingOpen: false,
		});
	});

	it("loads custom context files directly from vault without embedding provider", async () => {
		const worldFile = new TFile();
		worldFile.path = "notes/worldbuilding.md";
		worldFile.extension = "md";

		const styleFile = new TFile();
		styleFile.path = "notes/style-guide.md";
		styleFile.extension = "md";

		const contents: Record<string, string> = {
			"notes/worldbuilding.md": "Harbor district setting notes",
			"notes/style-guide.md": "Prefer short sentences and concrete verbs",
		};

		const app = {
			vault: {
				getAbstractFileByPath: vi.fn((path: string) => {
					if (path === "notes/worldbuilding.md") return worldFile;
					if (path === "notes/style-guide.md") return styleFile;
					return null;
				}),
				cachedRead: vi.fn(
					async (file: TFile) => contents[file.path] || "",
				),
			},
		} as unknown as App;

		const loaded = await loadDirectContextFiles(
			app,
			[
				"notes/worldbuilding.md",
				"notes/style-guide.md",
				"notes/worldbuilding.md",
				"notes/missing.md",
			],
			10_000,
		);

		expect(loaded).toContain('<context_file path="notes/worldbuilding.md">');
		expect(loaded).toContain("Harbor district setting notes");
		expect(loaded).toContain('<context_file path="notes/style-guide.md">');
		expect(loaded).toContain("Prefer short sentences and concrete verbs");
		expect(app.vault.cachedRead).toHaveBeenCalledTimes(2);
	});

	it("builds multi-turn chat messages with custom context, selected text, and stripped reasoning", () => {
		const messages = buildDiscussionMessages({
			systemPrompt: "Keep third-person limited POV",
			selectedText: "He paused on the top step and looked back at the harbor.",
			customContext:
				'<context_file path="notes/worldbuilding.md">Harbor notes</context_file>',
			activeFilePath: "chapters/chapter-01.md",
			messages: [
				{ role: "user", content: "How can we make this action more vivid?" },
				{
					role: "assistant",
					content:
						"<think>Brainstorming</think>Let him scrape mud off his boot heel while glancing down.",
				},
				{ role: "user", content: "Great, expand that into two clean sentences." },
			],
			imagesInBase64: ["img_b64"],
		});

		expect(messages).toHaveLength(4);
		expect(messages[0].role).toBe("system");
		expect(messages[0].content).toContain("Keep third-person limited POV");
		expect(messages[0].content).toContain("Active note: chapters/chapter-01.md");
		expect(messages[0].content).toContain("<custom_context>");
		expect(messages[0].content).toContain("<selected_text>");
		expect(messages[1]).toEqual({
			role: "user",
			content: "How can we make this action more vivid?",
			images: ["img_b64"],
		});
		expect(messages[2]).toEqual({
			role: "assistant",
			content: "Let him scrape mud off his boot heel while glancing down.",
		});
		expect(messages[3]).toEqual({
			role: "user",
			content: "Great, expand that into two clean sentences.",
		});
	});

	it("falls back to DEFAULT_DISCUSSION_SYSTEM_PROMPT when systemPrompt is empty", () => {
		const messages = buildDiscussionMessages({
			selectedText: "Sample paragraph",
			customContext: "",
			messages: [{ role: "user", content: "Expand this" }],
		});

		expect(messages[0].content).toContain(DEFAULT_DISCUSSION_SYSTEM_PROMPT);
	});

	it("executes streaming multi-turn request through AI Providers SDK", async () => {
		const updates: string[] = [];
		const execute = vi.fn().mockImplementation(async ({ onProgress }) => {
			onProgress?.("First ", "First ");
			onProgress?.("draft", "First draft");
			return "First draft";
		});

		const result = await executeDiscussionTurn({
			aiProviders: {
				version: 5,
				providers: [],
				execute,
				checkCompatibility: vi.fn(),
			} as any,
			provider: {
				id: "p1",
				name: "Gemini",
				type: "gemini",
				model: "gemini-2.5-pro",
			},
			messages: [
				{ role: "system", content: "sys" },
				{ role: "user", content: "hello" },
			],
			abortController: new AbortController(),
			onUpdate: (acc) => updates.push(acc),
		});

		expect(result).toBe("First draft");
		expect(updates).toEqual(["First ", "First draft"]);
		expect(execute).toHaveBeenCalledWith(
			expect.objectContaining({
				messages: [
					{ role: "system", content: "sys" },
					{ role: "user", content: "hello" },
				],
				options: {},
			}),
		);
	});

	it("detects @file mention trigger accurately", () => {
		expect(detectAtMentionQuery("@world", 6)).toEqual({
			start: 0,
			query: "world",
		});
		expect(detectAtMentionQuery("Check @character", 16)).toEqual({
			start: 6,
			query: "character",
		});
		expect(detectAtMentionQuery("参考一下，@设定", 8)).toEqual({
			start: 5,
			query: "设定",
		});
		expect(detectAtMentionQuery("email@example.com", 17)).toBeNull();
	});

	it("extracts surrounding note context and builds lightweight vault map", () => {
		const note = "Before paragraph one.\nSelected line.\nAfter paragraph two.";
		const start = note.indexOf("Selected line.");
		const end = start + "Selected line.".length;
		const surrounding = extractSurroundingNoteContext(note, start, end, 100);
		expect(surrounding.before).toBe("Before paragraph one.");
		expect(surrounding.after).toBe("After paragraph two.");

		const map = buildVaultMapSummary([
			".obsidian/plugins.json",
			"notes/b.md",
			"notes/a.md",
			"notes/a.md",
			"chapters/ch1.md",
		]);
		expect(map).toBe("chapters/ch1.md\nnotes/a.md\nnotes/b.md");

		const messages = buildDiscussionMessages({
			selectedText: "Selected line.",
			customContext: "",
			activeFilePath: "chapters/ch1.md",
			surroundingBefore: surrounding.before,
			surroundingAfter: surrounding.after,
			vaultMap: map,
			messages: [{ role: "user", content: "Expand" }],
		});
		expect(messages[0].content).toContain("<vault_files>");
		expect(messages[0].content).toContain("<surrounding_context_before>");
		expect(messages[0].content).toContain("<surrounding_context_after>");
	});
});
