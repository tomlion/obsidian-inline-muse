import { actionModelLabel } from "./actionModels";
import type { ActionModelSelection } from "./interfaces";
import { createPaletteFileSource } from "./ui/actionPaletteFiles";
import type { ProviderLabelParts } from "./ui/actionPaletteOptions";
import { Editor, Menu } from "obsidian";
import { waitForAI } from "./aiClient";
import type { IAIProvider, IAIProvidersService } from "./aiClient";
import type LocalGPT from "./main";
import { I18n } from "./i18n";
import {
	formatActionModelBadge,
	populateActionContextMenu,
} from "./actionMenu";
import { getActionIdentifier, getRunnableActions } from "./actionUtils";
import { hideActionPalette, showActionPalette } from "./ui/actionPalettePlugin";
import { openDiscussionForEditor } from "./discussionCommand";

export function registerLocalGPTCommands(plugin: LocalGPT) {
	registerDiscussSelectionCommand(plugin);
	registerContextMenuCommand(plugin);
	registerQuickAccessCommands(plugin);
	registerActionPaletteCommand(plugin);
}

function registerDiscussSelectionCommand(plugin: LocalGPT) {
	plugin.addCommand({
		id: "discuss-selection",
		name: I18n.t("commands.discussSelection"),
		icon: "sparkles",
		hotkeys: [{ modifiers: ["Mod"], key: "j" }],
		editorCallback: (editor: Editor) => {
			void openDiscussionForEditor(plugin, editor, "read");
		},
	});
	plugin.addCommand({
		id: "discuss-selection-chat",
		name: I18n.t("commands.discussSelectionChat"),
		icon: "message-circle",
		hotkeys: [{ modifiers: ["Mod", "Shift"], key: "j" }],
		editorCallback: (editor: Editor) => {
			void openDiscussionForEditor(plugin, editor, "off");
		},
	});
}

function registerContextMenuCommand(plugin: LocalGPT) {
	plugin.addCommand({
		id: "context-menu",
		name: I18n.t("commands.showContextMenu"),
		icon: "list",
		editorCallback: async (editor: Editor) => {
			// @ts-expect-error, not typed
			const editorView = editor.cm;

			const cursorPositionFrom = editor.getCursor("from");
			const cursorPositionTo = editor.getCursor("to");

			const contextMenu = new Menu();
			let providers: IAIProvider[] | undefined;
			try {
				const waiter = await waitForAI();
				providers = (await waiter?.promise)?.providers;
			} catch {
				providers = undefined;
			}

			populateActionContextMenu(
				contextMenu,
				plugin.settings.actions,
				(action) => plugin.runAction(action, editor),
				providers,
			);

			const fromRect = editorView.coordsAtPos(
				editor.posToOffset(cursorPositionFrom),
			);
			const toRect = editorView.coordsAtPos(
				editor.posToOffset(cursorPositionTo),
			);
			contextMenu.showAtPosition({
				x: fromRect.left,
				y: toRect.top + (editorView.defaultLineHeight || 0),
			});
		},
	});
}

function registerQuickAccessCommands(plugin: LocalGPT) {
	getRunnableActions(plugin.settings.actions).forEach((action, index) => {
		plugin.addCommand({
			id: `quick-access-${index + 1}`,
			name: `${index + 1} | ${action.name}`,
			editorCallback: (editor: Editor) => {
				plugin.runAction(action, editor);
			},
		});
	});
}

