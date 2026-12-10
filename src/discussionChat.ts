import { TFile, type App } from "obsidian";
import type {
	IAIProvider,
	IAIProvidersService,
	IChatMessage,
	ICliSessionOptions,
	IVaultToolActivity,
} from "./aiClient";
import type {
	DiscussionSettings,
	LocalGPTSettings,
	VaultAccessMode,
} from "./interfaces";
import { notifyProviderError } from "./providerRequest";
import { removeThinkingTags } from "./textProcessing";

export interface DiscussionMessage {
	id: string;
	role: "user" | "assistant";
	content: string;
	thinking?: string;
	isThinkingOpen?: boolean;
	consultedFiles?: string[];
	modifiedFiles?: string[];
	activeToolStatus?: string;
	activeToolKind?: "read" | "search" | "write";
	status: "streaming" | "done" | "error" | "aborted";
}

export interface ParsedThinkingOutput {
	thinking: string;
	answer: string;
	isThinkingOpen: boolean;
}

export interface DiscussionTurnRequestOptions {
	aiProviders: IAIProvidersService;
	provider: IAIProvider;
	messages: IChatMessage[];
	vaultAccess?: {
		rootPath?: string;
		vaultName?: string;
		mode: "read" | "write";
	};
	cliSession?: ICliSessionOptions;
	abortController: AbortController;
	onUpdate: (accumulatedText: string) => void;
	onToolActivity?: (activity: IVaultToolActivity) => void;
}

export const DEFAULT_DISCUSSION_SYSTEM_PROMPT =
	"You are a sharp, concise writing collaborator inside Obsidian. Discuss the user's selected passage across multiple turns. Keep analysis and feedback direct and compact. When asked to expand, rewrite, or draft text for insertion into the note, output clean prose matching the document's voice and rules without unnecessary filler.";

const DEFAULT_CONTEXT_BUDGET = 120_000;
const DEFAULT_SURROUNDING_RADIUS = 1_500;
const DEFAULT_VAULT_MAP_MAX_ENTRIES = 120;
const THINK_OPEN_TAG = "<think>";
const THINK_CLOSE_TAG = "</think>";

export function resolveDefaultVaultAccessMode(
	settings?: LocalGPTSettings,
): VaultAccessMode {
	const explicit = settings?.discussion?.vaultAccessMode;
	if (explicit === "off" || explicit === "read" || explicit === "write") {
		return explicit;
	}
	return settings?.discussion?.vaultResearchEnabled === false
		? "off"
		: "read";
}

export function getDiscussionSettings(
	settings?: LocalGPTSettings,
): DiscussionSettings {
	const vaultAccessMode = resolveDefaultVaultAccessMode(settings);
	return {
		defaultContextFiles: [
			...(settings?.discussion?.defaultContextFiles ?? []),
		],
		systemPrompt: settings?.discussion?.systemPrompt ?? "",
		vaultAccessMode,
		vaultResearchEnabled: vaultAccessMode !== "off",
	};
}

export function extractSurroundingNoteContext(
	fullText: string,
	fromOffset: number,
	toOffset: number,
	radius = DEFAULT_SURROUNDING_RADIUS,
): { before: string; after: string } {
	if (!fullText || radius <= 0) {
		return { before: "", after: "" };
	}
	const safeFrom = Math.max(0, Math.min(fromOffset, fullText.length));
	const safeTo = Math.max(safeFrom, Math.min(toOffset, fullText.length));
	const beforeStart = Math.max(0, safeFrom - radius);
	const afterEnd = Math.min(fullText.length, safeTo + radius);
	const rawBefore = fullText.slice(beforeStart, safeFrom).trim();
	const rawAfter = fullText.slice(safeTo, afterEnd).trim();
	return {
		before: beforeStart > 0 && rawBefore ? `…${rawBefore}` : rawBefore,
		after:
			afterEnd < fullText.length && rawAfter ? `${rawAfter}…` : rawAfter,
	};
}

export function buildVaultMapSummary(
	filePaths: string[],
	maxEntries = DEFAULT_VAULT_MAP_MAX_ENTRIES,
): string {
	const visible = [...new Set(filePaths)]
		.filter((p) => p && !p.startsWith(".") && !p.includes("/."))
		.sort((a, b) => a.localeCompare(b));
	if (visible.length === 0) {
		return "";
	}
	if (visible.length <= maxEntries) {
		return visible.join("\n");
	}
	const head = visible.slice(0, maxEntries);
	head.push(`… (+${visible.length - maxEntries} more notes)`);
	return head.join("\n");
}

export function extractThinkingAndAnswer(
	rawText: string,
): ParsedThinkingOutput {
	const trimmedStart = rawText.trimStart();
	if (!trimmedStart.startsWith(THINK_OPEN_TAG)) {
		return {
			thinking: "",
			answer: rawText,
			isThinkingOpen: false,
		};
	}

	const afterOpen = trimmedStart.slice(THINK_OPEN_TAG.length);
	const closeIndex = afterOpen.indexOf(THINK_CLOSE_TAG);
	if (closeIndex === -1) {
		return {
			thinking: afterOpen.trim(),
			answer: "",
			isThinkingOpen: true,
		};
	}

	return {
		thinking: afterOpen.slice(0, closeIndex).trim(),
		answer: afterOpen
			.slice(closeIndex + THINK_CLOSE_TAG.length)
			.trimStart(),
		isThinkingOpen: false,
	};
}

function isReadableTextFile(file: unknown): file is TFile {
	return (
		file instanceof TFile &&
		(file.extension === "md" || file.extension === "txt")
	);
}

