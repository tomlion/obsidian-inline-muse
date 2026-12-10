import { Notice, Setting } from "obsidian";
import type LocalGPT from "./main";
import type { AIProviderType, IAIProvider } from "./aiClient";
import {
	PROVIDER_PRESETS,
	executeBuiltinProvider,
	fetchBuiltinProviderModels,
} from "./builtinProviders";
import { renderRemoteBridgeSection } from "./settingsRemoteBridge";

function isZhLocale(): boolean {
	try {
		const lang = window.localStorage?.getItem("language") || "";
		return lang.toLowerCase().startsWith("zh");
	} catch {
		return false;
	}
}

function label(zh: string, en: string): string {
	return isZhLocale() ? zh : en;
}

function ensureProvidersList(plugin: LocalGPT): IAIProvider[] {
	if (!Array.isArray(plugin.settings.builtinProviders)) {
		plugin.settings.builtinProviders = [];
	}
	return plugin.settings.builtinProviders;
}

async function persistProviderMutation(plugin: LocalGPT) {
	await plugin.saveData(plugin.settings);
}

async function testProviderConnection(provider: IAIProvider) {
	new Notice(
		label(
			`正在测试 ${provider.name} (${provider.model || "未填模型"})…`,
			`Testing ${provider.name} (${provider.model || "no model"})…`,
		),
	);
	try {
		const reply = await executeBuiltinProvider({
			provider,
			messages: [
				{ role: "user", content: "Reply with the single word OK." },
			],
			options: { max_tokens: 32 },
		});
		new Notice(
			label(
				`✓ 连接成功 (${provider.name}): ${reply.trim().slice(0, 60) || "OK"}`,
				`✓ Connected (${provider.name}): ${reply.trim().slice(0, 60) || "OK"}`,
			),
		);
	} catch (error) {
		new Notice(
			label(
				`✗ 连接失败: ${(error as Error).message}`,
				`✗ Connection failed: ${(error as Error).message}`,
			),
		);
	}
}

async function refreshProviderModels(
	plugin: LocalGPT,
	provider: IAIProvider,
	rerender: () => Promise<void> | void,
) {
	try {
		const models = await fetchBuiltinProviderModels(provider);
		if (!models.length) {
			new Notice(
				label(
					"接口未返回模型列表，可直接手动输入模型名。",
					"No models returned by endpoint; enter model name manually.",
				),
			);
			return;
		}
		provider.availableModels = models;
		if (!provider.model && models[0]) {
			provider.model = models[0];
		}
		await persistProviderMutation(plugin);
		new Notice(
			label(
				`✓ 已拉取 ${models.length} 个可用模型`,
				`✓ Fetched ${models.length} models`,
			),
		);
		await rerender();
	} catch (error) {
		new Notice(
			label(
				`拉取模型失败（可直接手动填模型名）: ${(error as Error).message}`,
				`Could not fetch models (you can type model manually): ${(error as Error).message}`,
			),
		);
	}
}

function renderCliOrHttpAuthFields(
	card: HTMLElement,
	plugin: LocalGPT,
	provider: IAIProvider,
) {
	const isAgyCli = provider.type === "antigravity-cli";
	const isClaudeCli = provider.type === "claude-cli";
	const isCli = isAgyCli || isClaudeCli;

	new Setting(card)
		.setName(
			isCli
				? label("CLI 命令或路径（可选）", "CLI Binary Path (Optional)")
				: "API Base URL",
		)
		.setDesc(
			isCli
				? label(
						"自动查找本机 ~/.local/bin、/opt/homebrew/bin 下的无头 CLI，无需修改",
						"Auto-discovers CLI in ~/.local/bin, /opt/homebrew/bin, or PATH",
					)
				: label(
						"支持官方地址、自建反代、OneAPI 或本地服务地址",
						"Official endpoint, custom proxy/relay, or local server URL",
					),
		)
		.addText((text) => {
			text.inputEl.classList.add("inline-muse-wide-input");
			text.setPlaceholder(
				isAgyCli
					? "agy"
					: isClaudeCli
						? "claude"
						: "https://api.openai.com/v1",
			)
				.setValue(provider.url || "")
				.onChange(async (val) => {
					provider.url = val.trim();
					await persistProviderMutation(plugin);
				});
		});

	if (isAgyCli) {
		new Setting(card)
			.setName(label("订阅认证", "Subscription Auth"))
			.setDesc(
				label(
					"自动通过无头模式复用本机已登录的 Google Antigravity 订阅账号（无需 API Key）",
					"Reuses your local logged-in Google Antigravity subscription automatically (no API Key needed)",
				),
			);
		return;
	}

	renderSecretKeyField(card, plugin, provider, isClaudeCli);
}

