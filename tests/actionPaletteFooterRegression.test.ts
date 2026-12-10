import { afterEach, expect, it, vi } from "vitest";
import { tick } from "svelte";
import { readFileSync } from "node:fs";
import { createComponent } from "./helpers/actionPalette";
import { highlightPreferredItem } from "../src/ui/actionPaletteDom";

afterEach(() => {
	document.body.innerHTML = "";
});

it("preserves delimiter-containing model names", async () => {
	const { target, component } = createComponent({
		providerLabel: "Provider · foo · bar",
	});
	try {
		await tick();
		expect(
			target
				.querySelector(".local-gpt-provider-badge-label")
				?.textContent?.trim(),
		).toBe("Provider · foo · bar");
	} finally {
		component.$destroy();
	}
});

it("applies the highlight color directly to the nested provider label", () => {
	const style = document.createElement("style");
	style.textContent = readFileSync("styles.css", "utf8");
	document.head.appendChild(style);
	try {
		const host = document.createElement("div");
		host.className = "cm-editor";
		host.innerHTML =
			'<div class="local-gpt-provider-badge-meta local-gpt-badge-highlight"><div class="local-gpt-provider-badge-label">Provider · Model</div></div>';
		document.body.appendChild(host);
		const label = host.querySelector(".local-gpt-provider-badge-label")!;
		const matching = Array.from(style.sheet!.cssRules).filter(
			(rule) =>
				rule instanceof CSSStyleRule &&
				label.matches(rule.selectorText),
		) as CSSStyleRule[];
		expect(
			matching.filter((rule) => rule.style.color).at(-1)?.style.color,
		).toBe("var(--text-accent)");
	} finally {
		style.remove();
	}
});

it("preserves structured provider and model names containing separators", async () => {
	const providerDetails = {
		providerName: "Provider · East",
		modelName: "foo · bar",
	};
	const { target, component } = createComponent({ providerDetails });
	try {
		await tick();
		expect(
			target
				.querySelector(".local-gpt-provider-badge-label")
				?.textContent?.trim(),
		).toBe(
			`${providerDetails.providerName} · ${providerDetails.modelName}`,
		);
	} finally {
		component.$destroy();
	}
});

it("scrolls the preferred item into view once rendered", async () => {
	const container = document.createElement("div");
	const items = ["a", "b", "c"].map((id) => {
		const item = document.createElement("div");
		item.scrollIntoView = vi.fn();
		container.appendChild(item);
		return { id, name: id };
	});
	container.getBoundingClientRect = () => ({ top: 0, bottom: 40 }) as DOMRect;
	(container.children[2] as HTMLElement).getBoundingClientRect = () =>
		({ top: 80, bottom: 100 }) as DOMRect;
	const context = {
		state: {
			activeDropdown: "model" as const,
			filteredItems: items,
			selectedIndex: 0,
		},
		options: { getDropdownElement: () => container },
		commit: vi.fn(),
	};
	highlightPreferredItem(context, "model", [undefined, "missing", "c"]);
	expect(context.state.selectedIndex).toBe(2);
	await tick();
	expect(
		(container.children[2] as HTMLElement).scrollIntoView,
	).toHaveBeenCalledWith({ block: "nearest", behavior: "smooth" });
	highlightPreferredItem(context, "model", ["missing"]);
	expect(context.state.selectedIndex).toBe(0);
});
