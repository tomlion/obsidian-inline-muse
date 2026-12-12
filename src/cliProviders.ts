import type {
	IAIProvider,
	IAIProvidersExecuteParams,
	IChatMessage,
	IVaultToolActivity,
	VaultAccessMode,
} from "./aiClient";

export interface CliStreamAccumulator {
	thinking: string;
	answer: string;
}

export interface CliLineParseResult {
	updated: boolean;
	error?: string;
	sessionId?: string;
	toolActivities?: IVaultToolActivity[];
}

const CLAUDE_SUBSCRIPTION_MODELS = [
	"default",
	"sonnet",
	"opus",
	"haiku",
	"claude-sonnet-4-5",
	"claude-opus-4-5",
];

const AGY_FALLBACK_MODELS = [
	"default",
	"gemini-4-carbon-medium",
	"gemini-4-carbon-high",
	"gemini-4-neon-medium",
	"gemini-4-neon-high",
	"claude-sonnet-5-5-medium",
	"claude-opus-5-5-high",
];

/**
 * Single static system protocol shared across BOTH read and write vault modes.
 * Keeping this prefix byte-for-byte identical preserves LLM prompt caching when
 * switching between read-only research and direct-edit mid-session; per-turn
 * permission changes are appended only to the tail of the newest user message.
 */
const VAULT_UNIFIED_PROTOCOL =
	"Obsidian vault assistant mode: you are inside the user's Obsidian vault. Before answering, drafting, or editing, read and search relevant notes (characters, worldbuilding, outlines, style rules, prior chapters) and respect any vault rules about archived/draft folders. Clearly distinguish confirmed vault facts from blank/unwritten details—when something is undefined, state what you checked and offer 2-3 options instead of silently inventing canon. Each user turn ends with a `[Turn mode: ...]` tag specifying whether this turn is READ-ONLY (never write, edit, create, or delete files on disk; output prose for the user to insert via UI, omitting file:// links in story prose) or DIRECT-EDIT (you may directly edit/write Markdown files on disk for batch updates or backlink fixes, then concisely summarize every modified file). Never delete files unless explicitly asked.";

const PLAIN_CHAT_PREAMBLE =
	"Respond directly in plain text/Markdown only. Do not invoke any workspace, file, browser, or terminal tools.";

const TURN_MODE_READ_TAG =
	"[Turn mode: read-only vault research — do not edit, write, or create any files on disk]";

const TURN_MODE_WRITE_TAG =
	"[Turn mode: direct vault edit enabled — you may directly edit/write vault Markdown files, then list every modified file]";

const AGY_READ_TOOLS = new Set(["read_file", "view_file"]);
const AGY_WRITE_TOOLS = new Set([
	"edit_file",
	"write_file",
	"write_to_file",
	"replace_file_content",
	"multi_replace_file_content",
	"sed_file",
]);

function getNodeRequire(): NodeRequire | null {
	if (typeof require === "function") return require;
	const winReq = (globalThis as { require?: NodeRequire }).require;
	return typeof winReq === "function" ? winReq : null;
}

function loadDesktopModules() {
	const req = getNodeRequire();
	const cp = req?.("child_process") as
		| typeof import("child_process")
		| undefined;
	const fs = req?.("fs") as typeof import("fs") | undefined;
	const os = req?.("os") as typeof import("os") | undefined;
	const path = req?.("path") as typeof import("path") | undefined;
	if (!cp?.spawn || !fs?.existsSync || !os?.homedir || !path?.join) {
		throw new Error(
			"Mobile Obsidian cannot run local CLI directly. Configure Remote Bridge (Tailscale HTTPS URL & Token) in Settings → Inline Muse → Remote Bridge.",
		);
	}
	return { cp, fs, os, path };
}