function registerActionPaletteCommand(plugin: LocalGPT) {
	plugin.addCommand({
		id: "local-gpt-action-palette",
		name: I18n.t("commands.actionPalette.name"),
		icon: "wand-2",
		editorCallback: async (editor: Editor) => {
			// @ts-expect-error, not typed
			const editorView = editor.cm;
			const cursorPositionFrom = editor.getCursor("from");
			const insertPos = editor.posToOffset({
				line: cursorPositionFrom.line,
				ch: 0,
			});
			const initialSelectedFiles = getActionPaletteInitialSelectedFiles(
				plugin,
				editor,
			);
			const paletteLabel = await getActionPaletteLabel(plugin);
			const service = await (await waitForAI()).promise;
			const initialFreeformProviderId = plugin.actionPaletteProviderId;
			const initialFreeformModel = plugin.actionPaletteModel;
			const initialFreeformModelProviderId =
				plugin.actionPaletteModelProviderId;
			const savedActions = () =>
				getRunnableActions(plugin.settings.actions).map((action) => {
					const effectiveProviderId =
						action.modelSelection?.providerId ??
						plugin.settings.aiProviders.main ??
						undefined;
					const effectiveProvider = service.providers.find(
						(item) => item.id === effectiveProviderId,
					);
					return {
						id: getActionIdentifier(action),
						name: action.name,
						selection: action.modelSelection,
						effectiveProviderId,
						effectiveProviderName: effectiveProvider?.name,
						effectiveModel:
							action.modelSelection?.model ??
							effectiveProvider?.model,
						shortModelLabel: formatActionModelBadge(
							action,
							plugin.settings.actions,
							service.providers,
						),
						modelLabel: actionModelLabel(
							action,
							service.providers,
							plugin.settings,
						),
					};
				});
			// Replace mode only makes sense over a selection; hide it otherwise.
			const canReplaceSelection = Boolean(editor.getSelection());

			showActionPalette(editorView, insertPos, {
				savedActions: savedActions(),
				onRunSavedAction: (id, selectedFiles, selectionOverride) => {
					const action = plugin.settings.actions.find(
						(item) => getActionIdentifier(item) === id,
					);
					if (!action) return;
					if (selectionOverride) {
						plugin.actionPaletteProviderId =
							initialFreeformProviderId;
						plugin.actionPaletteModel = initialFreeformModel;
						plugin.actionPaletteModelProviderId =
							initialFreeformModelProviderId;
					}
					hideActionPalette(editorView);
					void plugin.runAction(
						action,
						editor,
						selectedFiles,
						selectionOverride,
					);
				},
				canReplaceSelection,
				replaceSelection: plugin.actionPaletteReplaceSelection,
				onReplaceSelectionChange: (replaceSelection: boolean) => {
					plugin.actionPaletteReplaceSelection = replaceSelection;
				},
				onSubmit: (
					text: string,
					selectedFiles: string[] = [],
					systemPrompt?: string,
					replaceSelection?: boolean,
				) => {
					const overrideProviderId =
						plugin.actionPaletteProviderId ||
						plugin.settings.aiProviders.main;

					plugin
						.runFreeform(
							editor,
							text,
							selectedFiles,
							overrideProviderId,
							systemPrompt,
							canReplaceSelection && replaceSelection === true,
						)
						.finally(() => {});

					hideActionPalette(editorView);
					plugin.app.workspace.updateOptions();
				},
				onCancel: () => {
					hideActionPalette(editorView);
					plugin.app.workspace.updateOptions();
				},
				placeholder: I18n.t("commands.actionPalette.placeholder"),
				modelLabel: paletteLabel.modelLabel,
				providerDetails: paletteLabel.providerDetails,
				providerId: paletteLabel.currentProviderId,
				createFileSource: () =>
					createPaletteFileSource(plugin.app.vault),
				getProviders: () => getActionPaletteProviders(),
				getModels: (providerId) => getActionPaletteModels(providerId),
				onProviderChange: async (providerId: string) => {
					plugin.actionPaletteProviderId = providerId;
					plugin.actionPaletteModel = null;
					plugin.actionPaletteModelProviderId = null;
				},
				onModelChange: async (
					model: string,
					nextProviderId?: string,
				) => {
					const providerId =
						nextProviderId ||
						plugin.actionPaletteProviderId ||
						plugin.settings.aiProviders.main;
					if (nextProviderId) {
						plugin.actionPaletteProviderId = nextProviderId;
					}
					plugin.actionPaletteModel = model;
					plugin.actionPaletteModelProviderId = providerId;
				},
				getSystemPrompts: () => getSystemPrompts(plugin),
				selectedSystemPromptId:
					plugin.settings.actionPalette?.systemPromptActionId ?? null,
				onSystemPromptChange: async (systemPromptId) => {
					plugin.settings.actionPalette = {
						...(plugin.settings.actionPalette || {}),
						systemPromptActionId: systemPromptId,
					};
					await plugin.saveData(plugin.settings);
				},
				initialSelectedFiles,
			});
			plugin.app.workspace.updateOptions();
		},
	});
}

