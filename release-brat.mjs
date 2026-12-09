import { execFileSync } from "child_process";
import { readFileSync } from "fs";

const manifest = JSON.parse(readFileSync("./manifest.json", "utf8"));
const tag = manifest.version;
const assets = ["dist/main.js", "dist/manifest.json", "dist/styles.css"];

try {
	execFileSync("gh", ["release", "view", tag], { stdio: "ignore" });
	console.log(`Updating existing GitHub release ${tag}...`);
	execFileSync("gh", ["release", "upload", tag, "--clobber", ...assets], {
		stdio: "inherit",
	});
} catch {
	console.log(`Creating GitHub release ${tag}...`);
	execFileSync(
		"gh",
		[
			"release",
			"create",
			tag,
			"--title",
			`Inline Muse ${tag}`,
			"--generate-notes",
			...assets,
		],
		{ stdio: "inherit" },
	);
}
