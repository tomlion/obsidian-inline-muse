import type { Editor } from "obsidian";
import { waitForAI } from "@obsidian-ai-providers/sdk";
import type {
	IAIProvider,
	IAIProvidersService,
} from "@obsidian-ai-providers/sdk";
import type LocalGPT from "./main";
import { I18n } from "./i18n";
import { CREATIVITY } from "./defaultSettings";
import { getEffectiveCreativityKey } from "./temperature";
import { extractImagesFromSelection } from "./selectionImages";
import { resolveExecutionProvider } from "./providerRequest";
import {
	getTrackedRange,
	releaseTrackedRange,
	trackSelectionRange,
} from "./requestPositionTracker";
import { createPaletteFileSource } from "./ui/actionPaletteFiles";
import { getActionIdentifier, getRunnableActions } from "./actionUtils";
import {
	buildDiscussionMessages,
	executeDiscussionTurn,
	getDiscussionSettings,
	loadDirectContextFiles,
	resolveDiscussionContextBudget,
	type DiscussionMessage,
} from "./discussionChat";
import {
	hideDiscussionPalette,
	showDiscussionPalette,
} from "./ui/discussionPalettePlugin";

async function fetchProviderList() {
	try {
		const service = await (await waitForAI()).promise;
		return service.providers
			.filter((p) => Boolean(p.model))
			.map((p) => ({
				id: p.id,
				name: p.model || I18n.t("commands.actionPalette.unknownModel"),
				providerName: p.name,
			}));
	} catch {
		return [];
	}
}

async function fetchModelsForProvider(providerId: string) {
	try {
		const service = await (await waitForAI()).promise;
		const provider = service.providers.find(
			(p: IAIProvider) => p.id === providerId,
		);
		if (!provider) return [];
		const fetched =
			provider.availableModels || (await service.fetchModels(provider));
		const models = Array.isArray(fetched)
			? [
					...new Set(
						[provider.model, ...fetched].filter((m): m is string =>
							Boolean(m),
						),
					),
				]
			: provider.model
				? [provider.model]
				: [];
		return models.map((m) => ({ id: m, name: m }));
	} catch {
		return [];
	}
}

async function resolveInitialProviderBadge(plugin: LocalGPT) {
	try {
		const service: IAIProvidersService = await (await waitForAI()).promise;
		const selectedId =
			plugin.actionPaletteProviderId || plugin.settings.aiProviders.main;
		const provider =
			service.providers.find((p) => p.id === selectedId) ||
			service.providers[0];
		if (!provider) {
			return { providerId: undefined, providerName: "", modelName: "" };
		}
		const modelName =
			plugin.actionPaletteModelProviderId === provider.id
				? plugin.actionPaletteModel || provider.model || ""
				: provider.model || "";
		return {
			providerId: provider.id,
			providerName: provider.name,
			modelName,
		};
	} catch {
		return { providerId: undefined, providerName: "", modelName: "" };
	}
}

function collectSavedSystemPrompts(plugin: LocalGPT) {
	return getRunnableActions(plugin.settings.actions)
		.filter((action) => Boolean(action.system))
		.map((action) => ({
			id: getActionIdentifier(action),
			name: action.name,
			system: action.system!,
		}));
}

async function togglePinnedFile(
	plugin: LocalGPT,
	filePath: string,
): Promise<string[]> {
	const current = getDiscussionSettings(plugin.settings);
	const nextFiles = current.defaultContextFiles.includes(filePath)
		? current.defaultContextFiles.filter((p) => p !== filePath)
		: [...current.defaultContextFiles, filePath];
	plugin.settings.discussion = {
		...current,
		defaultContextFiles: nextFiles,
	};
	await plugin.saveData(plugin.settings);
	return nextFiles;
}

function applyDiscussionResultToEditor(
	editor: Editor,
	mode: "insert" | "replace" | "annotation",
	text: string,
	fromOffset: number,
	toOffset: number,
	insertAfterOffset: number,
) {
	const clean = text.trim();
	if (!clean) return;

	if (mode === "replace") {
		const fromPos = editor.offsetToPos(fromOffset);
		const toPos = editor.offsetToPos(toOffset);
		editor.replaceRange(clean, fromPos, toPos);
		editor.setCursor(editor.offsetToPos(fromOffset + clean.length));
		return;
	}

	if (mode === "annotation") {
		const targetPos = editor.offsetToPos(toOffset);
		const compact = `〔✍︎ ${clean.replace(/\s+/g, " ")}〕`;
		editor.replaceRange(compact, targetPos);
		editor.setCursor(editor.offsetToPos(toOffset + compact.length));
		return;
	}

	const anchorPos = editor.offsetToPos(insertAfterOffset);
	const isLastLine = editor.lastLine() === anchorPos.line;
	if (isLastLine) {
		const lineEnd = {
			line: anchorPos.line,
			ch: editor.getLine(anchorPos.line).length,
		};
		const block = `\n\n${clean}`;
		editor.replaceRange(block, lineEnd);
		editor.setCursor(
			editor.offsetToPos(editor.posToOffset(lineEnd) + block.length),
		);
		return;
	}

	const nextLineStart = { line: anchorPos.line + 1, ch: 0 };
	const block = `\n${clean}\n`;
	editor.replaceRange(block, nextLineStart);
	editor.setCursor(
		editor.offsetToPos(editor.posToOffset(nextLineStart) + block.length),
	);
}

