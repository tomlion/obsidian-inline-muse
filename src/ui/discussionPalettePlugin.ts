import {
	EditorSelection,
	RangeSetBuilder,
	StateEffect,
	StateField,
	type ChangeDesc,
} from "@codemirror/state";
import {
	Decoration,
	EditorView,
	WidgetType,
	type DecorationSet,
} from "@codemirror/view";
import type {
	FileReference,
	ModelReference,
	ProviderReference,
	SystemPromptReference,
} from "../interfaces";
import type { DiscussionMessage } from "../discussionChat";
import type { IVaultToolActivity, VaultAccessMode } from "../aiClient";
import type { PaletteFileSource } from "./actionPaletteFiles";
import DiscussionPalette from "./DiscussionPalette.svelte";

export interface DiscussionPaletteOptions {
	selectedText: string;
	canReplaceSelection: boolean;
	initialContextFiles: string[];
	pinnedContextFiles: string[];
	initialVaultAccessMode?: VaultAccessMode;
	canUseVaultAccess?: boolean;
	onTogglePinFile?: (filePath: string) => Promise<string[]> | string[];
	createFileSource?: () => PaletteFileSource;
	getFiles?: () => FileReference[];
	getProviders?: () => Promise<ProviderReference[]>;
	getModels?: (providerId: string) => Promise<ModelReference[]>;
	providerId?: string;
	providerName?: string;
	modelName?: string;
	onProviderChange?: (providerId: string) => Promise<void>;
	onModelChange?: (model: string, providerId?: string) => Promise<void>;
	systemPrompts?: SystemPromptReference[];
	initialSystemPrompt?: string;
	onSendTurn: (params: {
		history: Pick<DiscussionMessage, "role" | "content">[];
		contextFiles: string[];
		systemPrompt?: string;
		vaultAccessMode: VaultAccessMode;
		abortController: AbortController;
		onStreamUpdate: (rawText: string) => void;
		onToolActivity?: (activity: IVaultToolActivity) => void;
	}) => Promise<string>;
	onApplyText: (params: {
		text: string;
		mode: "insert" | "replace" | "annotation";
		keepOpen: boolean;
	}) => void;
	onClose: () => void;
}

type SelectionRange = { from: number; to: number };

class SvelteDiscussionPaletteWidget extends WidgetType {
	private container: HTMLElement | null = null;
	private app: DiscussionPalette | null = null;
	private fileSource: PaletteFileSource | undefined;

	constructor(private options: DiscussionPaletteOptions) {
		super();
	}

	eq(other: WidgetType): boolean {
		return other === this;
	}

	updateDOM(dom: HTMLElement, _view: EditorView): boolean {
		return this.container === dom && this.app !== null;
	}

	ignoreEvent(): boolean {
		return true;
	}

	toDOM(_view: EditorView): HTMLElement {
		this.container = document.createElement("div");
		this.container.addClass("inline-muse-palette-container");
		const mountTarget = document.createElement("div");
		this.container.appendChild(mountTarget);

		this.fileSource = this.options.createFileSource?.();
		this.app = new DiscussionPalette({
			target: mountTarget,
			props: {
				selectedText: this.options.selectedText,
				canReplaceSelection: this.options.canReplaceSelection,
				initialContextFiles: this.options.initialContextFiles,
				pinnedContextFiles: this.options.pinnedContextFiles,
				initialVaultAccessMode:
					this.options.initialVaultAccessMode ?? "off",
				canUseVaultAccess: this.options.canUseVaultAccess ?? false,
				onTogglePinFile: this.options.onTogglePinFile,
				getFiles: this.fileSource?.getFiles ?? this.options.getFiles,
				getProviders: this.options.getProviders,
				getModels: this.options.getModels,
				providerId: this.options.providerId,
				providerName: this.options.providerName,
				modelName: this.options.modelName,
				onProviderChange: this.options.onProviderChange,
				onModelChange: this.options.onModelChange,
				systemPrompts: this.options.systemPrompts ?? [],
				initialSystemPrompt: this.options.initialSystemPrompt ?? "",
				onSendTurn: this.options.onSendTurn,
				onApplyText: this.options.onApplyText,
				onClose: this.options.onClose,
			},
		});

		return this.container;
	}

	destroy(_dom: HTMLElement): void {
		this.fileSource?.dispose();
		this.fileSource = undefined;
		this.app?.$destroy();
		this.app = null;
		this.container = null;
	}
}

interface SelectionSnapshot {
	fakeSelections: SelectionRange[] | null;
	previousSelectionRanges: SelectionRange[] | null;
	previousCursor: number | null;
}

interface DiscussionPaletteFieldState extends SelectionSnapshot {
	deco: DecorationSet;
	pos: number | null;
	widget: SvelteDiscussionPaletteWidget | null;
}

const ShowDiscussionPaletteEffect = StateEffect.define<
	{
		pos: number;
		options: DiscussionPaletteOptions;
	} & SelectionSnapshot
