import type { LocalGPTAction } from "./interfaces";

export function escapeTitle(title?: string) {
	if (!title) {
		return "";
	}

	return title
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#039;");
}

export function buildActionDescription(action: LocalGPTAction) {
	const systemTitle = escapeTitle(action.system);
	const promptTitle = escapeTitle(action.prompt);

	return [
		action.system
			? `<div title="${systemTitle}" style="text-overflow: ellipsis; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;">
						<b>System: </b>${action.system}</div>`
			: "",
		action.prompt
			? `<div title="${promptTitle}" style="text-overflow: ellipsis; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;">
						<b>Prompt: </b>${action.prompt}
					</div>`
			: "",
	]
		.filter(Boolean)
		.join("<br/>\n");
}
