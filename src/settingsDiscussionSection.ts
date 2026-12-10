import { Setting } from "obsidian";
import type LocalGPT from "./main";
import { I18n } from "./i18n";
import { getDiscussionSettings } from "./discussionChat";

export function renderDiscussionSettingsSection(
	containerEl: HTMLElement,
	plugin: LocalGPT,
	rerender: () => Promise<void> | void,
) {
	containerEl.createEl("div", { cls: "local-gpt-settings-separator" });
	containerEl.createEl("h3", { text: I18n.t("settings.discussionHeading") });

	const current = getDiscussionSettings(plugin.settings);

	new Setting(containerEl)
		.setName(I18n.t("settings.discussionVaultMode"))
		.setDesc(I18n.t("settings.discussionVaultModeDesc"))
		.addDropdown((dropdown) => {
			dropdown
				.addOption("off", I18n.t("settings.discussionVaultModeOff"))
				.addOption("read", I18n.t("settings.discussionVaultModeRead"))
				.addOption("write", I18n.t("settings.discussionVaultModeWrite"))
				.setValue(current.vaultAccessMode ?? "read")
				.onChange(async (value) => {
					const mode =
						value === "off" || value === "write" ? value : "read";
					const latest = getDiscussionSettings(plugin.settings);
					plugin.settings.discussion = {
						...latest,
						vaultAccessMode: mode,
						vaultResearchEnabled: mode !== "off",
					};
					await plugin.saveData(plugin.settings);
				});
		});

	new Setting(containerEl)
		.setName(I18n.t("settings.discussionSystemPrompt"))
		.setDesc(I18n.t("settings.discussionSystemPromptDesc"))
		.addTextArea((textarea) => {
			textarea.inputEl.classList.add("local-gpt-action-textarea");
			textarea.setPlaceholder(
				I18n.t("discussion.systemPromptPlaceholder"),
			);
			textarea.setValue(current.systemPrompt);
			textarea.onChange(async (value) => {
				const latest = getDiscussionSettings(plugin.settings);
				plugin.settings.discussion = {
					...latest,
					systemPrompt: value,
				};
				await plugin.saveData(plugin.settings);
			});
		});

	const markdownFiles =
		plugin.app.vault
			?.getMarkdownFiles?.()
			?.map((f) => f.path)
			?.sort((a, b) => a.localeCompare(b)) ?? [];

	let selectedToAdd = "";
	new Setting(containerEl)
		.setName(I18n.t("settings.discussionDefaultContext"))
		.setDesc(I18n.t("settings.discussionDefaultContextDesc"))
		.addDropdown((dropdown) => {
			dropdown.addOption("", I18n.t("settings.discussionSelectFile"));
			for (const path of markdownFiles) {
				if (!current.defaultContextFiles.includes(path)) {
					dropdown.addOption(path, path);
				}
			}
			dropdown.setValue("");
			dropdown.onChange((value) => {
				selectedToAdd = value;
			});
		})
		.addButton((btn) => {
			btn.setButtonText(I18n.t("settings.discussionAddFile"))
				.setCta()
				.onClick(async () => {
					if (!selectedToAdd) return;
					const latest = getDiscussionSettings(plugin.settings);
					if (!latest.defaultContextFiles.includes(selectedToAdd)) {
						plugin.settings.discussion = {
							...latest,
							defaultContextFiles: [
								...latest.defaultContextFiles,
								selectedToAdd,
							],
						};
						await plugin.saveData(plugin.settings);
						await rerender();
					}
				});
		});

	for (const filePath of current.defaultContextFiles) {
		new Setting(containerEl).setName(filePath).addButton((btn) =>
			btn.setButtonText(I18n.t("settings.remove")).onClick(async () => {
				const latest = getDiscussionSettings(plugin.settings);
				plugin.settings.discussion = {
					...latest,
					defaultContextFiles: latest.defaultContextFiles.filter(
						(p) => p !== filePath,
					),
				};
				await plugin.saveData(plugin.settings);
				await rerender();
			}),
		);
	}
}
