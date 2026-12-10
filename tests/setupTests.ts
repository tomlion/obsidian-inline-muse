import { vi } from "vitest";
import "@testing-library/jest-dom/vitest";

// Mock Obsidian's HTMLElement extensions (used by widgets in spinnerPlugin)
HTMLElement.prototype.addClass = function (cls: string) {
	this.classList.add(cls);
};
HTMLElement.prototype.addClasses = function (classes: string[]) {
	this.classList.add(...classes);
};
HTMLElement.prototype.toggleClass = function (cls: string, force?: boolean) {
	this.classList.toggle(cls, force);
};

let mockedRemoteBridgeGetter: () => unknown = () => undefined;

vi.mock("../src/aiClient", () => ({
	setBuiltinProvidersSource: vi.fn(),
	setRemoteBridgeSource: vi.fn((getter: () => unknown) => {
		mockedRemoteBridgeGetter = getter;
	}),
	getRemoteBridgeSettings: vi.fn(() => mockedRemoteBridgeGetter()),
	initAI: vi.fn(
		async (
			_app?: unknown,
			_plugin?: unknown,
			onLoad?: () => void | Promise<void>,
			_options?: { minVersion?: number; disableFallback?: boolean },
		) => {
			if (onLoad) {
				await onLoad();
			}
		},
	),
	waitForAI: vi.fn(() =>
		Promise.resolve({
			promise: Promise.resolve({
				version: 5,
				pluginVersion: "1.12.0",
				providers: [],
				execute: vi.fn(),
				retrieve: vi.fn(),
				fetchModels: vi.fn(),
				getModelCapabilities: vi.fn(() => null),
				getModels: vi.fn(() => ({})),
				checkCompatibility: vi.fn(),
			}),
		}),
	),
	supportsVersion: (
		service: { version?: number } | null | undefined,
		required: number,
	) => typeof service?.version === "number" && service.version >= required,
	recommendedPluginVersionForApi: (api: number) =>
		api >= 5 ? "1.12.0+" : "1.11.0+",
	IAIProvider: class {},
	IAIProvidersService: class {},
}));

// Ensure global AbortController exists for jsdom environments
if (!(globalThis as any).AbortController) {
	(globalThis as any).AbortController = AbortController;
}

// Node 25+ exposes an uninitialized experimental localStorage getter that shadows jsdom
if (
	typeof window !== "undefined" &&
	typeof window.localStorage?.getItem !== "function"
) {
	const store = new Map<string, string>();
	Object.defineProperties(Storage.prototype, {
		length: {
			configurable: true,
			get: () => store.size,
		},
		clear: {
			configurable: true,
			writable: true,
			value: () => store.clear(),
		},
		getItem: {
			configurable: true,
			writable: true,
			value: (key: string) => (store.has(key) ? store.get(key)! : null),
		},
		key: {
			configurable: true,
			writable: true,
			value: (index: number) => [...store.keys()][index] ?? null,
		},
		removeItem: {
			configurable: true,
			writable: true,
			value: (key: string) => store.delete(key),
		},
		setItem: {
			configurable: true,
			writable: true,
			value: (key: string, value: string) =>
				store.set(key, String(value)),
		},
	});
	const memoryStorage = Object.create(Storage.prototype) as Storage;
	Object.defineProperty(window, "localStorage", {
		value: memoryStorage,
		configurable: true,
		writable: true,
	});
	Object.defineProperty(globalThis, "localStorage", {
		value: memoryStorage,
		configurable: true,
		writable: true,
	});
}