function buildAugmentedPath(
	osMod: typeof import("os"),
	pathMod: typeof import("path"),
): string {
	const home = osMod.homedir();
	const extraDirs = [
		pathMod.join(home, ".local", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		pathMod.join(home, ".npm-global", "bin"),
		pathMod.join(home, "bin"),
	];
	const current = process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin";
	return [...extraDirs, current].join(pathMod.delimiter);
}

function resolveCliBinary(
	customCommand: string | undefined,
	defaultBin: string,
	fsMod: typeof import("fs"),
	osMod: typeof import("os"),
	pathMod: typeof import("path"),
): string {
	const trimmed = customCommand?.trim();
	if (trimmed && trimmed !== defaultBin) {
		return trimmed.startsWith("~/")
			? pathMod.join(osMod.homedir(), trimmed.slice(2))
			: trimmed;
	}
	const home = osMod.homedir();
	const candidates = [
		pathMod.join(home, ".local", "bin", defaultBin),
		pathMod.join("/opt/homebrew/bin", defaultBin),
		pathMod.join("/usr/local/bin", defaultBin),
	];
	for (const candidate of candidates) {
		if (fsMod.existsSync(candidate)) {
			return candidate;
		}
	}
	return defaultBin;
}

function ensureNeutralWorkDir(
	fsMod: typeof import("fs"),
	osMod: typeof import("os"),
	pathMod: typeof import("path"),
): string {
	const dir = pathMod.join(osMod.tmpdir(), "inline-muse-headless");
	if (!fsMod.existsSync(dir)) {
		fsMod.mkdirSync(dir, { recursive: true });
	}
	return dir;
}

function resolveWorkDir(
	vaultAccess: IAIProvidersExecuteParams["vaultAccess"],
	fsMod: typeof import("fs"),
	osMod: typeof import("os"),
	pathMod: typeof import("path"),
): { cwd: string; mode: VaultAccessMode } {
	const trimmed = vaultAccess?.rootPath?.trim();
	if (trimmed && fsMod.existsSync(trimmed)) {
		return {
			cwd: trimmed,
			mode: vaultAccess?.mode === "write" ? "write" : "read",
		};
	}
	return { cwd: ensureNeutralWorkDir(fsMod, osMod, pathMod), mode: "off" };
}

export function normalizeVaultRelativePath(
	rawPath: string,
	vaultRoot?: string,
): string {
	const cleaned = rawPath.trim().replace(/\\/g, "/");
	if (!cleaned || !vaultRoot) return cleaned;
	const rootNorm = vaultRoot.trim().replace(/\\/g, "/").replace(/\/+$/, "");
	const candidates = [rootNorm];
	if (rootNorm.startsWith("/tmp/")) {
		candidates.push(`/private${rootNorm}`);
	} else if (rootNorm.startsWith("/private/tmp/")) {
		candidates.push(rootNorm.slice("/private".length));
	}
	for (const prefix of candidates) {
		if (cleaned === prefix) return ".";
		if (cleaned.startsWith(`${prefix}/`)) {
			return cleaned.slice(prefix.length + 1);
		}
	}
	return cleaned;
}

export function formatCliAccumulated(acc: CliStreamAccumulator): string {
	if (!acc.thinking) return acc.answer;
	if (!acc.answer) return `<think>${acc.thinking}`;
	return `<think>${acc.thinking}</think>\n\n${acc.answer}`;
}

function extractTextFromMessage(msg: IChatMessage): string {
	if (typeof msg.content === "string") return msg.content;
	if (!Array.isArray(msg.content)) return "";
	return msg.content
		.filter((part) => part.type === "text")
		.map((part) => (part as { type: "text"; text: string }).text)
		.join("\n");
}

function splitSystemAndTurns(messages: IChatMessage[]): {
	systemText: string;
	turns: { role: string; text: string }[];
} {
	const systemParts: string[] = [];
	const turns: { role: string; text: string }[] = [];
	for (const msg of messages) {
		const text = extractTextFromMessage(msg).trim();
		if (!text) continue;
		if (msg.role === "system" || msg.role === "developer") {
			systemParts.push(text);
		} else {
			turns.push({ role: msg.role, text });
		}
	}
	return { systemText: systemParts.join("\n\n"), turns };
}

export function formatTurnModeSuffix(mode: VaultAccessMode): string {
	if (mode === "write") return TURN_MODE_WRITE_TAG;
	if (mode === "read") return TURN_MODE_READ_TAG;
	return "";
}

function appendTurnModeTag(text: string, mode: VaultAccessMode): string {
	const tag = formatTurnModeSuffix(mode);
	if (!tag) return text;
	return text ? `${text}\n\n${tag}` : tag;
}

export function formatConversationForClaudeStdin(
	turns: { role: string; text: string }[],
	mode: VaultAccessMode = "off",
	isResuming = false,
): string {
	if (turns.length === 0) return "";
	if (isResuming || turns.length === 1) {
		return appendTurnModeTag(turns[turns.length - 1].text, mode);
	}
	const historyTurns = turns.slice(0, -1);
	const latest = turns[turns.length - 1];
	const historyXml = historyTurns
		.map((t) => `<turn role="${t.role}">\n${t.text}\n</turn>`)
		.join("\n");
	const combined = `<conversation_history>\n${historyXml}\n</conversation_history>\n\nContinue the conversation above and respond directly to the user's latest message below:\n\n${latest.text}`;
	return appendTurnModeTag(combined, mode);
}

export function formatPromptForAgyPrint(
	messages: IChatMessage[],
	mode: VaultAccessMode = "off",
	isResuming = false,
): string {
	const { systemText, turns } = splitSystemAndTurns(messages);
	if (isResuming) {
		const latest = turns[turns.length - 1]?.text ?? "";
		return appendTurnModeTag(latest, mode);
	}
	const sections: string[] = [
		mode === "off" ? PLAIN_CHAT_PREAMBLE : VAULT_UNIFIED_PROTOCOL,
	];
	if (systemText) {
		sections.push(
			`<system_instructions>\n${systemText}\n</system_instructions>`,
		);
	}
	const body = formatConversationForClaudeStdin(turns, mode, false);
	if (body) {
		sections.push(body);
	}
	return sections.join("\n\n");
}

function firstNonEmptyString(values: unknown[]): string {
	for (const v of values) {
		if (typeof v === "string" && v.trim()) {
			return v.trim();
		}
	}
	return "";
}

function classifyAgyTool(name: string): "read" | "write" | "search" {
	if (AGY_WRITE_TOOLS.has(name)) return "write";
	if (AGY_READ_TOOLS.has(name)) return "read";
	return "search";
}

function extractAgyToolActivity(
	step: any,
	vaultRoot?: string,
): IVaultToolActivity | undefined {
	if (step?.step_type !== "tool" || step.state !== "ACTIVE") {
		return undefined;
	}
	const name = firstNonEmptyString([step.tool_name, step.tool_info?.name]);
	if (!name) return undefined;
	const p = step.tool_info?.parameters || {};
	const kind = classifyAgyTool(name);
	const raw =
		kind === "search"
			? firstNonEmptyString([
					p.Query,
					p.query,
					p.Pattern,
					p.DirectoryPath,
					p.SearchPath,
				])
			: firstNonEmptyString([
					p.Path,
					p.TargetFile,
					p.path,
					p.AbsolutePath,
				]);
	if (!raw) return undefined;
	return {
		tool: name,
		target: normalizeVaultRelativePath(raw, vaultRoot),
		kind,
	};
}

export function parseAgyStreamLine(
	line: string,
	acc: CliStreamAccumulator,
	vaultRoot?: string,
): CliLineParseResult {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return { updated: false };
	try {
		const obj = JSON.parse(trimmed);
		return applyAgyEventObject(obj, acc, vaultRoot);
	} catch {
		return { updated: false };
	}
}

function applyAgyResultEvent(
	res: any,
	acc: CliStreamAccumulator,
): CliLineParseResult {
	if (res?.status && res.status !== "SUCCESS" && !acc.answer) {
		return { updated: false, error: res.error || String(res.status) };
	}
	if (!acc.answer && typeof res?.response === "string" && res.response) {
		acc.answer = res.response;
		return { updated: true };
	}
	return { updated: false };
}

function applyAgyEventObject(
	obj: any,
	acc: CliStreamAccumulator,
	vaultRoot?: string,
): CliLineParseResult {
	if (obj?.event === "init" && typeof obj.conversation_id === "string") {
		return obj.conversation_id
			? { updated: false, sessionId: obj.conversation_id }
			: { updated: false };
	}
	if (obj?.event === "step_update") {
		return applyAgyStepUpdate(obj.step_update, acc, vaultRoot);
	}
	if (obj?.event === "result") {
		return applyAgyResultEvent(obj.result, acc);
	}
	return { updated: false };
}

function applyAgyStepUpdate(
	step: any,
	acc: CliStreamAccumulator,
	vaultRoot?: string,
): CliLineParseResult {
	if (!step) return { updated: false };
	const activity = extractAgyToolActivity(step, vaultRoot);
	if (activity) {
		return { updated: false, toolActivities: [activity] };
	}
	if (typeof step.thought_delta === "string" && step.thought_delta) {
		acc.thinking += step.thought_delta;
		return { updated: true };
	}
	if (
		step.step_type === "agent_response" &&
		typeof step.text_delta === "string" &&
		step.text_delta
	) {
		acc.answer += step.text_delta;
		return { updated: true };
	}
	return { updated: false };
}

function classifyClaudeTool(name: string): "read" | "write" | "search" | null {
	if (name === "Read") return "read";
	if (name === "Edit" || name === "Write") return "write";
	if (name === "Grep" || name === "Glob") return "search";
	return null;
}

function extractClaudeToolUseBlock(
	block: any,
	vaultRoot?: string,
): IVaultToolActivity | undefined {
	if (block?.type !== "tool_use" || typeof block.name !== "string") {
		return undefined;
	}
	const kind = classifyClaudeTool(block.name);
	if (!kind) return undefined;
	const input = block.input || {};
	const raw =
		kind === "search"
			? firstNonEmptyString([input.pattern, input.path])
			: firstNonEmptyString([input.file_path]);
	if (!raw) return undefined;
	return {
		tool: block.name,
		target: normalizeVaultRelativePath(raw, vaultRoot),
		kind,
	};
}

function extractClaudeToolActivities(
	obj: any,
	vaultRoot?: string,
): IVaultToolActivity[] {
	const content = obj?.message?.content;
	if (!Array.isArray(content)) return [];
	const activities: IVaultToolActivity[] = [];
	for (const block of content) {
		const item = extractClaudeToolUseBlock(block, vaultRoot);
		if (item) activities.push(item);
	}
	return activities;
}

export function parseClaudeStreamLine(
	line: string,
	acc: CliStreamAccumulator,
	vaultRoot?: string,
): CliLineParseResult {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return { updated: false };
	try {
		const obj = JSON.parse(trimmed);
		return applyClaudeEventObject(obj, acc, vaultRoot);
	} catch {
		return { updated: false };
	}
}

function applyClaudeStreamDelta(
	delta: any,
	acc: CliStreamAccumulator,
): CliLineParseResult {
	if (delta?.type === "thinking_delta" && delta.thinking) {
		acc.thinking += delta.thinking;
		return { updated: true };
	}
	if (delta?.type === "text_delta" && delta.text) {
		acc.answer += delta.text;
		return { updated: true };
	}
	return { updated: false };
}

function applyClaudeResultEvent(
	obj: any,
	acc: CliStreamAccumulator,
): CliLineParseResult {
	if (obj.is_error) {
		return {
			updated: false,
			error: String(obj.result || "Claude CLI execution failed"),
		};
	}
	if (!acc.answer && typeof obj.result === "string" && obj.result) {
		acc.answer = obj.result;
		return { updated: true };
	}
	return { updated: false };
}

function applyClaudeEventObject(
	obj: any,
	acc: CliStreamAccumulator,
	vaultRoot?: string,
): CliLineParseResult {
	if (
		obj?.type === "system" &&
		obj.subtype === "init" &&
		typeof obj.session_id === "string" &&
		obj.session_id
	) {
		return { updated: false, sessionId: obj.session_id };
	}
	if (obj?.type === "stream_event") {
		return applyClaudeStreamDelta(obj.event?.delta, acc);
	}
	if (obj?.type === "assistant") {
		const activities = extractClaudeToolActivities(obj, vaultRoot);
		if (activities.length > 0) {
			return { updated: false, toolActivities: activities };
		}
	}
	if (obj?.type === "result") {
		return applyClaudeResultEvent(obj, acc);
	}
	return { updated: false };
}

const ANSI_ESCAPE_REGEX = new RegExp(
	`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`,
	"g",
);

export function parseAgyModelsOutput(stdout: string): string[] {
	// Strip ANSI escape codes and carriage-return spinner frames
	const noAnsi = stdout.replace(ANSI_ESCAPE_REGEX, "");
	const ids: string[] = ["default"];
	for (const rawLine of noAnsi.split(/\r?\n/)) {
		const segments = rawLine.split("\r");
		const cleanLine = (segments[segments.length - 1] || "").trim();
		const match = cleanLine.match(
			/^([a-z0-9][a-z0-9._-]+)(?:\t|\s{2,})\S/i,
		);
		if (match && !ids.includes(match[1])) {
			ids.push(match[1]);
		}
	}
	return ids.length > 1 ? ids : AGY_FALLBACK_MODELS;
}

interface SpawnNdjsonOptions {
	binary: string;
	args: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	stdinText?: string;
	abortController?: AbortController;
	onLine: (line: string) => void;
}

function runNdjsonProcess(
	cp: typeof import("child_process"),
	options: SpawnNdjsonOptions,
): Promise<{ exitCode: number | null; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = cp.spawn(options.binary, options.args, {
			cwd: options.cwd,
			env: options.env,
			stdio: ["pipe", "pipe", "pipe"],
		});

		let stdoutBuffer = "";
		let stderrText = "";

		const onAbort = () => {
			child.kill("SIGTERM");
		};
		options.abortController?.signal.addEventListener("abort", onAbort, {
			once: true,
		});

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdoutBuffer += chunk;
			const lines = stdoutBuffer.split(/\r?\n/);
			stdoutBuffer = lines.pop() ?? "";
			for (const line of lines) {
				if (line.trim()) options.onLine(line);
			}
		});

		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderrText += chunk;
		});

		child.on("error", (err) => {
			options.abortController?.signal.removeEventListener(
				"abort",
				onAbort,
			);
			reject(err);
		});

		child.on("close", (code) => {
			options.abortController?.signal.removeEventListener(
				"abort",
				onAbort,
			);
			if (stdoutBuffer.trim()) {
				options.onLine(stdoutBuffer);
			}
			resolve({ exitCode: code, stderr: stderrText });
		});

		if (options.stdinText !== undefined) {
			child.stdin.write(options.stdinText);
		}
		child.stdin.end();
	});
}

