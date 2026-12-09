<script lang="ts">
	import { onDestroy, onMount, tick } from "svelte";
	import { I18n } from "../i18n";
	import type {
		FileReference,
		ModelReference,
		ProviderReference,
		SystemPromptReference,
	} from "../interfaces";
	import {
		detectAtMentionQuery,
		extractThinkingAndAnswer,
		type DiscussionMessage,
	} from "../discussionChat";
	import { filterAvailableFiles } from "./actionPaletteOptions";

	export let selectedText = "";
	export let canReplaceSelection = false;
	export let initialContextFiles: string[] = [];
	export let pinnedContextFiles: string[] = [];
	export let onTogglePinFile:
		| ((filePath: string) => Promise<string[]> | string[])
		| undefined = undefined;
	export let getFiles: (() => FileReference[]) | undefined = undefined;
	export let getProviders: (() => Promise<ProviderReference[]>) | undefined =
		undefined;
	export let getModels:
		| ((providerId: string) => Promise<ModelReference[]>)
		| undefined = undefined;
	export let providerId: string | undefined = undefined;
	export let providerName = "";
	export let modelName = "";
	export let onProviderChange:
		| ((nextProviderId: string) => Promise<void>)
		| undefined = undefined;
	export let onModelChange:
		| ((model: string, nextProviderId?: string) => Promise<void>)
		| undefined = undefined;
	export let systemPrompts: SystemPromptReference[] = [];
	export let initialSystemPrompt = "";
	export let onSendTurn: (params: {
		history: Pick<DiscussionMessage, "role" | "content">[];
		contextFiles: string[];
		systemPrompt?: string;
		abortController: AbortController;
		onStreamUpdate: (rawText: string) => void;
	}) => Promise<string>;
	export let onApplyText: (params: {
		text: string;
		mode: "insert" | "replace" | "annotation";
		keepOpen: boolean;
	}) => void;
	export let onClose: () => void;

	type PickerMode = "none" | "file" | "provider" | "model";

	let shellEl: HTMLDivElement | null = null;
	let textareaEl: HTMLTextAreaElement | null = null;
	let threadEl: HTMLDivElement | null = null;

	let inputText = "";
	let contextFiles: string[] = [...new Set(initialContextFiles)];
	let pinnedSet = new Set(pinnedContextFiles);
	let customSystemPrompt = initialSystemPrompt;
	let showSelectionPreview = false;
	let showSystemDrawer = false;

	let messages: DiscussionMessage[] = [];
	let isStreaming = false;
	let activeAbortController: AbortController | null = null;
	let nextMsgSeq = 1;

	let pickerMode: PickerMode = "none";
	let pickerQuery = "";
	let pickerIndex = 0;
	let mentionRange: { start: number; end: number } | null = null;
	let fileResults: FileReference[] = [];
	let providerResults: ProviderReference[] = [];
	let modelResults: ModelReference[] = [];

	let highlightedMessageId: string | null = null;
	let highlightedSnippet = "";
	let copiedMessageId: string | null = null;

	$: hasSelection = Boolean(selectedText.trim());
	$: completedAssistantMessages = messages.filter(
		(m) => m.role === "assistant" && m.content.trim().length > 0,
	);
	$: latestAssistantMessage =
		completedAssistantMessages.length > 0
			? completedAssistantMessages[completedAssistantMessages.length - 1]
			: null;

	function basenameOf(filePath: string): string {
		const parts = filePath.split("/");
		const last = parts[parts.length - 1] || filePath;
		return last.replace(/\.md$/i, "");
	}

	function autoResizeTextarea() {
		if (!textareaEl) return;
		textareaEl.style.height = "auto";
		const maxHeight = 132;
		textareaEl.style.height = `${Math.min(textareaEl.scrollHeight, maxHeight)}px`;
	}

	async function focusInput() {
		await tick();
		if (textareaEl?.isConnected) {
			textareaEl.focus({ preventScroll: true });
			autoResizeTextarea();
		}
	}

	async function scrollThreadToBottom() {
		await tick();
		if (threadEl) {
			threadEl.scrollTop = threadEl.scrollHeight;
		}
	}

	function closePicker() {
		pickerMode = "none";
		pickerQuery = "";
		pickerIndex = 0;
		mentionRange = null;
	}

	function openManualFilePicker() {
		if (pickerMode === "file" && !mentionRange) {
			closePicker();
			return;
		}
		mentionRange = null;
		pickerMode = "file";
		pickerQuery = "";
		pickerIndex = 0;
		refreshFileResults("");
	}

	function refreshFileResults(query: string) {
		const allFiles = getFiles?.() ?? [];
		fileResults = filterAvailableFiles(query, allFiles, contextFiles);
		pickerIndex = fileResults.length > 0 ? 0 : -1;
	}

	async function openProviderPicker() {
		if (pickerMode === "provider") {
			closePicker();
			return;
		}
		mentionRange = null;
		pickerMode = "provider";
		pickerQuery = "";
		providerResults = (await getProviders?.()) ?? [];
		pickerIndex = providerResults.length > 0 ? 0 : -1;
	}

	async function openModelPicker() {
		if (pickerMode === "model") {
			closePicker();
			return;
		}
		if (!providerId || !getModels) {
			await openProviderPicker();
			return;
		}
		mentionRange = null;
		pickerMode = "model";
		pickerQuery = "";
		modelResults = await getModels(providerId);
		pickerIndex = modelResults.length > 0 ? 0 : -1;
	}

	function attachContextFile(file: FileReference) {
		if (!contextFiles.includes(file.path)) {
			contextFiles = [...contextFiles, file.path];
		}
		if (mentionRange) {
			inputText =
				inputText.slice(0, mentionRange.start) +
				inputText.slice(mentionRange.end);
		}
		closePicker();
		void focusInput();
	}

	function removeContextFile(filePath: string) {
		contextFiles = contextFiles.filter((p) => p !== filePath);
	}

	async function togglePinContextFile(filePath: string) {
		if (!onTogglePinFile) return;
		const nextPinned = await onTogglePinFile(filePath);
		pinnedSet = new Set(nextPinned);
	}

	async function chooseProvider(provider: ProviderReference) {
		providerId = provider.id;
		providerName = provider.providerName;
		modelName = provider.name;
		closePicker();
		await onProviderChange?.(provider.id);
		void focusInput();
	}

	async function chooseModel(model: ModelReference) {
		modelName = model.name;
		closePicker();
		await onModelChange?.(model.id, providerId);
		void focusInput();
	}

	function handleTextareaInput() {
		autoResizeTextarea();
		if (!textareaEl) return;
		const cursor = textareaEl.selectionStart ?? inputText.length;
		const mention = detectAtMentionQuery(inputText, cursor);
		if (mention) {
			pickerMode = "file";
			pickerQuery = mention.query;
			mentionRange = { start: mention.start, end: cursor };
			refreshFileResults(mention.query);
		} else if (pickerMode === "file" && mentionRange) {
			closePicker();
		}
	}

	function currentPickerLength(): number {
		if (pickerMode === "file") return fileResults.length;
		if (pickerMode === "provider") return providerResults.length;
		if (pickerMode === "model") return modelResults.length;
		return 0;
	}

	function confirmPickerSelection() {
		if (pickerIndex < 0) return;
		if (pickerMode === "file" && fileResults[pickerIndex]) {
			attachContextFile(fileResults[pickerIndex]);
		} else if (pickerMode === "provider" && providerResults[pickerIndex]) {
			void chooseProvider(providerResults[pickerIndex]);
		} else if (pickerMode === "model" && modelResults[pickerIndex]) {
			void chooseModel(modelResults[pickerIndex]);
		}
	}

	function handlePickerKeydown(event: KeyboardEvent): boolean {
		if (pickerMode === "none") return false;
		const total = currentPickerLength();
		if (event.key === "Escape") {
			event.preventDefault();
			closePicker();
			return true;
		}
		if (total === 0) return false;
		if (event.key === "ArrowDown") {
			event.preventDefault();
			pickerIndex = (pickerIndex + 1) % total;
			return true;
		}
		if (event.key === "ArrowUp") {
			event.preventDefault();
			pickerIndex = (pickerIndex - 1 + total) % total;
			return true;
		}
		if ((event.key === "Enter" && !event.shiftKey) || event.key === "Tab") {
			event.preventDefault();
			confirmPickerSelection();
			return true;
		}
		return false;
	}

	async function sendCurrentInput() {
		const trimmed = inputText.trim();
		if (!trimmed || isStreaming) return;

		closePicker();
		const userMsg: DiscussionMessage = {
			id: `msg-${nextMsgSeq++}`,
			role: "user",
			content: trimmed,
			status: "done",
		};
		const assistantId = `msg-${nextMsgSeq++}`;
		const assistantMsg: DiscussionMessage = {
			id: assistantId,
			role: "assistant",
			content: "",
			thinking: "",
			isThinkingOpen: false,
			status: "streaming",
		};

		const historyForTurn = [
			...messages
				.filter((m) => m.content.trim().length > 0)
				.map((m) => ({ role: m.role, content: m.content })),
			{ role: "user" as const, content: trimmed },
		];

		messages = [...messages, userMsg, assistantMsg];
		inputText = "";
		if (textareaEl) {
			textareaEl.style.height = "auto";
		}
		isStreaming = true;
		const abortController = new AbortController();
		activeAbortController = abortController;
		await scrollThreadToBottom();

		try {
			const finalRaw = await onSendTurn({
				history: historyForTurn,
				contextFiles,
				systemPrompt: customSystemPrompt,
				abortController,
				onStreamUpdate: (rawText: string) => {
					const parsed = extractThinkingAndAnswer(rawText);
					messages = messages.map((m) =>
						m.id === assistantId
							? {
									...m,
									content: parsed.answer,
									thinking: parsed.thinking,
									isThinkingOpen: parsed.isThinkingOpen,
								}
							: m,
					);
					void scrollThreadToBottom();
				},
			});

			const finalParsed = extractThinkingAndAnswer(finalRaw);
			const wasAborted = abortController.signal.aborted;
			messages = messages.map((m) => {
				if (m.id !== assistantId) return m;
				const resolvedAnswer = finalParsed.answer || m.content;
				return {
					...m,
					content: resolvedAnswer,
					thinking: finalParsed.thinking || m.thinking,
					isThinkingOpen: false,
					status: wasAborted
						? "aborted"
						: resolvedAnswer.trim()
							? "done"
							: "error",
				};
			});
		} finally {
			if (activeAbortController === abortController) {
				activeAbortController = null;
			}
			isStreaming = false;
			await scrollThreadToBottom();
			void focusInput();
		}
	}

	function stopStreaming() {
		activeAbortController?.abort();
	}

	function resolveTargetText(msg: DiscussionMessage): string {
		if (highlightedMessageId === msg.id && highlightedSnippet.trim()) {
			return highlightedSnippet.trim();
		}
		return msg.content.trim();
	}

	function applyMessage(
		msg: DiscussionMessage,
		mode: "insert" | "replace" | "annotation",
		event?: MouseEvent,
	) {
		const text = resolveTargetText(msg);
		if (!text) return;
		const keepOpen = Boolean(event?.altKey);
		onApplyText({ text, mode, keepOpen });
	}

	async function copyMessage(msg: DiscussionMessage) {
		const text = resolveTargetText(msg);
		if (!text) return;
		await navigator.clipboard?.writeText(text);
		copiedMessageId = msg.id;
		window.setTimeout(() => {
			if (copiedMessageId === msg.id) copiedMessageId = null;
		}, 1200);
	}

	function checkMessageSubSelection(msgId: string, event: Event) {
		const container = event.currentTarget as HTMLElement | null;
		const sel = window.getSelection();
		if (!container || !sel || sel.isCollapsed || sel.rangeCount === 0) {
			if (highlightedMessageId === msgId) {
				highlightedMessageId = null;
				highlightedSnippet = "";
			}
			return;
		}
		const range = sel.getRangeAt(0);
		if (
			container.contains(range.startContainer) &&
			container.contains(range.endContainer)
		) {
			const text = sel.toString().trim();
			if (text) {
				highlightedMessageId = msgId;
				highlightedSnippet = text;
				return;
			}
		}
		if (highlightedMessageId === msgId) {
			highlightedMessageId = null;
			highlightedSnippet = "";
		}
	}

	function handleTextareaKeydown(event: KeyboardEvent) {
		event.stopPropagation();
		if (event.isComposing || event.keyCode === 229) return;

		if (handlePickerKeydown(event)) {
			return;
		}

		const mod = event.metaKey || event.ctrlKey;
		if (mod && event.key === "Enter") {
			if (latestAssistantMessage && !isStreaming) {
				event.preventDefault();
				const mode =
					event.shiftKey && canReplaceSelection
						? "replace"
						: "insert";
				onApplyText({
					text: resolveTargetText(latestAssistantMessage),
					mode,
					keepOpen: false,
				});
				return;
			}
		}

		if (event.key === "Enter" && !event.shiftKey && !mod) {
			event.preventDefault();
			void sendCurrentInput();
			return;
		}

		if (event.key === "Escape") {
			event.preventDefault();
			if (isStreaming) {
				stopStreaming();
			} else {
				onClose();
			}
		}
	}

	function handleShellKeydown(event: KeyboardEvent) {
		event.stopPropagation();
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === "Escape") {
			event.preventDefault();
			if (pickerMode !== "none") {
				closePicker();
			} else if (isStreaming) {
				stopStreaming();
			} else {
				onClose();
			}
		}
	}

	onMount(() => {
		void focusInput();

		const onCaptureKeydown = (event: KeyboardEvent) => {
			if (!(event.metaKey || event.ctrlKey)) return;
			const key =
				event.key.length === 1 ? event.key.toLowerCase() : event.key;
			if (key !== "a") return;
			if (!shellEl?.isConnected) return;
			const active = document.activeElement;
			if (active instanceof HTMLTextAreaElement && shellEl.contains(active)) {
				event.preventDefault();
				event.stopImmediatePropagation();
				active.select();
			} else if (active && shellEl.contains(active)) {
				event.stopImmediatePropagation();
			}
		};

		window.addEventListener("keydown", onCaptureKeydown, true);
		return () => {
			window.removeEventListener("keydown", onCaptureKeydown, true);
		};
	});

	onDestroy(() => {
		activeAbortController?.abort();
	});