function renderSecretKeyField(
	card: HTMLElement,
	plugin: LocalGPT,
	provider: IAIProvider,
	isClaudeCli: boolean,
) {
	let showKey = false;
	let keyInputEl: HTMLInputElement | null = null;
	new Setting(card)
		.setName(
			isClaudeCli
				? label(
						"订阅 OAuth Token（可选）",
						"Subscription OAuth Token (Optional)",
					)
				: "API Key",
		)
		.setDesc(
			isClaudeCli
				? label(
						"留空即自动复用本机已登录的 Claude 订阅凭证；也可粘贴 claude setup-token 生成的 Token",
						"Leave blank to reuse local Claude subscription login, or paste a token from `claude setup-token`",
					)
				: "",
		)
		.addText((text) => {
			keyInputEl = text.inputEl;
			text.inputEl.type = "password";
			text.inputEl.classList.add("inline-muse-wide-input");
			text.setPlaceholder(
				isClaudeCli
					? label(
							"留空自动复用本机订阅登录态",
							"Leave blank to reuse logged-in subscription",
						)
					: label(
							"填入 API Key（本地 Ollama 可留空）",
							"Paste API Key (optional for local Ollama)",
						),
			)
				.setValue(provider.apiKey || "")
				.onChange(async (val) => {
					provider.apiKey = val.trim();
					await persistProviderMutation(plugin);
				});
		})
		.addButton((btn) =>
			btn.setButtonText(label("显示", "Show")).onClick(() => {
				if (!keyInputEl) return;
				showKey = !showKey;
				keyInputEl.type = showKey ? "text" : "password";
				btn.setButtonText(
					showKey ? label("隐藏", "Hide") : label("显示", "Show"),
				);
			}),
		);
}

function renderSingleProviderCard(
	containerEl: HTMLElement,
	plugin: LocalGPT,
	provider: IAIProvider,
	rerender: () => Promise<void> | void,
) {
	const card = containerEl.createDiv({ cls: "inline-muse-provider-card" });
	const isMain = plugin.settings.aiProviders.main === provider.id;

	const headerSetting = new Setting(card)
		.setHeading()
		.setName(
			`${provider.name}${isMain ? label("  ★ 当前主力", "  ★ Active Main") : ""}`,
		)
		.setDesc(
			[provider.type, provider.model, provider.url]
				.filter(Boolean)
				.join(" · "),
		);

	if (!isMain) {
		headerSetting.addButton((btn) =>
			btn
				.setButtonText(label("设为主力", "Set as Main"))
				.onClick(async () => {
					plugin.settings.aiProviders.main = provider.id;
					plugin.actionPaletteProviderId = provider.id;
					await persistProviderMutation(plugin);
					await rerender();
				}),
		);
	}

	headerSetting.addButton((btn) =>
		btn
			.setButtonText(label("⚡ 测试", "⚡ Test"))
			.onClick(() => void testProviderConnection(provider)),
	);

	headerSetting.addButton((btn) =>
		btn
			.setWarning()
			.setButtonText(label("删除", "Delete"))
			.onClick(async () => {
				const list = ensureProvidersList(plugin).filter(
					(p) => p.id !== provider.id,
				);
				plugin.settings.builtinProviders = list;
				if (plugin.settings.aiProviders.main === provider.id) {
					plugin.settings.aiProviders.main = list[0]?.id ?? null;
					plugin.actionPaletteProviderId =
						plugin.settings.aiProviders.main;
				}
				await persistProviderMutation(plugin);
				await rerender();
			}),
	);

	new Setting(card)
		.setName(label("名称与协议", "Name & Protocol"))
		.addText((text) =>
			text
				.setPlaceholder("Provider name")
				.setValue(provider.name)
				.onChange(async (val) => {
					provider.name = val.trim() || provider.name;
					await persistProviderMutation(plugin);
				}),
		)
		.addDropdown((dd) => {
			for (const preset of PROVIDER_PRESETS) {
				dd.addOption(preset.type, preset.label);
			}
			dd.setValue(provider.type);
			dd.onChange(async (nextType) => {
				const prevPreset = PROVIDER_PRESETS.find(
					(p) => p.type === provider.type,
				);
				const nextPreset = PROVIDER_PRESETS.find(
					(p) => p.type === nextType,
				);
				provider.type = nextType as AIProviderType;
				if (
					nextPreset &&
					(!provider.url || provider.url === prevPreset?.defaultUrl)
				) {
					provider.url = nextPreset.defaultUrl;
				}
				await persistProviderMutation(plugin);
				await rerender();
			});
		});

	renderCliOrHttpAuthFields(card, plugin, provider);

	const modelSetting = new Setting(card)
		.setName(label("模型名称 (Model)", "Model"))
		.setDesc(
			label(
				"可直接手填任意模型 ID，或点右侧按钮拉取列表选择",
				"Type any model ID directly or fetch available models",
			),
		)
		.addText((text) =>
			text
				.setPlaceholder("e.g. gemini-2.5-pro / claude-sonnet-4-5")
				.setValue(provider.model || "")
				.onChange(async (val) => {
					provider.model = val.trim();
					await persistProviderMutation(plugin);
				}),
		);

	if (provider.availableModels?.length) {
		modelSetting.addDropdown((dd) => {
			dd.addOption("", label("从已拉取列表选择…", "Pick fetched model…"));
			for (const m of provider.availableModels!) {
				dd.addOption(m, m);
			}
			dd.setValue(
				provider.availableModels!.includes(provider.model || "")
					? provider.model!
					: "",
			);
			dd.onChange(async (chosen) => {
				if (!chosen) return;
				provider.model = chosen;
				await persistProviderMutation(plugin);
				await rerender();
			});
		});
	}

	modelSetting.addButton((btn) =>
		btn
			.setButtonText(label("🔄 拉取模型", "🔄 Fetch Models"))
			.onClick(
				() => void refreshProviderModels(plugin, provider, rerender),
			),
	);
}

