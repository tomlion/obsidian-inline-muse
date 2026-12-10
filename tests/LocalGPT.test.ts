import { waitForAI } from "../src/aiClient";
import { beforeEach, describe, expect, it, vi } from "vitest";
import LocalGPT from "../src/main";
import { App, Notice, PluginManifest, TFile } from "obsidian";
import type { LocalGPTSettings } from "../src/interfaces";
import { showActionPalette } from "../src/ui/actionPalettePlugin";
import { enhanceWithContext } from "../src/contextEnhancer";

vi.mock("obsidian");
vi.mock("../src/spinnerPlugin", () => ({
	spinnerPlugin: {},
}));
vi.mock("../src/logger");
vi.mock("../src/ui/actionPalettePlugin", () => ({
	actionPalettePlugin: [],
	showActionPalette: vi.fn(),
	hideActionPalette: vi.fn(),
}));

describe("LocalGPT", () => {
	let plugin: LocalGPT;

	beforeEach(() => {
		vi.clearAllMocks();
		const app = {
			workspace: { updateOptions: vi.fn() },
			vault: {
				getName: vi.fn().mockReturnValue("Test Vault"),
				getAbstractFileByPath: vi.fn().mockReturnValue(null),
			},
		} as unknown as App;
		plugin = new LocalGPT(app, {} as PluginManifest);
		(plugin as any).app = app;
		(plugin as any).manifest = { id: "local-gpt" };
	});

	it("persists settings and actions across load and save", async () => {
		const stored: LocalGPTSettings = {
			aiProviders: { main: "zai-1" },
			actions: [
				{
					id: "action",
					name: "Translate",
					prompt: "Translate",
				},
			],
			_version: 11,
		};
		(plugin as any).loadData = vi.fn(async () =>
			JSON.parse(JSON.stringify(stored)),
		);
		(plugin as any).saveData = vi.fn();
		vi.spyOn(plugin, "reload").mockImplementation(() => {});
		await plugin.loadSettings();
		await plugin.saveSettings();
		expect((plugin as any).saveData).toHaveBeenCalledWith(
			expect.objectContaining({
				aiProviders: { main: "zai-1" },
				actions: stored.actions,
				_version: 11,
			}),
		);
	});

	it("dispatches saved actions and freeform model overrides through execute", async () => {
		plugin.settings = {
			aiProviders: { main: "zai-1" },
			actions: [],
			_version: 11,
		};
		const execute = vi.fn().mockResolvedValue("answer");
		vi.mocked(waitForAI).mockResolvedValue({
			promise: Promise.resolve({
				providers: [
					{
						id: "zai-1",
						name: "Z.AI",
						type: "zai",
						model: "glm-5.3-flash",
					},
				],
				version: 5,
				execute,
				checkCompatibility: vi.fn(),
			} as any),
			cancel: vi.fn(),
		});
		vi.spyOn(plugin as any, "applyTextResult").mockImplementation(() => {});
		const editor = {
			cm: { state: { field: vi.fn() }, plugin: vi.fn() },
			getSelection: () => "word",
			getCursor: () => ({ line: 0, ch: 0 }),
			posToOffset: () => 0,
		};
		await plugin.runAction(
			{ name: "Translate", prompt: "Translate" },
			editor as any,
		);
		expect(execute.mock.calls[0][0].provider.model).toBe("glm-5.3-flash");
		plugin.actionPaletteModelProviderId = "zai-1";
		plugin.actionPaletteModel = "glm-4.7";
		await plugin.runFreeform(editor as any, "Translate", [], "zai-1");
		expect(execute.mock.calls[1][0].provider.model).toBe("glm-4.7");
	});

	it("processText strips thinking tags and the selected text", () => {
		const selection = "{{SELECTION}}";
		const result = plugin.processText(
			`<think>internal</think>Final ${selection}`,
			selection,
		);

		expect(result).toBe("\nFinal\n");
	});

	describe.each([false, true])(
		"result placement with replace=%s",
		(replace) => {
			let execute: ReturnType<typeof vi.fn>;
			let editor: any;

			beforeEach(() => {
				plugin.settings = {
					aiProviders: { main: "provider" },
					actions: [],
					_version: 11,
				};
				execute = vi.fn();
				vi.mocked(waitForAI).mockResolvedValue({
					promise: Promise.resolve({
						version: 5,
						providers: [
							{
								id: "provider",
								name: "Provider",
								type: "openai",
							},
						],
						execute,
						checkCompatibility: vi.fn(),
					} as any),
					cancel: vi.fn(),
				});
				editor = {
					cm: { state: { field: vi.fn() }, plugin: vi.fn() },
					getSelection: () => "dive",
					getCursor: (which: string) => ({
						line: 0,
						ch: which === "from" ? 0 : 4,
					}),
					posToOffset: (position: { ch: number }) => position.ch,
					offsetToPos: (offset: number) => ({ line: 0, ch: offset }),
					lastLine: vi.fn().mockReturnValue(0),
					replaceRange: vi.fn(),
				};
			});

			it.each(["", " \n\t", "<think>Only reasoning</think>"])(
				"does not write an empty visible answer: %j",
				async (result) => {
					execute.mockResolvedValue(result);
					await plugin.runAction(
						{ name: "Translate", prompt: "Translate", replace },
						editor,
					);
					expect(editor.replaceRange).not.toHaveBeenCalled();
					expect(Notice).not.toHaveBeenCalled();
					expect(plugin.abortControllers).toEqual([]);
				},
			);

			it("leaves the note unchanged after a provider error and shows it once", async () => {
				execute.mockRejectedValue(
					new Error("Synthetic provider failure"),
				);
				await plugin.runAction(
					{ name: "Translate", prompt: "Translate", replace },
					editor,
				);
				expect(editor.replaceRange).not.toHaveBeenCalled();
				expect(Notice).toHaveBeenCalledExactlyOnceWith(
					expect.stringContaining("Synthetic provider failure"),
				);
				expect(plugin.abortControllers).toEqual([]);
			});

			it("does not write empty text before the last line", async () => {
				editor.lastLine.mockReturnValue(1);
				execute.mockResolvedValue("");
				await plugin.runAction(
					{ name: "Translate", prompt: "Translate", replace },
					editor,
				);
				expect(editor.replaceRange).not.toHaveBeenCalled();
			});

			it("preserves nonempty Markdown and indentation after thinking removal", async () => {
				const answer = "# Heading\n\n- 潜水\n  - Detail";
				execute.mockResolvedValue(
					`<think>Reasoning</think> \n${answer}\n `,
				);
				await plugin.runAction(
					{ name: "Translate", prompt: "Translate", replace },
					editor,
				);
				if (replace) {
					expect(editor.replaceRange).toHaveBeenCalledExactlyOnceWith(
						answer,
						{ line: 0, ch: 0 },
						{ line: 0, ch: 4 },
					);
				} else {
					expect(editor.replaceRange).toHaveBeenCalledExactlyOnceWith(
						`\n\n${answer}\n`,
						{ line: 1, ch: 0 },
					);
				}
				expect(Notice).not.toHaveBeenCalled();
			});

			it.each(["", "潜水"])(
				"preserves late cancellation behavior for %j",
				async (result) => {
					execute.mockImplementation(async ({ abortController }) => {
						abortController.abort();
						return result;
					});
					await plugin.runAction(
						{ name: "Translate", prompt: "Translate", replace },
						editor,
					);
					expect(editor.replaceRange).toHaveBeenCalledTimes(
						result ? 1 : 0,
					);
					expect(Notice).not.toHaveBeenCalled();
					expect(plugin.abortControllers).toEqual([]);
				},
			);
		},
	);

	it("runFreeform forwards system prompt to executeAction", async () => {
		const executeAction = vi
			.spyOn(plugin as any, "executeAction")
			.mockResolvedValue(undefined);
		const editor = {} as any;

		await plugin.runFreeform(
			editor,
			"user input",
			["file.md"],
			"provider-1",
			"system prompt",
		);

		expect(executeAction).toHaveBeenCalledTimes(1);
		expect(executeAction).toHaveBeenCalledWith(
			expect.objectContaining({
				prompt: "user input",
				system: "system prompt",
				replace: false,
				selectedFiles: ["file.md"],
				overrideProviderId: "provider-1",
				selectionContextMode: "selection",
			}),
			editor,
		);
	});

	it("extracts only the selected text unless document context mode is enabled", () => {
		const editor = {
			cm: {},
			getSelection: vi.fn().mockReturnValue(""),
			getValue: vi.fn().mockReturnValue("Full document"),
			getCursor: vi.fn().mockReturnValue({ line: 0, ch: 0 }),
			posToOffset: vi.fn().mockReturnValue(0),
		};

		const selectedOnly = (plugin as any).extractSelectionContext(
			editor,
			"selection",
		);

		expect(selectedOnly.selectedTextRef.value).toBe("");
		expect(editor.getValue).not.toHaveBeenCalled();

		const documentMode = (plugin as any).extractSelectionContext(
			editor,
			"selection-or-document",
		);

		expect(documentMode.selectedTextRef.value).toBe("Full document");
	});

	it("preselects the active document only when nothing is selected", () => {
		const editorWithoutSelection = {
			getSelection: vi.fn().mockReturnValue(""),
		};
		const editorWithSelection = {
			getSelection: vi.fn().mockReturnValue("Selected text"),
		};
		(plugin as any).app.workspace.getActiveFile = vi
			.fn()
			.mockReturnValue({ path: "notes/active.md" });

		expect(
			(plugin as any).getActionPaletteInitialSelectedFiles(
				editorWithoutSelection,
			),
		).toEqual(["notes/active.md"]);
		expect(
			(plugin as any).getActionPaletteInitialSelectedFiles(
				editorWithSelection,
			),
		).toEqual([]);
	});

	it("opens the action palette with the active document selected and submits without direct document fallback", async () => {
		const addCommand = vi.fn();
		const runFreeform = vi
			.spyOn(plugin as any, "runFreeform")
			.mockResolvedValue(undefined);
		(plugin as any).addCommand = addCommand;
		(plugin as any).app.workspace.getActiveFile = vi
			.fn()
			.mockReturnValue({ path: "notes/active.md" });
		(plugin as any).settings = {
			aiProviders: { main: null },
			actions: [],
			actionPalette: { systemPromptActionId: null },
			_version: 11,
		};

		(plugin as any).addCommands();

		const paletteCommand = addCommand.mock.calls
			.map(([command]) => command)
			.find(
				(command: { id: string }) =>
					command.id === "local-gpt-action-palette",
			);
		expect(paletteCommand).toBeTruthy();

		const editor = {
			cm: {},
			getCursor: vi.fn().mockReturnValue({ line: 0, ch: 0 }),
			posToOffset: vi.fn().mockReturnValue(0),
			getSelection: vi.fn().mockReturnValue(""),
		};

		await paletteCommand.editorCallback(editor);

		expect(showActionPalette).toHaveBeenCalledTimes(1);
		const [, , options] = (showActionPalette as any).mock.calls[0];
		expect(options.initialSelectedFiles).toEqual(["notes/active.md"]);

		options.onSubmit("Summarize this note", ["notes/active.md"]);

		expect(runFreeform).toHaveBeenCalledTimes(1);
		expect(runFreeform.mock.calls[0][0]).toBe(editor);
		expect(runFreeform.mock.calls[0][1]).toBe("Summarize this note");
		expect(runFreeform.mock.calls[0][2]).toEqual(["notes/active.md"]);
		expect(options.canReplaceSelection).toBe(false);
		expect(runFreeform.mock.calls[0][5]).toBe(false);
	});

	it("offers replace-selection only with a selection and forwards it to runFreeform (session-sticky)", async () => {
		const addCommand = vi.fn();
		const runFreeform = vi
			.spyOn(plugin as any, "runFreeform")
			.mockResolvedValue(undefined);
		(plugin as any).addCommand = addCommand;
		(plugin as any).app.workspace.getActiveFile = vi
			.fn()
			.mockReturnValue(null);
		(plugin as any).settings = {
			aiProviders: { main: null },
			actions: [],
			actionPalette: { systemPromptActionId: null },
			_version: 11,
		};
		(plugin as any).addCommands();
		const paletteCommand = addCommand.mock.calls
			.map(([command]) => command)
			.find(
				(command: { id: string }) =>
					command.id === "local-gpt-action-palette",
			);
		const editor = {
			cm: {},
			getCursor: vi.fn().mockReturnValue({ line: 0, ch: 0 }),
			posToOffset: vi.fn().mockReturnValue(0),
			getSelection: vi.fn().mockReturnValue("Selected sentence."),
		};

		expect((plugin as any).actionPaletteReplaceSelection).toBe(false);
		await paletteCommand.editorCallback(editor);
		const [, , options] = (showActionPalette as any).mock.calls.at(-1);
		expect(options.canReplaceSelection).toBe(true);
		expect(options.replaceSelection).toBe(false);

		options.onSubmit("Rewrite", [], undefined, true);
		expect(runFreeform.mock.calls.at(-1)?.[5]).toBe(true);
		options.onSubmit("Insert", [], undefined, false);
		expect(runFreeform.mock.calls.at(-1)?.[5]).toBe(false);

		// The choice sticks for the session (next palette opens with it).
		options.onReplaceSelectionChange(true);
		expect((plugin as any).actionPaletteReplaceSelection).toBe(true);
		await paletteCommand.editorCallback(editor);
		const [, , reopened] = (showActionPalette as any).mock.calls.at(-1);
		expect(reopened.replaceSelection).toBe(true);
	});

	it("runFreeform passes replace=true to executeAction in replace mode", async () => {
		const executeAction = vi
			.spyOn(plugin as any, "executeAction")
			.mockResolvedValue(undefined);
		const editor = {} as any;

		await plugin.runFreeform(editor, "Rewrite");
		expect(executeAction.mock.calls[0][0]).toEqual(
			expect.objectContaining({ replace: false }),
		);
		await plugin.runFreeform(editor, "Rewrite", [], null, undefined, true);
		expect(executeAction.mock.calls[1][0]).toEqual(
			expect.objectContaining({
				replace: true,
				selectionContextMode: "selection",
			}),
		);
	});

	it("reads attached @files directly as context without RAG or embeddings", async () => {
		const contextFile = new TFile();
		contextFile.path = "notes/context.md";
		contextFile.basename = "context";
		contextFile.extension = "md";

		const app = {
			vault: {
				getAbstractFileByPath: vi
					.fn()
					.mockImplementation((path: string) =>
						path === contextFile.path ? contextFile : null,
					),
				cachedRead: vi.fn().mockResolvedValue("Context document"),
			},
		} as any;

		const context = await enhanceWithContext({
			app,
			abortController: new AbortController(),
			selectedFiles: [contextFile.path],
		});

		expect(context).toContain("Context document");
		expect(context).toContain('path="notes/context.md"');
	});

	it("migrates legacy actions to generated ids", async () => {
		const legacySettings: LocalGPTSettings = {
			aiProviders: { main: null },
			actions: [
				{
					name: "Legacy one",
					prompt: "Prompt",
					system: "System",
				},
				{
					id: "existing-id",
					name: "Legacy two",
					prompt: "Prompt",
					system: "System",
				},
			],
			_version: 8,
		};

		const result = await (plugin as any).migrateSettings(legacySettings);

		expect(result.changed).toBe(true);
		expect(result.settings._version).toBe(11);
		expect(result.settings.actions[0].id).toBeTruthy();
		expect(result.settings.actions[1].id).toBe("existing-id");
		expect(
			new Set(result.settings.actions.map((action: any) => action.id))
				.size,
		).toBe(2);
	});

	it("migrates legacy system prompt selection from localStorage into settings", async () => {
		localStorage.setItem(
			"local-gpt:action-palette-system-prompt:Test Vault",
			JSON.stringify({ id: "preset-id" }),
		);
		const legacySettings: LocalGPTSettings = {
			aiProviders: { main: null },
			actions: [],
			_version: 9,
		};

		const result = await (plugin as any).migrateSettings(legacySettings);

		expect(result.changed).toBe(true);
		expect(result.settings._version).toBe(11);
		expect(result.settings.actionPalette?.systemPromptActionId).toBe(
			"preset-id",
		);
		expect(
			localStorage.getItem(
				"local-gpt:action-palette-system-prompt:Test Vault",
			),
		).toBeNull();
	});

	it("assigns generated ids to default actions on fresh load", async () => {
		const loadData = vi.fn().mockResolvedValue(undefined);
		const saveData = vi.fn().mockResolvedValue(undefined);
		(plugin as any).loadData = loadData;
		(plugin as any).saveData = saveData;

		await plugin.loadSettings();

		expect(plugin.settings.actions.length).toBeGreaterThan(0);
		expect(
			plugin.settings.actions.every((action) => Boolean(action.id)),
		).toBe(true);
		expect(plugin.settings.actionPalette?.systemPromptActionId).toBeNull();
		expect(saveData).toHaveBeenCalled();
	});
});