function buildCleanCliEnv(
	osMod: typeof import("os"),
	pathMod: typeof import("path"),
	extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: buildAugmentedPath(osMod, pathMod),
		...extraEnv,
	};
	delete env.CLAUDECODE;
	delete env.CLAUDE_CODE_ENTRYPOINT;
	return env;
}

export function buildAgyCliArgs(
	model: string,
	prompt: string,
	mode: VaultAccessMode,
	resumeId?: string,
): string[] {
	const args = ["--output-format=stream-json"];
	if (resumeId) {
		args.push(`--conversation=${resumeId}`);
	}
	if (mode === "write") {
		args.push("--mode=accept-edits", "--sandbox");
	} else if (mode === "read") {
		args.push("--mode=plan", "--sandbox");
	} else {
		args.push("--disable-slash-commands", "--mode=plan");
	}
	if (model && model !== "default") {
		args.push(`--model=${model}`);
	}
	args.push(`--print=${prompt}`);
	return args;
}

function emitParsedLineCallbacks(
	res: CliLineParseResult,
	acc: CliStreamAccumulator,
	params: IAIProvidersExecuteParams,
	onError: (err: string) => void,
) {
	if (res.sessionId) {
		params.cliSession?.onSessionId?.(res.sessionId);
	}
	if (res.error) onError(res.error);
	if (res.toolActivities?.length) {
		for (const activity of res.toolActivities) {
			params.onToolActivity?.(activity);
		}
	}
	if (res.updated) {
		params.onProgress?.("", formatCliAccumulated(acc));
	}
}

