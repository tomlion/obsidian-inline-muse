# Inline Muse

Lightweight selection-scoped multi-turn AI discussion, custom context, and inline prose expansion for [Obsidian](https://obsidian.md).

Built on top of [obsidian-local-gpt](https://github.com/pfrankov/obsidian-local-gpt) (MIT) with **built-in multi-provider direct connections** (no companion AI Providers plugin required).

## Highlights

- **Selection = Fresh Session**: Highlight any text and invoke **Discuss selection (Multi-turn)** via hotkey or right-click menu. Every selection opens a clean, isolated inline session right in the editor—no bloated chat history or cross-talk.
- **Multi-Turn Discussion & Sub-Snippet Insertion**: Brainstorm, critique, and iterate over multiple turns before committing text to your note:
  - **Insert below** (`Mod+Enter` for latest reply)
  - **Replace selection** (`Mod+Shift+Enter`)
  - **Insert as inline annotation** (`〔✍︎ …〕`)
  - **Cherry-pick snippet**: Highlight any sentence inside an AI reply bubble to insert/replace *only* that highlighted excerpt (`Alt/Option + Click` keeps the chat open).
- **Direct Custom Context (`@` & Pinned Notes)**: Type `@` in the chat box (or click `+ @Context`) to attach any note in your vault directly into the prompt context without requiring an embedding/vector database. Click `📌` on any attached chip to pin it as default context for future sessions.
- **Zero-API-Key Subscription Support (Desktop)**:
  - **Google Antigravity Subscription (Headless)**: Spawns `agy` in non-interactive streaming mode (`--output-format=stream-json --mode=plan`), reusing your logged-in Google Antigravity subscription and dynamically listing your subscription models via `agy models`.
  - **Claude Subscription / Token Reuse**: Spawns `claude -p` in lightweight streaming mode (`--output-format stream-json --safe-mode --tools "" --no-session-persistence`), automatically reusing your local Claude subscription OAuth/Keychain login (or an optional `claude setup-token` OAuth token).
- **100% Standalone Built-in API Providers**: Also supports direct HTTP SSE connections to OpenAI / OpenAI-compatible endpoints, Anthropic Claude, Google Gemini, OpenRouter, DeepSeek, or local Ollama—no external companion plugin needed.

## Installation (via BRAT)

1. Install **[BRAT](https://obsidian.md/plugins?id=obsidian42-brat)** from Obsidian Community Plugins.
2. Open **Settings → BRAT → Add Beta plugin**, paste:
   ```text
   https://github.com/tomlion/obsidian-inline-muse
   ```
   and click **Add Plugin**.
3. Enable **Inline Muse** in **Settings → Community plugins**, add your API key & model under **Settings → Inline Muse → Built-in AI Providers**, and bind a hotkey (e.g., `Cmd+K` / `Ctrl+K`) to **`Inline Muse: Discuss selection (Multi-turn)`**.

## Development

```bash
npm install
npm run check   # ESLint + TypeScript + Svelte-check + Vitest
npm run build   # Build production bundle into dist/
```

## License

MIT. Based on [obsidian-local-gpt](https://github.com/pfrankov/obsidian-local-gpt) by Pavel Frankov.
