import type {
	IAIProvider,
	IAIProvidersExecuteParams,
	IChatMessage,
} from "./aiClient";

export interface CliStreamAccumulator {
	thinking: string;
	answer: string;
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

function getNodeRequire(): NodeRequire | null {
	if (typeof require === "function") return require;
	const winReq = (globalThis as { require?: NodeRequire }).require;
	return typeof winReq === "function" ? winReq : null;
}

function loadDesktopModules() {
	const req = getNodeRequire();
	if (!req) {
		throw new Error(
			"Headless CLI subscription providers require Obsidian Desktop.",
		);
	}
	return {
		cp: req("child_process") as typeof import("child_process"),
		fs: req("fs") as typeof import("fs"),
		os: req("os") as typeof import("os"),
		path: req("path") as typeof import("path"),
	};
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

export function formatConversationForClaudeStdin(
	turns: { role: string; text: string }[],
): string {
	if (turns.length === 0) return "";
	if (turns.length === 1) return turns[0].text;
	const historyTurns = turns.slice(0, -1);
	const latest = turns[turns.length - 1];
	const historyXml = historyTurns
		.map((t) => `<turn role="${t.role}">\n${t.text}\n</turn>`)
		.join("\n");
	return `<conversation_history>\n${historyXml}\n</conversation_history>\n\nContinue the conversation above and respond directly to the user's latest message below:\n\n${latest.text}`;
}

export function formatPromptForAgyPrint(messages: IChatMessage[]): string {
	const { systemText, turns } = splitSystemAndTurns(messages);
	const sections: string[] = [
		"Respond directly in plain text/Markdown only. Do not invoke any workspace, file, browser, or terminal tools.",
	];
	if (systemText) {
		sections.push(
			`<system_instructions>\n${systemText}\n</system_instructions>`,
		);
	}
	const body = formatConversationForClaudeStdin(turns);
	if (body) {
		sections.push(body);
	}
	return sections.join("\n\n");
}

export function parseAgyStreamLine(
	line: string,
	acc: CliStreamAccumulator,
): { updated: boolean; error?: string } {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return { updated: false };
	try {
		const obj = JSON.parse(trimmed);
		return applyAgyEventObject(obj, acc);
	} catch {
		return { updated: false };
	}
}

function applyAgyEventObject(
	obj: any,
	acc: CliStreamAccumulator,
): { updated: boolean; error?: string } {
	if (obj?.event === "step_update") {
		return applyAgyStepUpdate(obj.step_update, acc);
	}
	if (obj?.event === "result") {
		const res = obj.result;
		if (res?.status && res.status !== "SUCCESS" && !acc.answer) {
			return { updated: false, error: res.error || String(res.status) };
		}
		if (!acc.answer && typeof res?.response === "string" && res.response) {
			acc.answer = res.response;
			return { updated: true };
		}
	}
	return { updated: false };
}

function applyAgyStepUpdate(
	step: any,
	acc: CliStreamAccumulator,
): { updated: boolean } {
	if (!step) return { updated: false };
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

export function parseClaudeStreamLine(
	line: string,
	acc: CliStreamAccumulator,
): { updated: boolean; error?: string } {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return { updated: false };
	try {
		const obj = JSON.parse(trimmed);
		return applyClaudeEventObject(obj, acc);
	} catch {
		return { updated: false };
	}
}

function applyClaudeStreamDelta(
	delta: any,
	acc: CliStreamAccumulator,
): { updated: boolean } {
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
): { updated: boolean; error?: string } {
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
): { updated: boolean; error?: string } {
	if (obj?.type === "stream_event") {
		return applyClaudeStreamDelta(obj.event?.delta, acc);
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

export async function executeAntigravityCli(
	provider: IAIProvider,
	model: string,
	messages: IChatMessage[],
	params: IAIProvidersExecuteParams,
): Promise<string> {
	const { cp, fs, os, path } = loadDesktopModules();
	const binary = resolveCliBinary(provider.url, "agy", fs, os, path);
	const cwd = ensureNeutralWorkDir(fs, os, path);
	const prompt = formatPromptForAgyPrint(messages);

	const args = [
		"--output-format=stream-json",
		"--disable-slash-commands",
		"--mode=plan",
	];
	if (model && model !== "default") {
		args.push(`--model=${model}`);
	}
	if (params.reasoningMode) {
		args.push(`--effort=${params.reasoningMode}`);
	}
	args.push(`--print=${prompt}`);

	const acc: CliStreamAccumulator = { thinking: "", answer: "" };
	let streamError: string | undefined;

	const { exitCode, stderr } = await runNdjsonProcess(cp, {
		binary,
		args,
		cwd,
		env: buildCleanCliEnv(os, path),
		abortController: params.abortController,
		onLine: (line) => {
			const res = parseAgyStreamLine(line, acc);
			if (res.error) streamError = res.error;
			if (res.updated) {
				params.onProgress?.("", formatCliAccumulated(acc));
			}
		},
	});

	if (params.abortController?.signal.aborted) {
		return formatCliAccumulated(acc);
	}
	if (streamError) {
		throw new Error(streamError);
	}
	if (exitCode !== 0 && !acc.answer.trim()) {
		throw new Error(
			stderr.trim().slice(0, 280) ||
				`agy exited with code ${String(exitCode)}`,
		);
	}
	return formatCliAccumulated(acc).trimEnd();
}

function buildClaudeCliArgs(
	model: string,
	reasoningMode: string | undefined,
	systemText: string,
): string[] {
	const args = [
		"-p",
		"--output-format",
		"stream-json",
		"--verbose",
		"--include-partial-messages",
		"--no-session-persistence",
		"--tools",
		"",
		"--disable-slash-commands",
		"--safe-mode",
	];
	if (model && model !== "default") {
		args.push("--model", model);
	}
	if (reasoningMode) {
		args.push("--effort", reasoningMode);
	}
	if (systemText) {
		args.push("--system-prompt", systemText);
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
	const cwd = ensureNeutralWorkDir(fs, os, path);
	const { systemText, turns } = splitSystemAndTurns(messages);
	const stdinText = formatConversationForClaudeStdin(turns);
	const args = buildClaudeCliArgs(model, params.reasoningMode, systemText);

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
			const res = parseClaudeStreamLine(line, acc);
			if (res.error) streamError = res.error;
			if (res.updated) {
				params.onProgress?.("", formatCliAccumulated(acc));
			}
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
