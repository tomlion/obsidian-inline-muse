import type {
	ModelReference,
	ProviderReference,
	SystemPromptReference,
	TextToken,
} from "../interfaces";
import type { DropdownItem, DropdownKind } from "./actionPaletteTypes";
import { getPromptHistoryLength } from "./actionPaletteHistory";
import type { ProviderLabelParts } from "./actionPaletteOptions";
import { getProviderLabelParts } from "./actionPaletteOptions";

export interface ActionPaletteState {
	activeDropdown: DropdownKind;
	filteredItems: DropdownItem[];
	allProviders: ProviderReference[];
	allModels: ModelReference[];
	allSystemPrompts: SystemPromptReference[];
	selectedIndex: number;
	badgeHighlight: boolean;
	selectedSystemPromptValue?: string;
	historyIndex: number;
	draftBeforeHistory: string;
	initializedContent: boolean;
	selectedFiles: string[];
	textContent: string;
	cursorPosition: number;
	mentionStartIndex: number;
	commandStartIndex: number;
	textTokens: TextToken[];
	providerName: string;
	modelName: string;
	selectedSystemPromptName: string;
	/** True when the palette was opened over a non-empty editor selection. */
	replaceAvailable: boolean;
	/** Replace the selection with the answer instead of inserting below it. */
	replaceSelection: boolean;
}

export function createActionPaletteState(
	value: string,
	providerLabel: string,
	providerDetails?: ProviderLabelParts,
): ActionPaletteState {
	const { providerName, modelName } =
		providerDetails ?? getProviderLabelParts(providerLabel);

	return {
		activeDropdown: "none",
		filteredItems: [],
		allProviders: [],
		allModels: [],
		allSystemPrompts: [],
		selectedIndex: -1,
		badgeHighlight: false,
		selectedSystemPromptValue: undefined,
		historyIndex: getPromptHistoryLength(),
		draftBeforeHistory: value,
		initializedContent: false,
		selectedFiles: [],
		textContent: "",
		cursorPosition: 0,
		mentionStartIndex: -1,
		commandStartIndex: -1,
		textTokens: [],
		providerName,
		modelName,
		selectedSystemPromptName: "",
		replaceAvailable: false,
		replaceSelection: false,
	};
}