export async function executeAntigravityCli(
	provider: IAIProvider,
	model: string,
	messages: IChatMessage[],
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const { cp, fs, os, path } = loadDesktopModules();
	const binary = resolveCliBinary(provider.url, "agy", fs, os, path);
	const { cwd, mode } = resolveWorkDir(params.vaultAccess, fs, os, path);
	const resumeId = mode === "off" ? undefined : params.cliSession?.resumeId;
	const prompt = formatPromptForAgyPrint(messages, mode, Boolean(resumeId));
	const args = buildAgyCliArgs(model, prompt, mode, resumeId);

	const acc: CliStreamAccumulator = { thinking: "", answer: "" };
	let streamError: string | undefined;

	const { exitCode, stderr } = await runNdjsonProcess(cp, {
		binary,
		args,
		cwd,
		env: buildCleanCliEnv(os, path),
		abortController: params.abortController,
		onLine: (line) => {
			const res = parseAgyStreamLine(
				line,
				acc,
				mode === "off" ? undefined : cwd,
			);
			emitParsedLineCallbacks(res, acc, params, (err) => {
				streamError = err;
			});
		},
	});

	return finalizeCliResult(
		acc,
		streamError,
		exitCode,
		stderr,
		"agy",
		params.abortController,
	);
}

function appendClaudeModeArgs(
	args: string[],
	mode: VaultAccessMode,
	resumeId?: string,
) {
	if (mode === "off") {
		args.push("--no-session-persistence", "--tools", "", "--safe-mode");
		return;
	}
	if (resumeId) {
		args.push("--resume", resumeId);
	}
	// Keep `--tools` schema constant across read & write so Anthropic's prefix
	// cache stays intact; enforce read vs write via harness permission flags.
	args.push(
		"--restricted",
		"--tools",
		"Read,Glob,Grep,Edit,Write",
		"--permission-mode",
		mode === "write" ? "acceptEdits" : "plan",
		"--allowedTools",
		mode === "write" ? "Read,Glob,Grep,Edit,Write" : "Read,Glob,Grep",
	);
}