export function renderBuiltinProvidersSection(
	containerEl: HTMLElement,
	plugin: LocalGPT,
	rerender: () => Promise<void> | void,
) {
	containerEl.createEl("h3", {
		text: label("内置 AI 提供商", "Built-in AI Providers"),
	});

	let selectedPresetType: AIProviderType = PROVIDER_PRESETS[0].type;

	new Setting(containerEl)
		.setName(label("添加 AI 提供商", "Add AI Provider"))
		.setDesc(
			label(
				"内置直连，无需安装外部 AI Providers 插件",
				"Built-in direct connection; no external AI Providers plugin required",
			),
		)
		.addDropdown((dd) => {
			for (const preset of PROVIDER_PRESETS) {
				dd.addOption(preset.type, preset.label);
			}
			dd.setValue(selectedPresetType);
			dd.onChange((val) => {
				selectedPresetType = val as AIProviderType;
			});
		})
		.addButton((btn) =>
			btn
				.setCta()
				.setButtonText(label("+ 添加提供商", "+ Add Provider"))
				.onClick(async () => {
					const preset =
						PROVIDER_PRESETS.find(
							(p) => p.type === selectedPresetType,
						) || PROVIDER_PRESETS[0];
					const list = ensureProvidersList(plugin);
					const newProvider: IAIProvider = {
						id: `builtin-${Date.now().toString(36)}`,
						name: preset.defaultName,
						type: preset.type,
						url: preset.defaultUrl,
						apiKey: "",
						model: preset.defaultModel,
					};
					list.push(newProvider);
					if (
						!plugin.settings.aiProviders.main ||
						!list.some(
							(p) => p.id === plugin.settings.aiProviders.main,
						)
					) {
						plugin.settings.aiProviders.main = newProvider.id;
						plugin.actionPaletteProviderId = newProvider.id;
					}
					await persistProviderMutation(plugin);
					await rerender();
				}),
		);

	const providers = ensureProvidersList(plugin);
	if (providers.length === 0) {
		containerEl.createDiv({
			cls: "inline-muse-empty-providers",
			text: label(
				"尚未配置提供商：请在上方选择接口类型并点击「+ 添加提供商」，填入 API Key 即可开始使用。",
				"No providers configured yet. Select a type above, click '+ Add Provider', and enter your API Key.",
			),
		});
	} else {
		for (const provider of providers) {
			renderSingleProviderCard(containerEl, plugin, provider, rerender);
		}
	}

	renderRemoteBridgeSection(containerEl, plugin, rerender);

	containerEl.createEl("div", { cls: "local-gpt-settings-separator" });
}
