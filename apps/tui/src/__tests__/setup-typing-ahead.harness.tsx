/** Harness for setup-typing-ahead.test.tsx (#329): the real app, the naming questions, KEYS as given. */
import * as fs from "node:fs";
import * as path from "node:path";
import { bootApp, finish, skipSetupTo, waitFor } from "./app-driver.js";

const dir = process.env.EIGHT_DATA_DIR ?? "";
const names = () => {
	const all = JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")).agents.names;
	return { orchestrator: all.orchestrator, engineer: all.engineer, qa: all.qa };
};

async function main() {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "providers.json"),
		JSON.stringify({ activeProvider: "ollama", activeModel: "shell-test:1b" }),
	);
	const app = await bootApp(120, 40, {});
	await app.submit("/onboarding");
	await skipSetupTo(app, "agent-name-orchestrator");
	const seen = (text: string) => waitFor(() => app.frame().join("\n").includes(text), text, 8000);
	await seen("Name your Orchestrator");
	// All in one turn: the app cannot draw between them.
	for (const chunk of JSON.parse(process.env.KEYS ?? "[]") as string[]) app.feed(chunk);
	await seen("Name your Engineer");
	await seen("❯ Hera");
	await app.feed("\r");
	await seen("Name your QA");
	app.emit({ phase: "named", ...names() });
}

main()
	.catch((e) => console.log(JSON.stringify({ phase: "error", message: String(e?.stack ?? e) })))
	.finally(() => finish(0));