export function buildClaudeCliArgs(
	model: string,
	systemText: string,
	mode: VaultAccessMode = "off",
	resumeId?: string,
): string[] {
	const args = [
		"-p",
		"--output-format",
		"stream-json",
		"--verbose",
		"--include-partial-messages",
		"--disable-slash-commands",
	];
	appendClaudeModeArgs(args, mode, resumeId);
	if (model && model !== "default") {
		args.push("--model", model);
	}
	const effectiveSystem =
		mode === "off"
			? systemText
			: [VAULT_UNIFIED_PROTOCOL, systemText].filter(Boolean).join("\n\n");
	if (effectiveSystem) {
		args.push("--system-prompt", effectiveSystem);
	}
	return args;
}

export async function executeClaudeCli(
	provider: IAIProvider,
	model: string,
	messages: IChatMessage[],
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const { cp, fs, os, path } = loadDesktopModules();
	const binary = resolveCliBinary(provider.url, "claude", fs, os, path);
	const { cwd, mode } = resolveWorkDir(params.vaultAccess, fs, os, path);
	const resumeId = mode === "off" ? undefined : params.cliSession?.resumeId;
	const { systemText, turns } = splitSystemAndTurns(messages);
	const stdinText = formatConversationForClaudeStdin(
		turns,
		mode,
		Boolean(resumeId),
	);
	const args = buildClaudeCliArgs(model, systemText, mode, resumeId);

	const oauthToken = provider.apiKey?.trim();
	const env = buildCleanCliEnv(
		os,
		path,
		oauthToken ? { CLAUDE_CODE_OAUTH_TOKEN: oauthToken } : undefined,
	);
	if (!oauthToken) {
		delete env.ANTHROPIC_API_KEY;
	}

	const acc: CliStreamAccumulator = { thinking: "", answer: "" };
	let streamError: string | undefined;

	const { exitCode, stderr } = await runNdjsonProcess(cp, {
		binary,
		args,
		cwd,
		env,
		stdinText,
		abortController: params.abortController,
		onLine: (line) => {
			const res = parseClaudeStreamLine(
				line,
				acc,
				mode === "off" ? undefined : cwd,
			);
			emitParsedLineCallbacks(res, acc, params, (err) => {
				streamError = err;
			});
		},
	});

	return finalizeCliResult(
		acc,
		streamError,
		exitCode,
		stderr,
		"claude",
		params.abortController,
	);
}

