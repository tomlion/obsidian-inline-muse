import { TFile, type App } from "obsidian";
import type {
	IAIProvider,
	IAIProvidersService,
	IChatMessage,
} from "@obsidian-ai-providers/sdk";
import type {
	DiscussionSettings,
	LocalGPTAction,
	LocalGPTSettings,
	ReasoningSelection,
} from "./interfaces";
import { resolveTemperature } from "./temperature";
import { resolveReasoningEffort } from "./reasoningEffort";
import { supportsReasoningApi } from "./aiProvidersCompat";
import { notifyProviderError } from "./providerRequest";
import { removeThinkingTags } from "./textProcessing";

export interface DiscussionMessage {
	id: string;
	role: "user" | "assistant";
	content: string;
	thinking?: string;
	isThinkingOpen?: boolean;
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
	settings: LocalGPTSettings;
	messages: IChatMessage[];
	temperature?: number | null;
	reasoningEffort?: LocalGPTAction["reasoningEffort"];
	reasoningSelection?: ReasoningSelection;
	abortController: AbortController;
	onUpdate: (accumulatedText: string) => void;
}

export const DEFAULT_DISCUSSION_SYSTEM_PROMPT =
	"You are a sharp, concise writing collaborator inside Obsidian. Discuss the user's selected passage across multiple turns. Keep analysis and feedback direct and compact. When asked to expand, rewrite, or draft text for insertion into the note, output clean prose matching the document's voice and rules without unnecessary filler.";

const CONTEXT_BUDGET_MAP: Record<string, number> = {
	local: 24_000,
	cloud: 64_000,
	advanced: 150_000,
	max: 500_000,
};

const DEFAULT_CONTEXT_BUDGET = 48_000;
const THINK_OPEN_TAG = "<think>";
const THINK_CLOSE_TAG = "</think>";

export function getDiscussionSettings(
	settings?: LocalGPTSettings,
): DiscussionSettings {
	return {
		defaultContextFiles: [
			...(settings?.discussion?.defaultContextFiles ?? []),
		],
		systemPrompt: settings?.discussion?.systemPrompt ?? "",
	};
}

export function resolveDiscussionContextBudget(
	settings?: LocalGPTSettings,
): number {
	const preset = settings?.defaults?.contextLimit || "";
	return CONTEXT_BUDGET_MAP[preset] ?? DEFAULT_CONTEXT_BUDGET;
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

export function buildDiscussionSystemContent(params: {
	systemPrompt?: string;
	selectedText: string;
	customContext: string;
	activeFilePath?: string;
}): string {
	const baseInstruction =
		params.systemPrompt?.trim() || DEFAULT_DISCUSSION_SYSTEM_PROMPT;
	const sections: string[] = [baseInstruction];

	if (params.activeFilePath) {
		sections.push(`Active note: ${params.activeFilePath}`);
	}
	if (params.customContext.trim()) {
		sections.push(
			`<custom_context>\n${params.customContext.trim()}\n</custom_context>`,
		);
	}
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

function resolveDiscussionReasoning(
	aiProviders: IAIProvidersService,
	provider: IAIProvider,
	settings: LocalGPTSettings,
	reasoningEffort?: LocalGPTAction["reasoningEffort"],
	reasoningSelection?: ReasoningSelection,
): string | undefined {
	const selectedMode =
		reasoningSelection?.providerId === provider.id &&
		reasoningSelection.model === provider.model
			? reasoningSelection.mode
			: reasoningEffort;
	const effort = resolveReasoningEffort(provider, settings, selectedMode);
	if (effort && !supportsReasoningApi(aiProviders)) {
		return undefined;
	}
	return effort;
}

export async function executeDiscussionTurn({
	aiProviders,
	provider,
	settings,
	messages,
	temperature,
	reasoningEffort,
	reasoningSelection,
	abortController,
	onUpdate,
}: DiscussionTurnRequestOptions): Promise<string> {
	if (abortController.signal.aborted) {
		return "";
	}
	const resolvedTemperature = resolveTemperature(settings, temperature);
	const effort = resolveDiscussionReasoning(
		aiProviders,
		provider,
		settings,
		reasoningEffort,
		reasoningSelection,
	);

	try {
		if (effort && supportsReasoningApi(aiProviders)) {
			aiProviders.checkCompatibility(5);
		}
		return await aiProviders.execute({
			...(effort ? { reasoningMode: effort } : {}),
			provider,
			messages,
			options: {
				...(resolvedTemperature === undefined
					? {}
					: { temperature: resolvedTemperature }),
			},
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
