import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import { DEFAULT_SETTINGS } from "defaultSettings";
import LocalGPT from "./main";
import type { ActionModelChoice, LocalGPTAction } from "./interfaces";
import { collectActionModelChoices } from "./actionModels";
import { waitForAI } from "./aiClient";
import { I18n } from "./i18n";
import { ensureActionId, ensureActionIds } from "./actionUtils";
import { renderActionEditor as renderActionEditorForm } from "./settingsActionEditor";
import {
	captureScrollPosition as captureScrollSnapshot,
	restoreScrollPosition as restoreScrollSnapshot,
	type PendingScrollRestore,
	type ScrollAlign,
} from "./settingsScroll";
import { renderActionsList } from "./settingsActionsList";
import { renderDiscussionSettingsSection } from "./settingsDiscussionSection";
import { renderBuiltinProvidersSection } from "./settingsBuiltinProviders";

export class LocalGPTSettingTab extends PluginSettingTab {
	plugin: LocalGPT;
	editEnabled = false;
	editExistingAction?: LocalGPTAction;
	private actionModelChoices: ActionModelChoice[] = [];
	private pendingScroll?: {
		action: LocalGPTAction;
		align: ScrollAlign;
		target: "form" | "row";
	};
	private pendingScrollRestore?: PendingScrollRestore;
	// Guard to require a second click before destructive reset
	private isConfirmingReset = false;

	constructor(app: App, plugin: LocalGPT) {
		super(app, plugin);
		this.plugin = plugin;
	}

	async display(): Promise<void> {
		const { containerEl } = this;
		containerEl.empty();

		renderBuiltinProvidersSection(containerEl, this.plugin, () =>
			this.display(),
		);

		try {
			const aiProvidersWaiter = await waitForAI();
			const aiProvidersResponse = await aiProvidersWaiter.promise;
			this.actionModelChoices = collectActionModelChoices(
				aiProvidersResponse.providers,
			);
		} catch (error) {
			console.error(error);
		}

		renderDiscussionSettingsSection(containerEl, this.plugin, () =>
			this.display(),
		);

		containerEl.createEl("div", { cls: "local-gpt-settings-separator" });

		this.renderActionsSection(containerEl);
	}

	private renderActionsSection(containerEl: HTMLElement) {
		const editingAction: LocalGPTAction = this.editExistingAction || {
			name: "",
			prompt: "",
			system: "",
			replace: false,
		};
		const isEditingExisting = Boolean(this.editExistingAction);
		const isEditingNew = this.editEnabled && !isEditingExisting;

		const closeActionEditor = (scrollAction?: LocalGPTAction) => {
			this.editEnabled = false;
			this.editExistingAction = undefined;
			this.pendingScroll = scrollAction
				? {
						action: scrollAction,
						align: "center",
						target: "row",
					}
				: undefined;
			this.display();
		};

		const captureScrollPosition = (anchor: HTMLElement) => {
			this.pendingScrollRestore = captureScrollSnapshot(anchor);
		};

		const restoreScrollPosition = (anchor: HTMLElement) => {
			this.pendingScrollRestore = restoreScrollSnapshot(
				anchor,
				this.pendingScrollRestore,
			);
		};

		containerEl.createEl("h3", { text: I18n.t("settings.actions") });

		if (!isEditingNew) {
			const addActionsRow = new Setting(containerEl)
				.setName(I18n.t("settings.addNewManually"))
				.setClass("local-gpt-add-actions");

			addActionsRow
				.addButton((button) =>
					button
						.setCta()
						.setButtonText(I18n.t("settings.addAction"))
						.onClick(async () => {
							this.editEnabled = true;
							this.editExistingAction = undefined;
							this.display();
						}),
				)
				.addButton((button) =>
					button
						.setButtonText(I18n.t("settings.addSeparator"))
						.onClick(async () => {
							captureScrollPosition(containerEl);
							await this.addSeparator();
							this.display();
						}),
				);
		} else {
			renderActionEditorForm({
				actionModelChoices: this.actionModelChoices,
				container: containerEl,
				plugin: this.plugin,
				actionToEdit: editingAction,
				isExistingAction: false,
				closeActionEditor,
				addNewAction: (action) => this.addNewAction(action),
			});
		}

		renderActionsList({
			actionModelChoices: this.actionModelChoices,
			containerEl,
			plugin: this.plugin,
			editExistingAction: this.editExistingAction,
			getPendingScroll: () => this.pendingScroll,
			setPendingScroll: (pendingScroll) => {
				this.pendingScroll = pendingScroll;
			},
			restoreScrollPosition,
			closeActionEditor,
			addNewAction: (action) => this.addNewAction(action),
			startEditingAction: (action) => {
				this.editEnabled = false;
				this.pendingScroll = {
					action,
					align: "start",
					target: "form",
				};
				this.editExistingAction = action;
				this.display();
			},
			display: () => this.display(),
		});

		this.renderResetActionsRow(containerEl);
	}

	private renderResetActionsRow(containerEl: HTMLElement) {
		new Setting(containerEl)
			.setName(I18n.t("settings.resetActions"))
			.setDesc(I18n.t("settings.resetActionsDesc"))
			.addButton((button) =>
				button
					.setClass("mod-warning")
					.setButtonText(I18n.t("settings.reset"))
					.onClick(async () => {
						if (!this.isConfirmingReset) {
							this.isConfirmingReset = true;
							button.setButtonText(
								I18n.t("settings.confirmReset"),
							);
							return;
						}

						button.setDisabled(true);
						button.buttonEl.setAttribute("disabled", "true");
						button.buttonEl.classList.remove("mod-warning");
						this.plugin.settings.actions = ensureActionIds(
							DEFAULT_SETTINGS.actions.map((action) => ({
								...action,
							})),
						).actions;
						await this.plugin.saveSettings();
						this.isConfirmingReset = false;
						this.display();
					}),
			);
	}

	async addNewAction(editingAction: LocalGPTAction) {
		const alreadyExistingActionIndex =
			this.plugin.settings.actions.findIndex(
				(action) => action.name === editingAction.name,
			);
		const existing =
			alreadyExistingActionIndex >= 0
				? this.plugin.settings.actions[alreadyExistingActionIndex]
				: undefined;
		const actionWithId = ensureActionId({
			...editingAction,
			...(existing?.id && !editingAction.id ? { id: existing.id } : {}),
			...(existing?.modelSelection && !editingAction.modelSelection
				? { modelSelection: existing.modelSelection }
				: {}),
		});

		if (alreadyExistingActionIndex >= 0) {
			this.plugin.settings.actions[alreadyExistingActionIndex] =
				actionWithId;
			new Notice(
				I18n.t("notices.actionRewritten", { name: actionWithId.name }),
			);
		} else {
			this.plugin.settings.actions = [
				actionWithId,
				...this.plugin.settings.actions,
			];
			new Notice(
				I18n.t("notices.actionAdded", { name: actionWithId.name }),
			);
		}
		await this.plugin.saveSettings();
	}

	async addSeparator() {
		const separatorAction: LocalGPTAction = ensureActionId({
			name: "separator",
			prompt: "",
			separator: true,
		});
		this.plugin.settings.actions = [
			separatorAction,
			...this.plugin.settings.actions,
		];
		await this.plugin.saveSettings();
	}
}
