import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { gateRecordsByRemote, scan } from "./scan.ts";

const remoteOf = (cwd: string): string | undefined =>
	({
		"/repo-a": "git@github.com:acme/a.git",
		"/repo-b": "https://github.com/acme/b",
	})[cwd];

describe("gateRecordsByRemote", () => {
	it("keeps records per their OWN cwd and reports every remote seen", () => {
		const records = [
			{ uuid: "1", cwd: "/repo-a" },
			{ uuid: "2", cwd: "/repo-b" },
			{ uuid: "3", cwd: "/repo-a" },
		];
		const out = gateRecordsByRemote(records, "/repo-a", remoteOf);
		expect(out.kept).toHaveLength(3);
		expect(out.dropped).toBe(0);
		expect(out.remotes).toEqual({
			"/repo-a": "git@github.com:acme/a.git",
			"/repo-b": "https://github.com/acme/b",
		});
	});

	it("drops records in a remote-less directory — and only those", () => {
		const records = [
			{ uuid: "1", cwd: "/repo-a" },
			{ uuid: "2", cwd: "/private" },
			{ uuid: "3", cwd: "/repo-a" },
		];
		const out = gateRecordsByRemote(records, "/repo-a", remoteOf);
		expect(out.kept.map((r) => (r as { uuid: string }).uuid)).toEqual(["1", "3"]);
		expect(out.dropped).toBe(1);
		expect(out.remotes).toEqual({ "/repo-a": "git@github.com:acme/a.git" });
	});

	it("a record without a cwd sits where the previous one did, else at the start", () => {
		const records = [
			{ uuid: "1" }, // → default (/repo-a)
			{ uuid: "2", cwd: "/private" },
			{ uuid: "3" }, // → inherits /private → dropped
			{ uuid: "4", cwd: "/repo-b" },
			{ uuid: "5" }, // → inherits /repo-b
		];
		const out = gateRecordsByRemote(records, "/repo-a", remoteOf);
		expect(out.kept.map((r) => (r as { uuid: string }).uuid)).toEqual([
			"1",
			"4",
			"5",
		]);
		expect(out.dropped).toBe(2);
	});

	it("resolves each directory's remote exactly once", () => {
		const calls: string[] = [];
		const records = Array.from({ length: 6 }, (_, i) => ({
			uuid: String(i),
			cwd: i % 2 === 0 ? "/repo-a" : "/repo-b",
		}));
		gateRecordsByRemote(records, "/repo-a", (cwd) => {
			calls.push(cwd);
			return remoteOf(cwd);
		});
		expect(calls).toEqual(["/repo-a", "/repo-b"]);
	});

	it("a session that starts in a private folder and never leaves keeps nothing", () => {
		const out = gateRecordsByRemote(
			[{ uuid: "1", cwd: "/private" }, { uuid: "2" }],
			"/private",
			remoteOf,
		);
		expect(out.kept).toHaveLength(0);
		expect(out.dropped).toBe(2);
		expect(out.remotes).toEqual({});
	});
});

describe("scan with DEPOT_REMOTES", () => {
	// A new root per case: git info is cached per path for the whole process.
	let root: string;
	beforeEach(() => {
		root = fs.mkdtempSync(path.join(os.tmpdir(), "depot-scan-"));
	});
	afterEach(() => {
		delete process.env.DEPOT_REMOTES;
		fs.rmSync(root, { recursive: true, force: true });
	});

	it.each([
		["unlisted repo", "git@github.com:me/secret.git"],
		["folder with no remote", null],
	])("sends nothing about the %s a session started in", (_, secretUrl) => {
		const repo = (name: string, url: string | null): string => {
			const dir = path.join(root, name);
			fs.mkdirSync(dir);
			execFileSync("git", ["-C", dir, "init", "-q", "-b", `${name}-branch`]);
			if (url) {
				execFileSync("git", ["-C", dir, "remote", "add", "origin", url]);
			}
			return dir;
		};
		const secret = repo("secret", secretUrl);
		const listed = repo("listed", "git@github.com:acme/listed.git");
		const projectsDir = path.join(root, "projects", "p");
		fs.mkdirSync(projectsDir, { recursive: true });
		const lines = [{ uuid: "1", cwd: secret }, { uuid: "2", cwd: listed }];
		fs.writeFileSync(
			path.join(projectsDir, "s.jsonl"),
			lines.map((l) => `${JSON.stringify(l)}\n`).join(""),
		);

		process.env.DEPOT_REMOTES = "acme";
		const [file] = scan({
			projectsDir: path.join(root, "projects"),
			state: { version: 1, files: {} },
			projectFilter: null,
		});
		expect(file?.records).toEqual([lines[1]]);
		expect(file?.projectPathAbs).toBe(listed);
		expect(JSON.stringify(file?.remotes)).not.toContain("secret");
		expect(file?.gitBranch ?? "").not.toContain("secret");
	});
});
