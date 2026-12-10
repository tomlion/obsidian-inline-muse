import type { Editor } from "obsidian";
import { waitForAI } from "./aiClient";
import type {
	IAIProvider,
	IAIProvidersService,
	IVaultToolActivity,
	VaultAccessMode,
} from "./aiClient";
import type LocalGPT from "./main";
import { I18n } from "./i18n";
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
	buildVaultMapSummary,
	executeDiscussionTurn,
	extractSurroundingNoteContext,
	getDiscussionSettings,
	loadDirectContextFiles,
	type DiscussionMessage,
} from "./discussionChat";
import {
	hideDiscussionPalette,
	showDiscussionPalette,
} from "./ui/discussionPalettePlugin";
import { isRemoteVaultAccessEnabled } from "./remoteBridge";

interface CliSessionTracker {
	id: string | null;
	providerKey: string;
	systemKey: string;
	workspaceGroup: "off" | "vault";
	sentContextFiles: Set<string>;
}

function createCliSessionTracker(): CliSessionTracker {
	return {
		id: null,
		providerKey: "",
		systemKey: "",
		workspaceGroup: "off",
		sentContextFiles: new Set(),
	};
}

function resolveVaultBasePath(plugin: LocalGPT): string | undefined {
	const adapter = plugin.app?.vault?.adapter as
		| { getBasePath?: () => string }
		| undefined;
	const basePath = adapter?.getBasePath?.();
	return typeof basePath === "string" && basePath.trim()
		? basePath.trim()
		: undefined;
}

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

function canResumeCliSession(
	tracker: CliSessionTracker,
	provider: IAIProvider,
	systemKey: string,
	workspaceGroup: "off" | "vault",
): boolean {
	const isCli =
		provider.type === "antigravity-cli" || provider.type === "claude-cli";
	const providerKey = `${provider.id}:${provider.model ?? ""}`;
	return (
		isCli &&
		workspaceGroup === "vault" &&
		Boolean(tracker.id) &&
		tracker.providerKey === providerKey &&
		tracker.systemKey === systemKey &&
		tracker.workspaceGroup === workspaceGroup
	);
}

function appendDeltaContextToLatestUser(
	history: Pick<DiscussionMessage, "role" | "content">[],
	deltaContext: string,
): Pick<DiscussionMessage, "role" | "content">[] {
	if (!deltaContext.trim() || history.length === 0) return history;
	const copy = history.map((m) => ({ ...m }));
	const last = copy[copy.length - 1];
	last.content = `<newly_attached_context>\n${deltaContext.trim()}\n</newly_attached_context>\n\n${last.content}`;
	return copy;
}

async function prepareTurnSessionState(params: {
	plugin: LocalGPT;
	provider: IAIProvider;
	tracker: CliSessionTracker;
	history: Pick<DiscussionMessage, "role" | "content">[];
	contextFiles: string[];
	systemPrompt?: string;
	workspaceGroup: "off" | "vault";
}): Promise<{
	resuming: boolean;
	effectiveHistory: Pick<DiscussionMessage, "role" | "content">[];
	customContext: string;
	vaultMap: string;
}> {
	const systemKey = (params.systemPrompt || "").trim();
	const { tracker, provider, workspaceGroup } = params;
	const resuming = canResumeCliSession(
		tracker,
		provider,
		systemKey,
		workspaceGroup,
	);

	if (resuming) {
		const newFiles = params.contextFiles.filter(
			(f) => !tracker.sentContextFiles.has(f),
		);
		let effectiveHistory = params.history;
		if (newFiles.length > 0) {
			const delta = await loadDirectContextFiles(
				params.plugin.app,
				newFiles,
			);
			effectiveHistory = appendDeltaContextToLatestUser(
				params.history,
				delta,
			);
			newFiles.forEach((f) => tracker.sentContextFiles.add(f));
		}
		return {
			resuming: true,
			effectiveHistory,
			customContext: "",
			vaultMap: "",
		};
	}

	tracker.id = null;
	tracker.providerKey = `${provider.id}:${provider.model ?? ""}`;
	tracker.systemKey = systemKey;
	tracker.workspaceGroup = workspaceGroup;
	tracker.sentContextFiles = new Set(params.contextFiles);
	const customContext = await loadDirectContextFiles(
		params.plugin.app,
		params.contextFiles,
	);
	const mdFiles = params.plugin.app.vault?.getMarkdownFiles?.() ?? [];
	const vaultMap =
		workspaceGroup === "vault"
			? buildVaultMapSummary(mdFiles.map((f) => f.path))
			: "";
	return {
		resuming: false,
		effectiveHistory: params.history,
		customContext,
		vaultMap,
	};
}