</script>

<!-- svelte-ignore a11y-no-static-element-interactions -->
<div
	bind:this={shellEl}
	class="inline-muse-shell"
	on:keydown={handleShellKeydown}
	on:keyup={(e) => e.stopPropagation()}
>
	<!-- Header: Selection Scope + Custom Context Chips + Model/System Controls -->
	<div class="inline-muse-header">
		<div class="inline-muse-context-bar">
			{#if hasSelection}
				<button
					type="button"
					class="inline-muse-scope-pill"
					class:is-expanded={showSelectionPreview}
					title={I18n.t("discussion.toggleSelectionPreview")}
					on:click={() =>
						(showSelectionPreview = !showSelectionPreview)}
				>
					❝ {I18n.t("discussion.selectionBadge", {
						count: String(selectedText.length),
					})}
				</button>
			{:else}
				<span class="inline-muse-scope-pill is-cursor">
					{I18n.t("discussion.cursorBadge")}
				</span>
			{/if}

			{#each contextFiles as filePath (filePath)}
				<span class="inline-muse-file-chip" title={filePath}>
					{#if onTogglePinFile}
						<button
							type="button"
							class="inline-muse-chip-pin"
							class:is-pinned={pinnedSet.has(filePath)}
							title={pinnedSet.has(filePath)
								? I18n.t("discussion.unpinContext")
								: I18n.t("discussion.pinContext")}
							on:click={() => void togglePinContextFile(filePath)}
						>
							📌
						</button>
					{/if}
					<span class="inline-muse-chip-name">
						{basenameOf(filePath)}
					</span>
					<button
						type="button"
						class="inline-muse-chip-remove"
						title={I18n.t("discussion.removeContext")}
						on:click={() => removeContextFile(filePath)}
					>
						×
					</button>
				</span>
			{/each}

			<button
				type="button"
				class="inline-muse-add-context"
				title={I18n.t("discussion.addContextTitle")}
				on:click={openManualFilePicker}
			>
				+ @{I18n.t("discussion.contextShort")}
			</button>
		</div>

		<div class="inline-muse-meta-bar">
			<button
				type="button"
				class="inline-muse-meta-btn"
				class:is-active={Boolean(customSystemPrompt.trim()) ||
					showSystemDrawer}
				title={I18n.t("discussion.systemPromptToggle")}
				on:click={() => (showSystemDrawer = !showSystemDrawer)}
			>
				⚙ {I18n.t("discussion.systemShort")}
			</button>

			{#if providerName || modelName}
				<span class="inline-muse-model-group">
					{#if providerName}
						<button
							type="button"
							class="inline-muse-meta-btn"
							title={I18n.t(
								"commands.actionPalette.changeProvider",
							)}
							on:click={() => void openProviderPicker()}
						>
							{providerName}
						</button>
					{/if}
					{#if providerName && modelName}
						<span class="inline-muse-dot">·</span>
					{/if}
					{#if modelName}
						<button
							type="button"
							class="inline-muse-meta-btn"
							title={I18n.t("commands.actionPalette.changeModel")}
							on:click={() => void openModelPicker()}
						>
							{modelName}
						</button>
					{/if}
				</span>
			{/if}

			<button
				type="button"
				class="inline-muse-close-btn"
				title={I18n.t("discussion.closeTooltip")}
				on:click={onClose}
			>
				×
			</button>
		</div>
	</div>

	{#if showSelectionPreview && hasSelection}
		<div class="inline-muse-selection-preview">
			{selectedText}
		</div>
	{/if}

	{#if showSystemDrawer}
		<div class="inline-muse-system-drawer">
			{#if systemPrompts.length > 0}
				<div class="inline-muse-system-presets">
					{#each systemPrompts as preset (preset.id)}
						<button
							type="button"
							class="inline-muse-preset-chip"
							class:is-selected={customSystemPrompt ===
								preset.system}
							on:click={() => {
								customSystemPrompt =
									customSystemPrompt === preset.system
										? ""
										: preset.system;
							}}
						>
							{preset.name}
						</button>
					{/each}
				</div>
			{/if}
			<textarea
				class="inline-muse-system-input"
				rows="2"
				bind:value={customSystemPrompt}
				placeholder={I18n.t("discussion.systemPromptPlaceholder")}
			></textarea>
		</div>
	{/if}

	<!-- Multi-turn Thread (only visible after first message) -->
	{#if messages.length > 0}
		<div bind:this={threadEl} class="inline-muse-thread">
			{#each messages as msg (msg.id)}
				<div
					class="inline-muse-turn"
					class:is-user={msg.role === "user"}
					class:is-assistant={msg.role === "assistant"}
				>
					{#if msg.role === "user"}
						<div class="inline-muse-user-bubble">
							{msg.content}
						</div>
					{:else}
						<div class="inline-muse-assistant-card">
							{#if msg.thinking}
								<details
									class="inline-muse-thinking"
									open={msg.isThinkingOpen}
								>
									<summary>
										{msg.isThinkingOpen
											? I18n.t("thinking.label") + "…"
											: I18n.t("discussion.thinkingDone")}
									</summary>
									<div class="inline-muse-thinking-body">
										{msg.thinking}
									</div>
								</details>
							{/if}

							<!-- svelte-ignore a11y-no-static-element-interactions -->
							<div
								class="inline-muse-assistant-body"
								on:mouseup={(e) =>
									checkMessageSubSelection(msg.id, e)}
								on:keyup={(e) =>
									checkMessageSubSelection(msg.id, e)}
							>
								{#if msg.content}
									{msg.content}
								{:else if msg.status === "streaming"}
									<span class="inline-muse-streaming-dot"
										>▍</span
									>
								{:else if msg.status === "aborted"}
									<span class="inline-muse-muted"
										>[{I18n.t("discussion.aborted")}]</span
									>
								{/if}
							</div>

							{#if msg.content.trim() && msg.status !== "streaming"}
								<div class="inline-muse-turn-actions">
									<button
										type="button"
										class="inline-muse-action-btn is-primary"
										title={I18n.t(
											"discussion.insertBelowHint",
										)}
										on:click={(e) =>
											applyMessage(msg, "insert", e)}
									>
										↵ {highlightedMessageId === msg.id &&
										highlightedSnippet
											? I18n.t("discussion.insertSnippet")
											: I18n.t("discussion.insertBelow")}
									</button>

									{#if canReplaceSelection}
										<button
											type="button"
											class="inline-muse-action-btn"
											title={I18n.t(
												"discussion.replaceHint",
											)}
											on:click={(e) =>
												applyMessage(msg, "replace", e)}
										>
											⇄ {highlightedMessageId ===
												msg.id && highlightedSnippet
												? I18n.t(
														"discussion.replaceWithSnippet",
													)
												: I18n.t(
														"discussion.replaceSelection",
													)}
										</button>
									{/if}

									<button
										type="button"
										class="inline-muse-action-btn"
										title={I18n.t(
											"discussion.insertAnnotationHint",
										)}
										on:click={(e) =>
											applyMessage(msg, "annotation", e)}
									>
										〔✍︎〕{I18n.t(
											"discussion.insertAnnotation",
										)}
									</button>

									<button
										type="button"
										class="inline-muse-action-btn"
										on:click={() => void copyMessage(msg)}
									>
										{copiedMessageId === msg.id
											? "✓ " + I18n.t("notices.copied")
											: I18n.t("discussion.copy")}
									</button>
								</div>
							{/if}
						</div>
					{/if}
				</div>
			{/each}
		</div>
	{/if}

	<!-- Input Row -->
	<div class="inline-muse-input-row">
		{#if pickerMode === "file" && !mentionRange}
			<input
				type="text"
				class="inline-muse-picker-search"
				placeholder={I18n.t("discussion.searchFilesPlaceholder")}
				bind:value={pickerQuery}
				on:input={() => refreshFileResults(pickerQuery)}
				on:keydown={handlePickerKeydown}
			/>
		{/if}

		<div class="inline-muse-composer">
			<textarea
				bind:this={textareaEl}
				class="inline-muse-textarea"
				rows="1"
				bind:value={inputText}
				placeholder={messages.length === 0
					? I18n.t("discussion.placeholderInitial")
					: I18n.t("discussion.placeholderFollowup")}
				on:input={handleTextareaInput}
				on:keydown={handleTextareaKeydown}
			></textarea>

			{#if isStreaming}
				<button
					type="button"
					class="inline-muse-send-btn is-stop"
					on:click={stopStreaming}
				>
					■ {I18n.t("discussion.stop")}
				</button>
			{:else}
				<button
					type="button"
					class="inline-muse-send-btn"
					disabled={!inputText.trim()}
					on:click={() => void sendCurrentInput()}
				>
					{I18n.t("discussion.send")}
				</button>
			{/if}
		</div>

		{#if pickerMode !== "none"}
			<div class="inline-muse-dropdown">
				{#if pickerMode === "file"}
					{#if fileResults.length === 0}
						<div class="local-gpt-dropdown-item local-gpt-dropdown-empty">
							{I18n.t("commands.actionPalette.noMatchingFiles")}
						</div>
					{:else}
						{#each fileResults as file, idx (file.path)}
							<!-- svelte-ignore a11y-click-events-have-key-events -->
							<!-- svelte-ignore a11y-no-static-element-interactions -->
							<div
								class="local-gpt-dropdown-item"
								class:local-gpt-selected={idx === pickerIndex}
								on:mousedown|preventDefault={() =>
									attachContextFile(file)}
							>
								<span class="local-gpt-file-name"
									>{file.basename}</span
								>
								<span class="local-gpt-file-path"
									>{file.path}</span
								>
							</div>
						{/each}
					{/if}
				{:else if pickerMode === "provider"}
					{#each providerResults as provider, idx (provider.id)}
						<!-- svelte-ignore a11y-click-events-have-key-events -->
						<!-- svelte-ignore a11y-no-static-element-interactions -->
						<div
							class="local-gpt-dropdown-item"
							class:local-gpt-selected={idx === pickerIndex}
							on:mousedown|preventDefault={() =>
								void chooseProvider(provider)}
						>
							<span class="local-gpt-provider-name"
								>{provider.providerName}</span
							>
							<span class="local-gpt-provider-model"
								>{provider.name}</span
							>
						</div>
					{/each}
				{:else if pickerMode === "model"}
					{#each modelResults as model, idx (model.id)}
						<!-- svelte-ignore a11y-click-events-have-key-events -->
						<!-- svelte-ignore a11y-no-static-element-interactions -->
						<div
							class="local-gpt-dropdown-item"
							class:local-gpt-selected={idx === pickerIndex}
							on:mousedown|preventDefault={() =>
								void chooseModel(model)}
						>
							<span class="local-gpt-provider-name"
								>{model.name}</span
							>
						</div>
					{/each}
				{/if}
			</div>
		{/if}
	</div>
</div>
