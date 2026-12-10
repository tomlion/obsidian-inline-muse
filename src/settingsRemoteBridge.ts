import { Notice, Setting } from "obsidian";
import type LocalGPT from "./main";
import type { RemoteBridgeMode, RemoteBridgeSettings } from "./interfaces";
import {
	isMobileEnvironment,
	shouldUseRemoteBridge,
	testRemoteBridgeHealth,
} from "./remoteBridge";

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

function ensureRemoteBridge(plugin: LocalGPT): RemoteBridgeSettings {
	if (!plugin.settings.remoteBridge) {
		plugin.settings.remoteBridge = {
			mode: "auto",
			url: "",
			token: "",
			allowVaultAccess: true,
		};
	}
	return plugin.settings.remoteBridge;
}

function describeRuntimeStatus(bridge: RemoteBridgeSettings): string {
	const mobile = isMobileEnvironment();
	const active = shouldUseRemoteBridge(bridge, mobile);
	if (mobile) {
		return active
			? label(
					"当前环境：手机端 → 自动通过远程 Bridge 调用订阅 CLI",
					"Detected: Mobile → automatically routing via Remote Bridge",
				)
			: label(
					"当前环境：手机端（尚未配置 Bridge 地址或已关闭）",
					"Detected: Mobile (configure Bridge URL below to enable CLI subscriptions)",
				);
	}
	return active
		? label(
				"当前环境：电脑端 → 当前设为始终走远程 Bridge",
				"Detected: Desktop → forced via Remote Bridge",
			)
		: label(
				"当前环境：电脑端 → 自动直连本机 agy / claude（手机同步同一份配置后自动切走 Bridge）",
				"Detected: Desktop → local agy / claude directly (Mobile auto-switches to Bridge with the same synced settings)",
			);
}

async function runBridgeHealthCheck(bridge: RemoteBridgeSettings) {
	new Notice(
		label("正在测试远程 Bridge 连接…", "Testing Remote Bridge connection…"),
	);
	try {
		const info = await testRemoteBridgeHealth(bridge);
		const vaults = info.vaults?.length
			? info.vaults.join(", ")
			: info.hasDefaultVault
				? "default"
				: "none";
		new Notice(
			label(
				`✓ Bridge 连接成功 (${info.hostname || "host"}) · Vault: ${vaults}`,
				`✓ Bridge connected (${info.hostname || "host"}) · Vaults: ${vaults}`,
			),
		);
	} catch (error) {
		new Notice(
			label(
				`✗ Bridge 连接失败: ${(error as Error).message}`,
				`✗ Bridge connection failed: ${(error as Error).message}`,
			),
		);
	}
}

export function renderRemoteBridgeSection(
	containerEl: HTMLElement,
	plugin: LocalGPT,
	rerender: () => Promise<void> | void,
) {
	const bridge = ensureRemoteBridge(plugin);
	const card = containerEl.createDiv({ cls: "inline-muse-provider-card" });

	new Setting(card)
		.setHeading()
		.setName(
			label(
				"📱 远程 Bridge（手机端 / Tailscale 自动连接）",
				"📱 Remote Bridge (Mobile / Tailscale Auto-Routing)",
			),
		)
		.setDesc(describeRuntimeStatus(bridge))
		.addButton((btn) =>
			btn
				.setButtonText(label("⚡ 测试 Bridge", "⚡ Test Bridge"))
				.onClick(() => void runBridgeHealthCheck(bridge)),
		);

	new Setting(card)
		.setName(label("路由模式", "Routing Mode"))
		.setDesc(
			label(
				"推荐「自动」：电脑直连本机 CLI，手机打开自动切走远程 Bridge，两端共用一份同步配置无需手动切换",
				"Recommended 'Auto': Desktop runs local CLI directly, Mobile routes through Remote Bridge seamlessly",
			),
		)
		.addDropdown((dd) => {
			dd.addOption(
				"auto",
				label(
					"自动（手机走 Bridge · 电脑直连本机）",
					"Auto (Mobile → Bridge, Desktop → Local CLI)",
				),
			);
			dd.addOption(
				"always",
				label("始终走远程 Bridge", "Always use Remote Bridge"),
			);
			dd.addOption("off", label("关闭远程 Bridge", "Off"));
			dd.setValue(bridge.mode || "auto");
			dd.onChange(async (val) => {
				bridge.mode = val as RemoteBridgeMode;
				await plugin.saveData(plugin.settings);
				await rerender();
			});
		});

	new Setting(card)
		.setName(label("Bridge HTTPS 地址", "Bridge HTTPS URL"))
		.setDesc(
			label(
				"填入宿主机 Tailscale Serve 的 HTTPS 地址（如 https://your-host.tailnet.ts.net:8787）",
				"Private Tailscale Serve HTTPS URL of your host machine (e.g. https://your-host.tailnet.ts.net:8787)",
			),
		)
		.addText((text) => {
			text.inputEl.classList.add("inline-muse-wide-input");
			text.setPlaceholder("https://your-host.tailnet.ts.net:8787")
				.setValue(bridge.url || "")
				.onChange(async (val) => {
					bridge.url = val.trim();
					await plugin.saveData(plugin.settings);
				});
		});

	let showToken = false;
	let tokenInputEl: HTMLInputElement | null = null;
	new Setting(card)
		.setName(label("Bridge 访问令牌 (Token)", "Bridge Bearer Token"))
		.setDesc(
			label(
				"与宿主机 ~/.config/inline-muse-bridge/config.json 中的 token 一致",
				"Must match the Bearer token in your host's ~/.config/inline-muse-bridge/config.json",
			),
		)
		.addText((text) => {
			tokenInputEl = text.inputEl;
			text.inputEl.type = "password";
			text.inputEl.classList.add("inline-muse-wide-input");
			text.setPlaceholder(
				label("粘贴 Bearer Token", "Paste Bearer Token"),
			)
				.setValue(bridge.token || "")
				.onChange(async (val) => {
					bridge.token = val.trim();
					await plugin.saveData(plugin.settings);
				});
		})
		.addButton((btn) =>
			btn.setButtonText(label("显示", "Show")).onClick(() => {
				if (!tokenInputEl) return;
				showToken = !showToken;
				tokenInputEl.type = showToken ? "text" : "password";
				btn.setButtonText(
					showToken ? label("隐藏", "Hide") : label("显示", "Show"),
				);
			}),
		);

	new Setting(card)
		.setName(
			label(
				"允许手机端查库 / 改库",
				"Allow Mobile Vault Research & Edit",
			),
		)
		.setDesc(
			label(
				"开启后，手机端也能使用 🔍 查库、✏️ 改库和真会话续聊（直接读取/修改宿主机上的同名库）",
				"Allows Mobile to use Vault Research, Direct Edit, and session resume against the host's synced vault",
			),
		)
		.addToggle((toggle) => {
			toggle
				.setValue(bridge.allowVaultAccess !== false)
				.onChange(async (val) => {
					bridge.allowVaultAccess = val;
					await plugin.saveData(plugin.settings);
				});
		});
}
