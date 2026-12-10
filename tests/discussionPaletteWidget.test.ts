import { describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { EditorSelection, EditorState } from "@codemirror/state";
import { tick } from "svelte";
import {
	discussionPalettePlugin,
	hideDiscussionPalette,
	showDiscussionPalette,
} from "../src/ui/discussionPalettePlugin";

function createEditor(doc = "First line.\nSecond line.") {
	const host = document.createElement("div");
	document.body.appendChild(host);
	const view = new EditorView({
		parent: host,
		state: EditorState.create({
			doc,
			selection: EditorSelection.range(0, 11),
			extensions: [discussionPalettePlugin],
		}),
	});
	return { host, view };
}

describe("DiscussionPalette CM6 widget integration", () => {
	it("supports fresh session per selection, @ context attachment, multi-turn chat, and apply actions", async () => {
		const { host, view } = createEditor();
		const sendTurn = vi
			.fn()
			.mockImplementationOnce(async ({ onStreamUpdate, onToolActivity }) => {
				onToolActivity?.({
					tool: "read_file",
					target: "notes/hero.md",
					kind: "read",
				});
				onStreamUpdate("Suggestion one.");
				return "Suggestion one.";
			})
			.mockImplementationOnce(async ({ onStreamUpdate, onToolActivity }) => {
				onToolActivity?.({
					tool: "edit_file",
					target: "notes/hero.md",
					kind: "write",
				});
				onStreamUpdate("Expanded final prose.");
				return "Expanded final prose.";
			});
		const applyText = vi.fn();
		const closeHandler = vi.fn();

		showDiscussionPalette(view, 0, {
			selectedText: "First line.",
			canReplaceSelection: true,
			initialContextFiles: ["notes/rules.md"],
			pinnedContextFiles: ["notes/rules.md"],
			initialVaultAccessMode: "read",
			canUseVaultAccess: true,
			getFiles: () => [
				{ path: "notes/rules.md", basename: "rules", extension: "md" },
				{ path: "notes/hero.md", basename: "hero", extension: "md" },
			],
			providerName: "Antigravity",
			modelName: "default",
			onSendTurn: sendTurn,
			onApplyText: applyText,
			onClose: closeHandler,
		});
		await tick();

		// Selection highlight & pre-attached context chip visible
		expect(host.querySelector(".local-gpt-fake-selection")).toBeTruthy();
		expect(host.textContent).toContain("rules");

		// Attach another custom context file via @ mention in textarea
		const textarea = host.querySelector(
			".inline-muse-textarea",
		) as HTMLTextAreaElement;
		expect(textarea).toBeTruthy();
		textarea.value = "@hero";
		textarea.selectionStart = 5;
		textarea.selectionEnd = 5;
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		await tick();

		const fileOption = host.querySelector(
			".inline-muse-dropdown .local-gpt-dropdown-item",
		) as HTMLElement;
		expect(fileOption?.textContent).toContain("hero");
		fileOption.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		await tick();
		expect(host.textContent).toContain("hero");

		// Turn 1
		textarea.value = "Critique this sentence";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		textarea.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
		);
		await tick();
		await new Promise((r) => setTimeout(r, 10));
		await tick();

		expect(sendTurn).toHaveBeenCalledTimes(1);
		expect(sendTurn.mock.calls[0][0].vaultAccessMode).toBe("read");
		expect(sendTurn.mock.calls[0][0].contextFiles).toEqual([
			"notes/rules.md",
			"notes/hero.md",
		]);
		expect(host.textContent).toContain("Suggestion one.");
		expect(host.querySelector(".inline-muse-sources")?.textContent).toContain(
			"notes/hero.md",
		);

		// Switch to Direct Edit mode via mode pill dropdown before Turn 2
		const modePill = host.querySelector(
			".inline-muse-mode-pill",
		) as HTMLButtonElement;
		expect(modePill).toBeTruthy();
		modePill.click();
		await tick();

		const writeOption = host.querySelector(
			'.inline-muse-mode-option[data-mode="write"]',
		) as HTMLElement;
		expect(writeOption).toBeTruthy();
		writeOption.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
		await tick();
		expect(
			host.querySelector(".inline-muse-shell.is-write-armed"),
		).toBeTruthy();

		// Alt+M cycles write -> off -> read -> write
		textarea.dispatchEvent(
			new KeyboardEvent("keydown", {
				altKey: true,
				code: "KeyM",
				bubbles: true,
			}),
		);
		await tick();
		expect(
			host.querySelector(".inline-muse-shell.is-write-armed"),
		).toBeNull();
		textarea.dispatchEvent(
			new KeyboardEvent("keydown", {
				altKey: true,
				code: "KeyM",
				bubbles: true,
			}),
		);
		textarea.dispatchEvent(
			new KeyboardEvent("keydown", {
				altKey: true,
				code: "KeyM",
				bubbles: true,
			}),
		);
		await tick();
		expect(
			host.querySelector(".inline-muse-shell.is-write-armed"),
		).toBeTruthy();

		// Turn 2 (multi-turn history includes Turn 1 user + assistant + Turn 2 user)
		textarea.value = "Expand it cleanly";
		textarea.dispatchEvent(new Event("input", { bubbles: true }));
		textarea.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
		);
		await tick();
		await new Promise((r) => setTimeout(r, 10));
		await tick();

		expect(sendTurn).toHaveBeenCalledTimes(2);
		expect(sendTurn.mock.calls[1][0].vaultAccessMode).toBe("write");
		expect(
			host.querySelector(".inline-muse-sources.is-modified")?.textContent,
		).toContain("notes/hero.md");
		expect(sendTurn.mock.calls[1][0].history).toEqual([
			{ role: "user", content: "Critique this sentence" },
			{ role: "assistant", content: "Suggestion one." },
			{ role: "user", content: "Expand it cleanly" },
		]);

		// Click Insert Below on latest reply
		const insertButtons = host.querySelectorAll(
			".inline-muse-action-btn.is-primary",
		);
		expect(insertButtons.length).toBe(2);
		(insertButtons[1] as HTMLButtonElement).click();
		expect(applyText).toHaveBeenCalledWith({
			text: "Expanded final prose.",
			mode: "insert",
			keepOpen: false,
		});

		// Opening again on new selection creates a fresh empty session
		hideDiscussionPalette(view);
		showDiscussionPalette(view, 12, {
			selectedText: "Second line.",
			canReplaceSelection: true,
			initialContextFiles: [],
			pinnedContextFiles: [],
			onSendTurn: sendTurn,
			onApplyText: applyText,
			onClose: closeHandler,
		});
		await tick();
		expect(host.querySelector(".inline-muse-thread")).toBeNull();

		hideDiscussionPalette(view);
		view.destroy();
		host.remove();
	});
});
