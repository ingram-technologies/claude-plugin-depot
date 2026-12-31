import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "depot-hook-"));
	fs.mkdirSync(path.join(root, "bin"));
	fs.writeFileSync(
		path.join(root, "bin", "depot-upload.ts"),
		'console.log("uploader ran");\n',
	);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

// The hook reads free memory from /proc, which only Linux has.
it.skipIf(process.platform !== "linux").each([
	["999999999", "skipped: ", "uploader ran"],
	["0", "uploader ran", "skipped: "],
])("with DEPOT_MIN_FREE_MB=%s the log says %s", async (min, expected, absent) => {
	const hook = path.join(import.meta.dirname, "..", "hooks", "depot-sync.sh");
	const run = spawnSync("bash", [hook], {
		env: {
			...process.env,
			CLAUDE_PLUGIN_ROOT: root,
			XDG_STATE_HOME: root,
			DEPOT_MIN_FREE_MB: min,
		},
	});
	expect(run.status).toBe(0);
	const log = path.join(root, "depot", "sync.log");
	await vi.waitFor(() => expect(fs.readFileSync(log, "utf8")).toContain(expected), 5000);
	expect(fs.readFileSync(log, "utf8")).not.toContain(absent);
});