async function runDiscussionTurn(params: {
	plugin: LocalGPT;
	rawSelectedText: string;
	sessionProviderId: () => string | undefined;
	sessionModel: () => string | null;
	history: Pick<DiscussionMessage, "role" | "content">[];
	contextFiles: string[];
	systemPrompt?: string;
	abortController: AbortController;
	onStreamUpdate: (rawText: string) => void;
}): Promise<string> {
	const { cleanedText, imagesInBase64 } = await extractImagesFromSelection(
		params.plugin.app,
		params.rawSelectedText,
	);
	const service = await (await waitForAI()).promise;
	const chosenProviderId =
		params.sessionProviderId() || params.plugin.settings.aiProviders.main;
	const chosenModel = params.sessionModel();
	const provider = resolveExecutionProvider(
		service,
		params.plugin.settings,
		imagesInBase64.length > 0,
		undefined,
		chosenProviderId,
		chosenModel,
		chosenProviderId,
	);

	const budget = resolveDiscussionContextBudget(params.plugin.settings);
	const customContext = await loadDirectContextFiles(
		params.plugin.app,
		params.contextFiles,
		budget,
	);

	const activeFilePath = params.plugin.app.workspace.getActiveFile()?.path;
	const messages = buildDiscussionMessages({
		systemPrompt: params.systemPrompt,
		selectedText: cleanedText,
		customContext,
		activeFilePath,
		messages: params.history,
		imagesInBase64,
	});

	const creativityKey =
		params.plugin.actionPaletteCreativityKey ??
		getEffectiveCreativityKey(params.plugin.settings);
	const temperature = CREATIVITY[creativityKey]?.temperature ?? null;

	return executeDiscussionTurn({
		aiProviders: service,
		provider,
		settings: params.plugin.settings,
		messages,
		temperature,
		abortController: params.abortController,
		onUpdate: params.onStreamUpdate,
	});
}

export async function openDiscussionForEditor(
	plugin: LocalGPT,
	editor: Editor,
) {
	// @ts-expect-error Obsidian Editor exposes underlying CM6 EditorView at editor.cm
	const editorView = editor.cm;
	const rawSelectedText = editor.getSelection();
	const cursorFrom = editor.getCursor("from");
	const cursorTo = editor.getCursor("to");
	const offsetFrom = editor.posToOffset(cursorFrom);
	const offsetTo = editor.posToOffset(cursorTo);
	const widgetPos = editor.posToOffset({ line: cursorFrom.line, ch: 0 });

	let trackerId: string | null = trackSelectionRange(
		editorView,
		offsetFrom,
		offsetTo,
	);
	const releaseTracker = () => {
		if (!trackerId) return;
		releaseTrackedRange(editorView, trackerId);
		trackerId = null;
	};

	const discussionSettings = getDiscussionSettings(plugin.settings);
	const badge = await resolveInitialProviderBadge(plugin);
	let sessionProviderId = badge.providerId;
	let sessionModel: string | null = badge.modelName || null;

	showDiscussionPalette(editorView, widgetPos, {
		selectedText: rawSelectedText,
		canReplaceSelection: Boolean(rawSelectedText),
		initialContextFiles: [...discussionSettings.defaultContextFiles],
		pinnedContextFiles: [...discussionSettings.defaultContextFiles],
		onTogglePinFile: (filePath) => togglePinnedFile(plugin, filePath),
		createFileSource: () => createPaletteFileSource(plugin.app.vault),
		getProviders: () => fetchProviderList(),
		getModels: (pid) => fetchModelsForProvider(pid),
		providerId: badge.providerId,
		providerName: badge.providerName,
		modelName: badge.modelName,
		onProviderChange: async (nextId) => {
			sessionProviderId = nextId;
			sessionModel = null;
			plugin.actionPaletteProviderId = nextId;
			plugin.actionPaletteModel = null;
			plugin.actionPaletteModelProviderId = null;
		},
		onModelChange: async (nextModel, nextId) => {
			if (nextId) sessionProviderId = nextId;
			sessionModel = nextModel;
			plugin.actionPaletteModel = nextModel;
			plugin.actionPaletteModelProviderId =
				sessionProviderId ?? plugin.settings.aiProviders.main;
		},
		systemPrompts: collectSavedSystemPrompts(plugin),
		initialSystemPrompt: discussionSettings.systemPrompt,
		onSendTurn: (turnParams) =>
			runDiscussionTurn({
				plugin,
				rawSelectedText,
				sessionProviderId: () => sessionProviderId,
				sessionModel: () => sessionModel,
				...turnParams,
			}),
		onApplyText: ({ text, mode, keepOpen }) => {
			const tracked = trackerId
				? getTrackedRange(editorView, trackerId)
				: null;
			const range = tracked || {
				from: offsetFrom,
				to: offsetTo,
				insertAfter: offsetTo,
			};
			if (!keepOpen) {
				releaseTracker();
				hideDiscussionPalette(editorView, false);
			}
			applyDiscussionResultToEditor(
				editor,
				mode,
				text,
				range.from,
				range.to,
				range.insertAfter,
			);
			plugin.app.workspace.updateOptions();
		},
		onClose: () => {
			releaseTracker();
			hideDiscussionPalette(editorView, true);
			plugin.app.workspace.updateOptions();
		},
	});

	plugin.app.workspace.updateOptions();
}
