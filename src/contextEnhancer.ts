import type { App } from "obsidian";
import { loadDirectContextFiles } from "./discussionChat";

interface ContextEnhancementOptions {
	app: App;
	abortController: AbortController;
	selectedFiles: string[] | undefined;
}

export async function enhanceWithContext({
	app,
	abortController,
	selectedFiles,
}: ContextEnhancementOptions): Promise<string> {
	if (abortController?.signal.aborted || !selectedFiles?.length) {
		return "";
	}
	return loadDirectContextFiles(app, selectedFiles);
}
