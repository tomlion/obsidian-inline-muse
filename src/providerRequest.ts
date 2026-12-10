import { resolveActionModel } from "./actionModels";
import { Notice } from "obsidian";
import type { IAIProvider, IAIProvidersService } from "./aiClient";
import { I18n } from "./i18n";
import { logger } from "./logger";
import { preparePrompt } from "./utils";
import type { LocalGPTAction, LocalGPTSettings } from "./interfaces";

interface ProviderRequestOptions {
	aiProviders: IAIProvidersService;
	provider: IAIProvider;
	prompt: string;
	system?: string;
	selectedText: string;
	context: string;
	imagesInBase64: string[];
	abortController: AbortController;
	onUpdate: (updatedString: string) => void;
}

export function selectProvider(
	aiProviders: IAIProvidersService,
	settings: LocalGPTSettings,
	overrideProviderId?: string | null,
): IAIProvider {
	const preferredProviderId = overrideProviderId || settings.aiProviders.main;
	const provider =
		aiProviders.providers.find((p) => p.id === preferredProviderId) ||
		aiProviders.providers[0];
	if (!provider) {
		throw new Error("No AI provider found");
	}
	return provider;
}

export function overrideProviderModel(
	provider: IAIProvider,
	overrideProviderId: string | null | undefined,
	actionPaletteModel: string | null,
	actionPaletteModelProviderId: string | null,
): IAIProvider {
	if (
		actionPaletteModel &&
		overrideProviderId &&
		provider.id === overrideProviderId &&
		actionPaletteModelProviderId === overrideProviderId
	) {
		return { ...provider, model: actionPaletteModel };
	}
	return provider;
}

export async function executeProviderRequest({
	aiProviders,
	provider,
	prompt,
	system,
	selectedText,
	context,
	imagesInBase64,
	abortController,
	onUpdate,
}: ProviderRequestOptions): Promise<string> {
	if (abortController.signal.aborted) return "";
	try {
		return await aiProviders.execute({
			provider,
			prompt: preparePrompt(prompt, selectedText, context),
			images: imagesInBase64,
			systemPrompt: system,
			options: {},
			onProgress: (_chunk: string, accumulatedText: string) => {
				if (!abortController.signal.aborted) onUpdate(accumulatedText);
			},
			abortController,
		});
	} catch (error) {
		notifyProviderError(error, abortController);
		logger.separator();
		return "";
	}
}

export function resolveExecutionProvider(
	service: IAIProvidersService,
	settings: LocalGPTSettings,
	hasImages: boolean,
	selection: LocalGPTAction["modelSelection"],
	overrideProviderId?: string | null,
	paletteModel: string | null = null,
	paletteModelProviderId: string | null = null,
): IAIProvider {
	if (selection) return resolveActionModel(service, selection, hasImages);
	return overrideProviderModel(
		selectProvider(service, settings, overrideProviderId),
		overrideProviderId,
		paletteModel,
		paletteModelProviderId,
	);
}

export function notifyProviderError(
	error: unknown,
	abortController: AbortController,
) {
	if (!abortController.signal.aborted) {
		new Notice(
			I18n.t("notices.errorGenerating", {
				message: (error as Error).message,
			}),
		);
	}
}
