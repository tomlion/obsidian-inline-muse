#!/usr/bin/env node
/**
 * Inline Muse Bridge — zero-dependency local HTTP/SSE bridge for Obsidian Mobile.
 * Runs on 127.0.0.1 (exposed privately via Tailscale Serve HTTPS) and forwards
 * requests to local headless `agy` and `claude` subscription CLIs with full
 * vault research/edit, tool activity streaming, and cache-preserving session resume.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import cp from "node:child_process";

const DEFAULT_PORT = 8787;
const DEFAULT_HOST = "127.0.0.1";
const CONFIG_PATH =
	process.env.INLINE_MUSE_BRIDGE_CONFIG ||
	path.join(os.homedir(), ".config", "inline-muse-bridge", "config.json");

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

const ANSI_ESCAPE_REGEX = new RegExp(
	`${String.fromCharCode(27)}\\[[0-9;]*[a-zA-Z]`,
	"g",
);

function loadConfig() {
	let fileCfg = {};
	if (fs.existsSync(CONFIG_PATH)) {
		fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
	}
	const vaults =
		fileCfg.vaults && typeof fileCfg.vaults === "object"
			? fileCfg.vaults
			: {};
	const defaultVault =
		process.env.INLINE_MUSE_DEFAULT_VAULT ||
		fileCfg.defaultVault ||
		Object.values(vaults)[0] ||
		"";
	return {
		host: process.env.INLINE_MUSE_BRIDGE_HOST || fileCfg.host || DEFAULT_HOST,
		port: Number(
			process.env.INLINE_MUSE_BRIDGE_PORT || fileCfg.port || DEFAULT_PORT,
		),
		token: String(
			process.env.INLINE_MUSE_BRIDGE_TOKEN || fileCfg.token || "",
		).trim(),
		agyBin: fileCfg.agyBin || "agy",
		claudeBin: fileCfg.claudeBin || "claude",
		vaults,
		defaultVault,
	};
}

function buildAugmentedPath() {
	const home = os.homedir();
	const extraDirs = [
		path.join(home, ".local", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		path.join(home, ".npm-global", "bin"),
		path.join(home, "bin"),
	];
	const current = process.env.PATH || "/usr/bin:/bin:/usr/sbin:/sbin";
	return [...extraDirs, current].join(path.delimiter);
}

function resolveCliBinary(customCmd, defaultBin) {
	const trimmed = String(customCmd || "").trim();
	if (trimmed && trimmed !== defaultBin) {
		return trimmed.startsWith("~/")
			? path.join(os.homedir(), trimmed.slice(2))
			: trimmed;
	}
	const home = os.homedir();
	for (const candidate of [
		path.join(home, ".local", "bin", defaultBin),
		path.join("/opt/homebrew/bin", defaultBin),
		path.join("/usr/local/bin", defaultBin),
	]) {
		if (fs.existsSync(candidate)) return candidate;
	}
	return defaultBin;
}

function buildCleanCliEnv() {
	const env = {
		...process.env,
		PATH: buildAugmentedPath(),
	};
	delete env.CLAUDECODE;
	delete env.CLAUDE_CODE_ENTRYPOINT;
	delete env.ANTHROPIC_API_KEY;
	return env;
}

function ensureNeutralWorkDir() {
	const dir = path.join(os.tmpdir(), "inline-muse-headless");
	if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function resolveVaultDir(config, vaultName, vaultMode) {
	if (vaultMode !== "read" && vaultMode !== "write") {
		return { cwd: ensureNeutralWorkDir(), mode: "off" };
	}
	const key = String(vaultName || "").trim();
	let candidate = "";
	if (key && config.vaults[key]) {
		candidate = config.vaults[key];
	} else if (key) {
		const lower = key.toLowerCase();
		for (const [name, dir] of Object.entries(config.vaults)) {
			if (name.toLowerCase() === lower) {
				candidate = dir;
				break;
			}
		}
	}
	if (!candidate) {
		candidate = config.defaultVault || "";
	}
	if (candidate && fs.existsSync(candidate)) {
		return { cwd: candidate, mode: vaultMode };
	}
	return { cwd: ensureNeutralWorkDir(), mode: "off" };
}

function normalizeVaultRelativePath(rawPath, vaultRoot) {
	const cleaned = String(rawPath || "")
		.trim()
		.replace(/\\/g, "/");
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

function formatCliAccumulated(acc) {
	if (!acc.thinking) return acc.answer;
	if (!acc.answer) return `<think>${acc.thinking}`;
	return `<think>${acc.thinking}</think>\n\n${acc.answer}`;
}

function extractTextFromMessage(msg) {
	if (typeof msg?.content === "string") return msg.content;
	if (!Array.isArray(msg?.content)) return "";
	return msg.content
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

function splitSystemAndTurns(messages) {
	const systemParts = [];
	const turns = [];
	for (const msg of messages || []) {
		const text = extractTextFromMessage(msg).trim();
		if (!text) continue;
		if (msg.role === "system" || msg.role === "developer") {
			systemParts.push(text);
		} else {
			turns.push({ role: msg.role || "user", text });
		}
	}
	return { systemText: systemParts.join("\n\n"), turns };
}

function formatTurnModeSuffix(mode) {
	if (mode === "write") return TURN_MODE_WRITE_TAG;
	if (mode === "read") return TURN_MODE_READ_TAG;
	return "";
}

function appendTurnModeTag(text, mode) {
	const tag = formatTurnModeSuffix(mode);
	if (!tag) return text;
	return text ? `${text}\n\n${tag}` : tag;
}

function formatConversationForClaudeStdin(turns, mode, isResuming) {
	if (!turns.length) return "";
	if (isResuming || turns.length === 1) {
		return appendTurnModeTag(turns[turns.length - 1].text, mode);
	}
	const historyXml = turns
		.slice(0, -1)
		.map((t) => `<turn role="${t.role}">\n${t.text}\n</turn>`)
		.join("\n");
	const latest = turns[turns.length - 1];
	const combined = `<conversation_history>\n${historyXml}\n</conversation_history>\n\nContinue the conversation above and respond directly to the user's latest message below:\n\n${latest.text}`;
	return appendTurnModeTag(combined, mode);
}

function formatPromptForAgyPrint(messages, mode, isResuming) {
	const { systemText, turns } = splitSystemAndTurns(messages);
	if (isResuming) {
		const latest = turns[turns.length - 1]?.text ?? "";
		return appendTurnModeTag(latest, mode);
	}
	const sections = [
		mode === "off" ? PLAIN_CHAT_PREAMBLE : VAULT_UNIFIED_PROTOCOL,
	];
	if (systemText) {
		sections.push(
			`<system_instructions>\n${systemText}\n</system_instructions>`,
		);
	}
	const body = formatConversationForClaudeStdin(turns, mode, false);
	if (body) sections.push(body);
	return sections.join("\n\n");
}

function firstNonEmptyString(values) {
	for (const v of values) {
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return "";
}

function parseAgyStreamLine(line, acc, vaultRoot) {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return { updated: false };
	let obj;
	try {
		obj = JSON.parse(trimmed);
	} catch {
		return { updated: false };
	}
	if (obj?.event === "init" && typeof obj.conversation_id === "string") {
		return obj.conversation_id
			? { updated: false, sessionId: obj.conversation_id }
			: { updated: false };
	}
	if (obj?.event === "step_update" && obj.step_update) {
		const step = obj.step_update;
		if (step.step_type === "tool" && step.state === "ACTIVE") {
			const name = firstNonEmptyString([
				step.tool_name,
				step.tool_info?.name,
			]);
			if (name) {
				const p = step.tool_info?.parameters || {};
				const kind = AGY_WRITE_TOOLS.has(name)
					? "write"
					: AGY_READ_TOOLS.has(name)
						? "read"
						: "search";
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
				if (raw) {
					return {
						updated: false,
						toolActivities: [
							{
								tool: name,
								target: normalizeVaultRelativePath(
									raw,
									vaultRoot,
								),
								kind,
							},
						],
					};
				}
			}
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
	if (obj?.event === "result" && obj.result) {
		const res = obj.result;
		if (res.status && res.status !== "SUCCESS" && !acc.answer) {
			return { updated: false, error: res.error || String(res.status) };
		}
		if (!acc.answer && typeof res.response === "string" && res.response) {
			acc.answer = res.response;
			return { updated: true };
		}
	}
	return { updated: false };
}

function parseClaudeStreamLine(line, acc, vaultRoot) {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return { updated: false };
	let obj;
	try {
		obj = JSON.parse(trimmed);
	} catch {
		return { updated: false };
	}
	if (
		obj?.type === "system" &&
		obj.subtype === "init" &&
		typeof obj.session_id === "string" &&
		obj.session_id
	) {
		return { updated: false, sessionId: obj.session_id };
	}
	if (obj?.type === "stream_event") {
		const delta = obj.event?.delta;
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
	if (obj?.type === "assistant" && Array.isArray(obj.message?.content)) {
		const activities = [];
		for (const block of obj.message.content) {
			if (block?.type !== "tool_use" || typeof block.name !== "string") {
				continue;
			}
			const kind =
				block.name === "Read"
					? "read"
					: block.name === "Edit" || block.name === "Write"
						? "write"
						: block.name === "Grep" || block.name === "Glob"
							? "search"
							: null;
			if (!kind) continue;
			const input = block.input || {};
			const raw =
				kind === "search"
					? firstNonEmptyString([input.pattern, input.path])
					: firstNonEmptyString([input.file_path]);
			if (raw) {
				activities.push({
					tool: block.name,
					target: normalizeVaultRelativePath(raw, vaultRoot),
					kind,
				});
			}
		}
		if (activities.length > 0) {
			return { updated: false, toolActivities: activities };
		}
	}
	if (obj?.type === "result") {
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
	}
	return { updated: false };
}

function buildAgyArgs(model, prompt, mode, resumeId) {
	const args = ["--output-format=stream-json"];
	if (resumeId) args.push(`--conversation=${resumeId}`);
	if (mode === "write") {
		args.push("--mode=accept-edits", "--sandbox");
	} else if (mode === "read") {
		args.push("--mode=plan", "--sandbox");
	} else {
		args.push("--disable-slash-commands", "--mode=plan");
	}
	if (model && model !== "default") args.push(`--model=${model}`);
	args.push(`--print=${prompt}`);
	return args;
}

function buildClaudeArgs(model, systemText, mode, resumeId) {
	const args = [
		"-p",
		"--output-format",
		"stream-json",
		"--verbose",
		"--include-partial-messages",
		"--disable-slash-commands",
	];
	if (mode === "off") {
		args.push("--no-session-persistence", "--tools", "", "--safe-mode");
	} else {
		if (resumeId) args.push("--resume", resumeId);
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
	if (model && model !== "default") args.push("--model", model);
	const effectiveSystem =
		mode === "off"
			? systemText
			: [VAULT_UNIFIED_PROTOCOL, systemText].filter(Boolean).join("\n\n");
	if (effectiveSystem) args.push("--system-prompt", effectiveSystem);
	return args;
}

let cachedAgyModels = { ts: 0, models: null };

function fetchAgyModels(config) {
	const now = Date.now();
	if (cachedAgyModels.models && now - cachedAgyModels.ts < 60_000) {
		return Promise.resolve(cachedAgyModels.models);
	}
	const binary = resolveCliBinary(config.agyBin, "agy");
	return new Promise((resolve) => {
		cp.execFile(
			binary,
			["models"],
			{ env: buildCleanCliEnv(), timeout: 15000 },
			(err, stdout) => {
				if (err || !stdout) {
					resolve(AGY_FALLBACK_MODELS);
					return;
				}
				const noAnsi = stdout.replace(ANSI_ESCAPE_REGEX, "");
				const ids = ["default"];
				for (const rawLine of noAnsi.split(/\r?\n/)) {
					const segments = rawLine.split("\r");
					const cleanLine = (
						segments[segments.length - 1] || ""
					).trim();
					const match = cleanLine.match(
						/^([a-z0-9][a-z0-9._-]+)(?:\t|\s{2,})\S/i,
					);
					if (match && !ids.includes(match[1])) {
						ids.push(match[1]);
					}
				}
				const list = ids.length > 1 ? ids : AGY_FALLBACK_MODELS;
				cachedAgyModels = { ts: Date.now(), models: list };
				resolve(list);
			},
		);
	});
}

function setCorsHeaders(res) {
	res.setHeader("Access-Control-Allow-Origin", "*");
	res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
	res.setHeader(
		"Access-Control-Allow-Headers",
		"Authorization, Content-Type",
	);
}

function isAuthorized(req, expectedToken) {
	if (!expectedToken) return false;
	const header = String(req.headers.authorization || "");
	if (!header.startsWith("Bearer ")) return false;
	const provided = header.slice(7).trim();
	const a = Buffer.from(provided, "utf8");
	const b = Buffer.from(expectedToken, "utf8");
	if (a.length !== b.length) return false;
	return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let total = 0;
		req.on("data", (chunk) => {
			total += chunk.length;
			if (total > maxBytes) {
				reject(new Error("Request body too large"));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				resolve(raw ? JSON.parse(raw) : {});
			} catch {
				reject(new Error("Invalid JSON request body"));
			}
		});
		req.on("error", reject);
	});
}

function sendJson(res, statusCode, payload) {
	setCorsHeaders(res);
	res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(payload));
}

function writeSseEvent(res, eventName, data) {
	if (res.writableEnded || res.destroyed) return;
	res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
}

function runCliExecution(config, payload, callbacks, abortSignal) {
	const providerType =
		payload.providerType === "claude-cli"
			? "claude-cli"
			: "antigravity-cli";
	const model = String(payload.model || "default").trim() || "default";
	const messages = Array.isArray(payload.messages) ? payload.messages : [];
	const requestedMode =
		payload.vaultMode === "write" || payload.vaultMode === "read"
			? payload.vaultMode
			: "off";
	const { cwd, mode } = resolveVaultDir(
		config,
		payload.vaultName,
		requestedMode,
	);
	const resumeId =
		mode === "off" || !payload.resumeId
			? undefined
			: String(payload.resumeId).trim();

	let binary;
	let args;
	let stdinText;
	let parseLine;

	if (providerType === "claude-cli") {
		binary = resolveCliBinary(config.claudeBin, "claude");
		const { systemText, turns } = splitSystemAndTurns(messages);
		stdinText = formatConversationForClaudeStdin(
			turns,
			mode,
			Boolean(resumeId),
		);
		args = buildClaudeArgs(model, systemText, mode, resumeId);
		parseLine = parseClaudeStreamLine;
	} else {
		binary = resolveCliBinary(config.agyBin, "agy");
		const prompt = formatPromptForAgyPrint(
			messages,
			mode,
			Boolean(resumeId),
		);
		args = buildAgyArgs(model, prompt, mode, resumeId);
		parseLine = parseAgyStreamLine;
	}

	return new Promise((resolve, reject) => {
		const child = cp.spawn(binary, args, {
			cwd,
			env: buildCleanCliEnv(),
			stdio: ["pipe", "pipe", "pipe"],
		});

		const acc = { thinking: "", answer: "" };
		let stdoutBuffer = "";
		let stderrText = "";
		let streamError = null;
		let sessionId = null;
		const toolActivities = [];

		const onAbort = () => {
			if (!child.killed) child.kill("SIGTERM");
		};
		if (abortSignal) {
			if (abortSignal.aborted) {
				onAbort();
			} else {
				abortSignal.addEventListener("abort", onAbort, { once: true });
			}
		}

		const handleLine = (line) => {
			const res = parseLine(line, acc, mode === "off" ? undefined : cwd);
			if (res.sessionId) {
				sessionId = res.sessionId;
				callbacks.onSessionId?.(res.sessionId);
			}
			if (res.error) streamError = res.error;
			if (res.toolActivities?.length) {
				for (const activity of res.toolActivities) {
					toolActivities.push(activity);
					callbacks.onToolActivity?.(activity);
				}
			}
			if (res.updated) {
				callbacks.onProgress?.(formatCliAccumulated(acc));
			}
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk) => {
			stdoutBuffer += chunk;
			const lines = stdoutBuffer.split(/\r?\n/);
			stdoutBuffer = lines.pop() ?? "";
			for (const line of lines) {
				if (line.trim()) handleLine(line);
			}
		});

		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk) => {
			stderrText += chunk;
		});

		child.on("error", (err) => {
			abortSignal?.removeEventListener("abort", onAbort);
			reject(err);
		});

		child.on("close", (exitCode) => {
			abortSignal?.removeEventListener("abort", onAbort);
			if (stdoutBuffer.trim()) handleLine(stdoutBuffer);
			const text = formatCliAccumulated(acc);
			if (streamError && !text) {
				reject(new Error(streamError));
				return;
			}
			if (exitCode && exitCode !== 0 && !text) {
				reject(
					new Error(
						stderrText.trim() ||
							`${providerType} exited with code ${exitCode}`,
					),
				);
				return;
			}
			resolve({ text, sessionId, toolActivities });
		});

		if (stdinText !== undefined) {
			child.stdin.write(stdinText);
		}
		child.stdin.end();
	});
}

async function handleExecute(req, res, config) {
	const payload = await readJsonBody(req);
	const wantsStream = payload.stream !== false;
	const abortController = new AbortController();
	res.on("close", () => {
		if (!res.writableEnded) abortController.abort();
	});

	if (!wantsStream) {
		try {
			const result = await runCliExecution(
				config,
				payload,
				{},
				abortController.signal,
			);
			sendJson(res, 200, result);
		} catch (err) {
			sendJson(res, 500, {
				error: { message: err instanceof Error ? err.message : String(err) },
			});
		}
		return;
	}

	setCorsHeaders(res);
	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-cache, no-transform",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});

	try {
		const result = await runCliExecution(
			config,
			payload,
			{
				onSessionId: (sessionId) =>
					writeSseEvent(res, "session", { sessionId }),
				onToolActivity: (activity) =>
					writeSseEvent(res, "tool", activity),
				onProgress: (text) => writeSseEvent(res, "progress", { text }),
			},
			abortController.signal,
		);
		writeSseEvent(res, "done", {
			text: result.text,
			sessionId: result.sessionId,
		});
	} catch (err) {
		writeSseEvent(res, "error", {
			message: err instanceof Error ? err.message : String(err),
		});
	} finally {
		if (!res.writableEnded) res.end();
	}
}

async function handleOpenAIChat(req, res, config) {
	const payload = await readJsonBody(req);
	const rawModel = String(payload.model || "agy/default");
	const isClaude =
		rawModel.startsWith("claude/") || rawModel.startsWith("claude-");
	const providerType = isClaude ? "claude-cli" : "antigravity-cli";
	const model = rawModel.replace(/^(agy|claude)\//, "") || "default";
	const wantsStream = Boolean(payload.stream);
	const abortController = new AbortController();
	res.on("close", () => {
		if (!res.writableEnded) abortController.abort();
	});

	if (!wantsStream) {
		try {
			const result = await runCliExecution(
				config,
				{ providerType, model, messages: payload.messages, vaultMode: "off" },
				{},
				abortController.signal,
			);
			sendJson(res, 200, {
				id: `chatcmpl-${Date.now().toString(36)}`,
				object: "chat.completion",
				created: Math.floor(Date.now() / 1000),
				model: rawModel,
				choices: [
					{
						index: 0,
						message: { role: "assistant", content: result.text },
						finish_reason: "stop",
					},
				],
			});
		} catch (err) {
			sendJson(res, 500, {
				error: { message: err instanceof Error ? err.message : String(err) },
			});
		}
		return;
	}

	setCorsHeaders(res);
	res.writeHead(200, {
		"Content-Type": "text/event-stream; charset=utf-8",
		"Cache-Control": "no-cache, no-transform",
		Connection: "keep-alive",
		"X-Accel-Buffering": "no",
	});
	const completionId = `chatcmpl-${Date.now().toString(36)}`;
	let prevLength = 0;

	try {
		await runCliExecution(
			config,
			{ providerType, model, messages: payload.messages, vaultMode: "off" },
			{
				onProgress: (text) => {
					const delta = text.slice(prevLength);
					prevLength = text.length;
					if (!delta) return;
					const frame = {
						id: completionId,
						object: "chat.completion.chunk",
						created: Math.floor(Date.now() / 1000),
						model: rawModel,
						choices: [
							{
								index: 0,
								delta: { content: delta },
								finish_reason: null,
							},
						],
					};
					res.write(`data: ${JSON.stringify(frame)}\n\n`);
				},
			},
			abortController.signal,
		);
		res.write("data: [DONE]\n\n");
	} catch (err) {
		const frame = {
			error: { message: err instanceof Error ? err.message : String(err) },
		};
		res.write(`data: ${JSON.stringify(frame)}\n\n`);
	} finally {
		if (!res.writableEnded) res.end();
	}
}

export function createBridgeServer(config) {
	return http.createServer(async (req, res) => {
		setCorsHeaders(res);
		if (req.method === "OPTIONS") {
			res.writeHead(204);
			res.end();
			return;
		}
		if (!isAuthorized(req, config.token)) {
			sendJson(res, 401, { error: { message: "Unauthorized" } });
			return;
		}

		const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
		try {
			if (req.method === "GET" && url.pathname === "/health") {
				sendJson(res, 200, {
					ok: true,
					service: "inline-muse-bridge",
					hostname: os.hostname(),
					providers: ["antigravity-cli", "claude-cli"],
					vaults: Object.keys(config.vaults),
					hasDefaultVault: Boolean(
						config.defaultVault && fs.existsSync(config.defaultVault),
					),
				});
				return;
			}
			if (
				req.method === "GET" &&
				url.pathname === "/v1/inline-muse/models"
			) {
				const type = url.searchParams.get("providerType");
				const models =
					type === "claude-cli"
						? CLAUDE_SUBSCRIPTION_MODELS
						: await fetchAgyModels(config);
				sendJson(res, 200, { models });
				return;
			}
			if (req.method === "GET" && url.pathname === "/v1/models") {
				const agyModels = await fetchAgyModels(config);
				const data = [
					...agyModels.map((m) => ({
						id: `agy/${m}`,
						object: "model",
					})),
					...CLAUDE_SUBSCRIPTION_MODELS.map((m) => ({
						id: `claude/${m}`,
						object: "model",
					})),
				];
				sendJson(res, 200, { object: "list", data });
				return;
			}
			if (
				req.method === "POST" &&
				url.pathname === "/v1/inline-muse/execute"
			) {
				await handleExecute(req, res, config);
				return;
			}
			if (
				req.method === "POST" &&
				url.pathname === "/v1/chat/completions"
			) {
				await handleOpenAIChat(req, res, config);
				return;
			}
			sendJson(res, 404, { error: { message: "Not found" } });
		} catch (err) {
			if (!res.headersSent) {
				sendJson(res, 500, {
					error: {
						message:
							err instanceof Error ? err.message : String(err),
					},
				});
			} else if (!res.writableEnded) {
				res.end();
			}
		}
	});
}

const isMain =
	process.argv[1] &&
	path.resolve(process.argv[1]) ===
		path.resolve(new URL(import.meta.url).pathname);

if (isMain) {
	const config = loadConfig();
	if (!config.token) {
		console.error(
			`[inline-muse-bridge] Refusing to start without a Bearer token. Set token in ${CONFIG_PATH} or INLINE_MUSE_BRIDGE_TOKEN.`,
		);
		process.exit(1);
	}
	const server = createBridgeServer(config);
	server.listen(config.port, config.host, () => {
		console.log(
			`[inline-muse-bridge] Listening on http://${config.host}:${config.port} (vaults: ${Object.keys(config.vaults).join(", ") || "none"})`,
		);
	});
}