export function getActionPaletteInitialSelectedFiles(
	plugin: LocalGPT,
	editor: Editor,
): string[] {
	if (editor.getSelection()) {
		return [];
	}

	const activeFile = plugin.app.workspace.getActiveFile();
	return activeFile ? [activeFile.path] : [];
}

async function getActionPaletteLabel(plugin: LocalGPT) {
	let modelLabel = "";
	let providerDetails: ProviderLabelParts | undefined;
	let currentProviderId: string | undefined;
	try {
		const aiRequestWaiter = await waitForAI();
		const aiProviders: IAIProvidersService = await aiRequestWaiter.promise;
		const selectedProviderId =
			plugin.actionPaletteProviderId || plugin.settings.aiProviders.main;
		const provider =
			aiProviders.providers.find(
				(p: IAIProvider) => p.id === selectedProviderId,
			) || aiProviders.providers[0];
		if (provider) {
			currentProviderId = provider.id;
			const modelToShow =
				plugin.actionPaletteModelProviderId === provider.id
					? plugin.actionPaletteModel || provider.model
					: provider.model;

			providerDetails = {
				providerName: provider.name,
				modelName: modelToShow || "",
			};
			modelLabel = [provider.name, modelToShow]
				.filter(Boolean)
				.join(" · ");
		}
	} catch (error) {
		void error;
	}

	return { modelLabel, currentProviderId, providerDetails };
}

async function getActionPaletteProviders() {
	try {
		const aiRequestWaiter = await waitForAI();
		const aiProviders: IAIProvidersService = await aiRequestWaiter.promise;

		return aiProviders.providers
			.filter((p) => Boolean(p.model))
			.map((p) => ({
				id: p.id,
				name: p.model || I18n.t("commands.actionPalette.unknownModel"),
				providerName: p.name,
				providerUrl: (p as unknown as { url?: string }).url || "",
			}));
	} catch (error) {
		console.error("Error fetching models:", error);
		return [];
	}
}

async function getActionPaletteModels(providerId: string) {
	try {
		const aiRequestWaiter = await waitForAI();
		const aiProviders: IAIProvidersService = await aiRequestWaiter.promise;
		const provider = aiProviders.providers.find(
			(p: IAIProvider) => p.id === providerId,
		);
		if (!provider) return [];
		const fetched =
			provider.availableModels ||
			(await aiProviders.fetchModels(provider));
		const models = Array.isArray(fetched)
			? [
					...new Set(
						[provider.model, ...fetched].filter(
							(model): model is string => Boolean(model),
						),
					),
				]
			: provider.model
				? [provider.model]
				: [];
		return models.map((m) => ({ id: m, name: m }));
	} catch (error) {
		console.error("Error fetching models:", error);
		return [];
	}
}

function getSystemPrompts(plugin: LocalGPT) {
	return getRunnableActions(plugin.settings.actions)
		.filter((action) => action.system)
		.map((action) => ({
			id: getActionIdentifier(action),
			name: action.name,
			system: action.system!,
		}));
}

/** Persist without reloading the plugin or disturbing the open editor. */
export async function rememberActionModel(
	plugin: LocalGPT,
	id: string,
	selection?: ActionModelSelection,
) {
	const action = plugin.settings.actions.find(
		(item) => getActionIdentifier(item) === id,
	);
	if (!action)
		throw new Error(
			I18n.t("commands.actionPalette.actionModelUnavailable"),
		);
	const previous = action.modelSelection;
	if (selection) action.modelSelection = { ...selection };
	else delete action.modelSelection;
	try {
		await plugin.saveData(plugin.settings);
	} catch (error) {
		if (previous) action.modelSelection = previous;
		else delete action.modelSelection;
		throw error;
	}
}