async function readSingleContextFile(
	app: App,
	filePath: string,
	remainingBudget: number,
): Promise<{ block: string; usedChars: number } | null> {
	const abstractFile = app.vault.getAbstractFileByPath(filePath);
	if (!isReadableTextFile(abstractFile) || remainingBudget <= 0) {
		return null;
	}
	const raw = (await app.vault.cachedRead(abstractFile)).trim();
	if (!raw) {
		return null;
	}
	const clipped =
		raw.length > remainingBudget
			? `${raw.slice(0, remainingBudget)}\n…[truncated]`
			: raw;
	return {
		block: `<context_file path="${filePath}">\n${clipped}\n</context_file>`,
		usedChars: clipped.length,
	};
}

export async function loadDirectContextFiles(
	app: App,
	filePaths: string[],
	charBudget = DEFAULT_CONTEXT_BUDGET,
): Promise<string> {
	const uniquePaths = [...new Set(filePaths.filter(Boolean))];
	if (uniquePaths.length === 0 || charBudget <= 0) {
		return "";
	}

	const blocks: string[] = [];
	let remaining = charBudget;

	for (const filePath of uniquePaths) {
		if (remaining <= 0) break;
		const entry = await readSingleContextFile(app, filePath, remaining);
		if (entry) {
			blocks.push(entry.block);
			remaining -= entry.usedChars;
		}
	}

	return blocks.join("\n\n");
}

function appendSurroundingSections(
	sections: string[],
	surroundingBefore?: string,
	surroundingAfter?: string,
) {
	if (surroundingBefore?.trim()) {
		sections.push(
			`<surrounding_context_before>\n${surroundingBefore.trim()}\n</surrounding_context_before>`,
		);
	}
	if (surroundingAfter?.trim()) {
		sections.push(
			`<surrounding_context_after>\n${surroundingAfter.trim()}\n</surrounding_context_after>`,
		);
	}
}

export function buildDiscussionSystemContent(params: {
	systemPrompt?: string;
	selectedText: string;
	customContext: string;
	activeFilePath?: string;
	surroundingBefore?: string;
	surroundingAfter?: string;
	vaultMap?: string;
}): string {
	const baseInstruction =
		params.systemPrompt?.trim() || DEFAULT_DISCUSSION_SYSTEM_PROMPT;
	const sections: string[] = [baseInstruction];

	if (params.activeFilePath) {
		sections.push(`Active note: ${params.activeFilePath}`);
	}
	if (params.vaultMap?.trim()) {
		sections.push(
			`<vault_files>\n${params.vaultMap.trim()}\n</vault_files>`,
		);
	}
	if (params.customContext.trim()) {
		sections.push(
			`<custom_context>\n${params.customContext.trim()}\n</custom_context>`,
		);
	}
	appendSurroundingSections(
		sections,
		params.surroundingBefore,
		params.surroundingAfter,
	);
	if (params.selectedText.trim()) {
		sections.push(
			`<selected_text>\n${params.selectedText}\n</selected_text>`,
		);
	}

	return sections.join("\n\n");
}

export function buildDiscussionMessages(params: {
	systemPrompt?: string;
	selectedText: string;
	customContext: string;
	activeFilePath?: string;
	surroundingBefore?: string;
	surroundingAfter?: string;
	vaultMap?: string;
	messages: Pick<DiscussionMessage, "role" | "content">[];
	imagesInBase64?: string[];
}): IChatMessage[] {
	const systemContent = buildDiscussionSystemContent(params);
	const result: IChatMessage[] = [
		{
			role: "system",
			content: systemContent,
		},
	];

	let attachedImages = false;
	const hasImages = Boolean(params.imagesInBase64?.length);

	for (const msg of params.messages) {
		const cleaned =
			msg.role === "assistant"
				? removeThinkingTags(msg.content).trim()
				: msg.content.trim();
		if (!cleaned) continue;

		if (msg.role === "user" && hasImages && !attachedImages) {
			attachedImages = true;
			result.push({
				role: "user",
				content: cleaned,
				images: params.imagesInBase64,
			});
		} else {
			result.push({
				role: msg.role,
				content: cleaned,
			});
		}
	}

	return result;
}

export async function executeDiscussionTurn({
	aiProviders,
	provider,
	messages,
	vaultAccess,
	cliSession,
	abortController,
	onUpdate,
	onToolActivity,
}: DiscussionTurnRequestOptions): Promise<string> {
	if (abortController.signal.aborted) {
		return "";
	}

	try {
		return await aiProviders.execute({
			provider,
			messages,
			...(vaultAccess ? { vaultAccess } : {}),
			...(cliSession ? { cliSession } : {}),
			onToolActivity,
			options: {},
			onProgress: (_chunk: string, accumulatedText: string) => {
				if (!abortController.signal.aborted) {
					onUpdate(accumulatedText);
				}
			},
			abortController,
		});
	} catch (error) {
		notifyProviderError(error, abortController);
		return "";
	}
}

export function detectAtMentionQuery(
	text: string,
	cursorPos: number,
): { start: number; query: string } | null {
	const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
	const beforeCursor = text.slice(0, safeCursor);
	const atIndex = beforeCursor.lastIndexOf("@");
	if (atIndex === -1) {
		return null;
	}
	if (
		atIndex > 0 &&
		!/[\s([{'"，。！？、；：]/.test(beforeCursor[atIndex - 1])
	) {
		return null;
	}
	const query = beforeCursor.slice(atIndex + 1);
	if (/[\s@]/.test(query)) {
		return null;
	}
	return { start: atIndex, query };
}