function finalizeCliResult(
	acc: CliStreamAccumulator,
	streamError: string | undefined,
	exitCode: number | null,
	stderr: string,
	binLabel: string,
	abortController?: AbortController,
): string {
	if (abortController?.signal.aborted) {
		return formatCliAccumulated(acc);
	}
	if (streamError) {
		throw new Error(streamError);
	}
	if (exitCode !== 0 && !acc.answer.trim()) {
		throw new Error(
			stderr.trim().slice(0, 280) ||
				`${binLabel} exited with code ${String(exitCode)}`,
		);
	}
	return formatCliAccumulated(acc).trimEnd();
}

export async function fetchAntigravityCliModels(
	provider: IAIProvider,
): Promise<string[]> {
	try {
		const { cp, fs, os, path } = loadDesktopModules();
		const binary = resolveCliBinary(provider.url, "agy", fs, os, path);
		const cwd = ensureNeutralWorkDir(fs, os, path);
		let stdout = "";
		await runNdjsonProcess(cp, {
			binary,
			args: ["models"],
			cwd,
			env: buildCleanCliEnv(os, path),
			onLine: (line) => {
				stdout += line + "\n";
			},
		});
		return parseAgyModelsOutput(stdout);
	} catch {
		return AGY_FALLBACK_MODELS;
	}
}

export function getClaudeCliModels(): string[] {
	return [...CLAUDE_SUBSCRIPTION_MODELS];
}