>();

const HideDiscussionPaletteEffect = StateEffect.define<null>();

function captureSelectionSnapshot(view: EditorView): SelectionSnapshot {
	const rangesAll = view.state.selection.ranges.map((r) => ({
		from: r.from,
		to: r.to,
	}));
	const nonEmpty = rangesAll.filter((r) => r.from !== r.to);
	return {
		fakeSelections: nonEmpty.length ? nonEmpty : null,
		previousSelectionRanges: rangesAll.length ? rangesAll : null,
		previousCursor: view.state.selection.main.head,
	};
}

function mapRanges(
	ranges: SelectionRange[] | null,
	changes: ChangeDesc,
): SelectionRange[] | null {
	return ranges
		? ranges.map((r) => ({
				from: changes.mapPos(r.from),
				to: changes.mapPos(r.to),
			}))
		: null;
}

function buildDiscussionDecorations(
	pos: number,
	fakeSelections: SelectionRange[] | null,
	widget: SvelteDiscussionPaletteWidget,
): DecorationSet {
	const builder = new RangeSetBuilder<Decoration>();
	const sortedMarks = fakeSelections
		? [...fakeSelections]
				.filter((r) => r.from < r.to)
				.sort((a, b) => a.from - b.from)
		: [];

	let widgetPlaced = false;
	for (const r of sortedMarks) {
		if (!widgetPlaced && pos <= r.from) {
			builder.add(
				pos,
				pos,
				Decoration.widget({ widget, side: -1, block: true }),
			);
			widgetPlaced = true;
		}
		builder.add(
			r.from,
			r.to,
			Decoration.mark({ class: "local-gpt-fake-selection" }),
		);
	}
	if (!widgetPlaced) {
		builder.add(
			pos,
			pos,
			Decoration.widget({ widget, side: -1, block: true }),
		);
	}
	return builder.finish();
}

function mapDiscussionStateOnDocChange(
	state: DiscussionPaletteFieldState,
	changes: ChangeDesc,
): DiscussionPaletteFieldState {
	return {
		deco: state.deco.map(changes),
		pos: state.pos !== null ? changes.mapPos(state.pos) : null,
		widget: state.widget,
		fakeSelections: mapRanges(state.fakeSelections, changes),
		previousSelectionRanges: mapRanges(
			state.previousSelectionRanges,
			changes,
		),
		previousCursor:
			state.previousCursor !== null
				? changes.mapPos(state.previousCursor)
				: null,
	};
}

const EMPTY_DISCUSSION_STATE: DiscussionPaletteFieldState = {
	deco: Decoration.none,
	pos: null,
	widget: null,
	fakeSelections: null,
	previousSelectionRanges: null,
	previousCursor: null,
};

const discussionPaletteStateField =
	StateField.define<DiscussionPaletteFieldState>({
		create() {
			return EMPTY_DISCUSSION_STATE;
		},
		update(value, tr) {
			let next = tr.docChanged
				? mapDiscussionStateOnDocChange(value, tr.changes)
				: value;

			for (const effect of tr.effects) {
				if (effect.is(ShowDiscussionPaletteEffect)) {
					const widget = new SvelteDiscussionPaletteWidget(
						effect.value.options,
					);
					next = {
						pos: effect.value.pos,
						widget,
						fakeSelections: effect.value.fakeSelections,
						previousSelectionRanges:
							effect.value.previousSelectionRanges,
						previousCursor: effect.value.previousCursor,
						deco: buildDiscussionDecorations(
							effect.value.pos,
							effect.value.fakeSelections,
							widget,
						),
					};
				} else if (effect.is(HideDiscussionPaletteEffect)) {
					next = EMPTY_DISCUSSION_STATE;
				}
			}

			return next;
		},
		provide: (field) =>
			EditorView.decorations.from(field, (state) => state.deco),
	});

export const discussionPalettePlugin = [discussionPaletteStateField];

export function showDiscussionPalette(
	view: EditorView,
	pos: number,
	options: DiscussionPaletteOptions,
) {
	const snapshot = captureSelectionSnapshot(view);
	view.dispatch({
		effects: ShowDiscussionPaletteEffect.of({
			pos,
			options,
			...snapshot,
		}),
	});
}

export function hideDiscussionPalette(
	view: EditorView,
	restoreSelection = true,
) {
	const state = view.state.field(discussionPaletteStateField, false);
	let selection: EditorSelection | undefined;

	if (restoreSelection) {
		if (state?.previousSelectionRanges?.length) {
			selection = EditorSelection.create(
				state.previousSelectionRanges.map((r) =>
					EditorSelection.range(r.from, r.to),
				),
			);
		} else if (state && state.previousCursor !== null) {
			selection = EditorSelection.single(state.previousCursor);
		}
	}

	view.dispatch({
		...(selection ? { selection } : {}),
		effects: HideDiscussionPaletteEffect.of(null),
	});
	view.focus();
}