async function runDiscussionTurn(params: {
	plugin: LocalGPT;
	rawSelectedText: string;
	surroundingBefore: string;
	surroundingAfter: string;
	vaultRootPath?: string;
	canUseVaultAccess: boolean;
	cliSessionTracker: CliSessionTracker;
	sessionProviderId: () => string | undefined;
	sessionModel: () => string | null;
	history: Pick<DiscussionMessage, "role" | "content">[];
	contextFiles: string[];
	systemPrompt?: string;
	vaultAccessMode: VaultAccessMode;
	abortController: AbortController;
	onStreamUpdate: (rawText: string) => void;
	onToolActivity?: (activity: IVaultToolActivity) => void;
}): Promise<string> {
	const { cleanedText, imagesInBase64 } = await extractImagesFromSelection(
		params.plugin.app,
		params.rawSelectedText,
	);
	const service = await (await waitForAI()).promise;
	const chosenProviderId =
		params.sessionProviderId() || params.plugin.settings.aiProviders.main;
	const provider = resolveExecutionProvider(
		service,
		params.plugin.settings,
		imagesInBase64.length > 0,
		undefined,
		chosenProviderId,
		params.sessionModel(),
		chosenProviderId,
	);

	const vaultAccess =
		params.canUseVaultAccess && params.vaultAccessMode !== "off"
			? {
					rootPath: params.vaultRootPath,
					vaultName: params.plugin.app?.vault?.getName?.(),
					mode: params.vaultAccessMode,
				}
			: undefined;
	const workspaceGroup: "off" | "vault" = vaultAccess ? "vault" : "off";
	const state = await prepareTurnSessionState({
		plugin: params.plugin,
		provider,
		tracker: params.cliSessionTracker,
		history: params.history,
		contextFiles: params.contextFiles,
		systemPrompt: params.systemPrompt,
		workspaceGroup,
	});

	const messages = buildDiscussionMessages({
		systemPrompt: params.systemPrompt,
		selectedText: cleanedText,
		customContext: state.customContext,
		activeFilePath: params.plugin.app.workspace.getActiveFile()?.path,
		surroundingBefore: params.surroundingBefore,
		surroundingAfter: params.surroundingAfter,
		vaultMap: state.vaultMap,
		messages: state.effectiveHistory,
		imagesInBase64,
	});

	return executeDiscussionTurn({
		aiProviders: service,
		provider,
		messages,
		vaultAccess,
		cliSession: vaultAccess
			? {
					resumeId: state.resuming
						? (params.cliSessionTracker.id ?? undefined)
						: undefined,
					onSessionId: (sid) => {
						params.cliSessionTracker.id = sid;
					},
				}
			: undefined,
		abortController: params.abortController,
		onUpdate: params.onStreamUpdate,
		onToolActivity: params.onToolActivity,
	});
}

function resolveOpeningVaultMode(
	canUseVaultAccess: boolean,
	settingsDefault: VaultAccessMode,
	modeOverride?: VaultAccessMode,
): VaultAccessMode {
	if (!canUseVaultAccess) return "off";
	if (modeOverride) return modeOverride;
	return settingsDefault;
}

export async function openDiscussionForEditor(
	plugin: LocalGPT,
	editor: Editor,
	modeOverride?: VaultAccessMode,
) {
	// @ts-expect-error Obsidian Editor exposes underlying CM6 EditorView at editor.cm
	const editorView = editor.cm;
	const rawSelectedText = editor.getSelection();
	const cursorFrom = editor.getCursor("from");
	const cursorTo = editor.getCursor("to");
	const offsetFrom = editor.posToOffset(cursorFrom);
	const offsetTo = editor.posToOffset(cursorTo);
	const widgetPos = editor.posToOffset({ line: cursorFrom.line, ch: 0 });
	const surrounding = extractSurroundingNoteContext(
		editor.getValue?.() ?? "",
		offsetFrom,
		offsetTo,
	);
	const vaultRootPath = resolveVaultBasePath(plugin);
	const canUseVaultAccess =
		Boolean(vaultRootPath) ||
		isRemoteVaultAccessEnabled(plugin.settings.remoteBridge);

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
	const initialVaultAccessMode = resolveOpeningVaultMode(
		canUseVaultAccess,
		discussionSettings.vaultAccessMode ?? "read",
		modeOverride,
	);
	const badge = await resolveInitialProviderBadge(plugin);
	let sessionProviderId = badge.providerId;
	let sessionModel: string | null = badge.modelName || null;
	const cliSessionTracker = createCliSessionTracker();

	showDiscussionPalette(editorView, widgetPos, {
		selectedText: rawSelectedText,
		canReplaceSelection: Boolean(rawSelectedText),
		initialContextFiles: [...discussionSettings.defaultContextFiles],
		pinnedContextFiles: [...discussionSettings.defaultContextFiles],
		initialVaultAccessMode,
		canUseVaultAccess,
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
				surroundingBefore: surrounding.before,
				surroundingAfter: surrounding.after,
				vaultRootPath,
				canUseVaultAccess,
				cliSessionTracker,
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
