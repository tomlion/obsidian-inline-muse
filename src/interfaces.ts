export type VaultAccessMode = "off" | "read" | "write";

export type RemoteBridgeMode = "auto" | "always" | "off";

export interface RemoteBridgeSettings {
	/** auto: Mobile uses bridge, Desktop uses local CLI (with fallback if missing). */
	mode: RemoteBridgeMode;
	/** Private Tailscale HTTPS endpoint, e.g. https://host.tailnet.ts.net:8787 */
	url: string;
	/** Bearer token matching the host bridge config. */
	token: string;
	/** Allow mobile/remote bridge requests to read/edit the host vault. */
	allowVaultAccess?: boolean;
}

export interface DiscussionSettings {
	/** Vault paths automatically attached to every new discussion session. */
	defaultContextFiles: string[];
	/** Optional default system prompt for multi-turn selection discussions. */
	systemPrompt: string;
	/** Default vault tool mode for CLI providers: off (chat only), read (read-only), write (direct edit). */
	vaultAccessMode?: VaultAccessMode;
	/** Legacy boolean flag kept for backward compatibility. */
	vaultResearchEnabled?: boolean;
}

export interface LocalGPTSettings {
	builtinProviders?: import("./aiClient").IAIProvider[];
	remoteBridge?: RemoteBridgeSettings;
	aiProviders: {
		main: string | null;
	};
	actionPalette?: {
		systemPromptActionId?: string | null;
	};
	discussion?: DiscussionSettings;
	actions: LocalGPTAction[];
	_version: number;
}

export interface ActionModelSelection {
	providerId: string;
	model: string;
}

export interface SavedActionReference {
	id: string;
	name: string;
	modelLabel: string;
	shortModelLabel?: string;
	selection?: ActionModelSelection;
	effectiveProviderId?: string;
	effectiveProviderName?: string;
	effectiveModel?: string;
}

export interface ActionModelChoice {
	selection: ActionModelSelection;
	label: string;
}

export interface LocalGPTAction {
	/** Last explicitly chosen model, shared by every saved-action entry point. */
	modelSelection?: ActionModelSelection;
	id?: string;
	name: string;
	prompt: string;
	system?: string;
	replace?: boolean;
	separator?: boolean;
}

export interface FileReference {
	path: string;
	basename: string;
	extension: string;
}

export interface CommandReference {
	name: string;
	description: string;
}

export interface ProviderReference {
	id: string;
	name: string;
	providerName: string;
	providerUrl?: string;
}

export interface ModelReference {
	id: string;
	name: string;
}

export interface SystemPromptReference {
	id: string;
	name: string;
	system: string;
}

export interface TextToken {
	type: "text" | "file" | "command";
	content: string;
	start: number;
	end: number;
	filePath?: string;
	commandName?: string;
}

export interface ActionPaletteSubmitEvent {
	text: string;
	selectedFiles: string[];
	systemPrompt?: string;
	/** Present only when the palette was opened with a selection. */
	replaceSelection?: boolean;
}

export type GetFilesCallback = () => FileReference[];
export type GetProvidersCallback = () => Promise<ProviderReference[]>;
export type OnProviderChangeCallback = (providerId: string) => Promise<void>;
export type GetModelsCallback = (
	providerId: string,
) => Promise<ModelReference[]>;
export type OnModelChangeCallback = (
	model: string,
	providerId?: string,
) => Promise<void>;
export type GetSystemPromptsCallback = () => SystemPromptReference[];
