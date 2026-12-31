import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Config } from "./config.ts";
import { runOnce } from "./run.ts";
import { scan } from "./scan.ts";
import { loadState } from "./state.ts";

type Rec = { uuid: string; cwd?: string; text?: string };

let root: string;
let repo: string;
let priv: string;
let transcript: string;
let server: http.Server;
/** Uuids received, in order. */
let got: string[];
/** Answers 400 to a request carrying this uuid. */
let refuse: string | null;

beforeEach(async () => {
	// The developer's own allowlist would drop the test repo.
	vi.stubEnv("DEPOT_REMOTES", undefined);
	root = fs.mkdtempSync(path.join(os.tmpdir(), "depot-run-"));
	repo = path.join(root, "repo");
	priv = path.join(root, "private");
	fs.mkdirSync(priv);
	execFileSync("git", ["init", "-q", repo]);
	execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:acme/a.git"]);
	fs.mkdirSync(path.join(root, "projects", "p"), { recursive: true });
	transcript = path.join(root, "projects", "p", "s.jsonl");
	got = [];
	refuse = null;
	server = http.createServer((req, res) => {
		const parts: Buffer[] = [];
		req.on("data", (d: Buffer) => parts.push(d));
		req.on("end", () => {
			const body = JSON.parse(Buffer.concat(parts).toString("utf8")) as {
				files: { records: Rec[] }[];
			};
			const ids = body.files.flatMap((f) => f.records.map((r) => r.uuid));
			const bad = refuse !== null && ids.includes(refuse);
			if (!bad) {
				got.push(...ids);
			}
			res.writeHead(bad ? 400 : 200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: !bad, records: { inserted: ids.length, deduped: 0 } }));
		});
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await new Promise((r) => server.close(r));
	fs.rmSync(root, { recursive: true, force: true });
});

const append = (...recs: Rec[]): void =>
	fs.appendFileSync(transcript, recs.map((r) => `${JSON.stringify(r)}\n`).join(""));

const config = (dryRun = false): Config =>
	({
		projectsDir: path.join(root, "projects"),
		stateDir: path.join(root, "state"),
		depotUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		token: "t",
		accountIdOverride: "acct",
		maxRecordsPerRequest: 1000,
		flags: { dryRun, verbose: false, project: null },
	}) as unknown as Config;

const pieces = (windowBytes: number) => [
	...scan({
		projectsDir: path.join(root, "projects"),
		state: { version: 1, files: {} },
		projectFilter: null,
		windowBytes,
	}),
];
const uuids = (files: { records: unknown[] }[]): string[] =>
	files.flatMap((f) => f.records.map((r) => (r as Rec).uuid));

describe("reading in pieces", () => {
	it("yields every record once, in order, whatever the piece size", () => {
		const recs = Array.from({ length: 40 }, (_, i) => ({
			uuid: String(i),
			cwd: repo,
			text: "é…😀".repeat(i % 7),
		}));
		append(...recs);
		const size = fs.statSync(transcript).size;
		for (const windowBytes of [1, 7, 100, 1000, size, size + 1]) {
			const files = pieces(windowBytes);
			expect(files.flatMap((f) => f.records)).toEqual(recs);
			expect(files.at(-1)?.newBytesUploaded).toBe(size);
			expect(files.at(-1)?.newLinesUploaded).toBe(40);
		}
	});

	it("reads a line longer than a piece", () => {
		append(
			{ uuid: "a", cwd: repo },
			{ uuid: "big", cwd: repo, text: "x".repeat(5000) },
			{ uuid: "c", cwd: repo },
		);
		expect(uuids(pieces(100))).toEqual(["a", "big", "c"]);
	});

	it("leaves a half-written last line for the next pass", () => {
		append({ uuid: "a", cwd: repo });
		const complete = fs.statSync(transcript).size;
		fs.appendFileSync(transcript, '{"uuid":"half');
		const files = pieces(10);
		expect(uuids(files)).toEqual(["a"]);
		expect(files.at(-1)?.newBytesUploaded).toBe(complete);
	});

	it("keeps a private record private when its folder was named in an earlier piece", () => {
		append(
			{ uuid: "1", cwd: repo },
			{ uuid: "2", cwd: priv },
			{ uuid: "3" },
			{ uuid: "4", cwd: repo },
			{ uuid: "5" },
		);
		for (const windowBytes of [1, 60, 10_000]) {
			const files = pieces(windowBytes);
			expect(uuids(files)).toEqual(["1", "4", "5"]);
			expect(files.reduce((n, f) => n + f.droppedRecords, 0)).toBe(2);
			expect(new Set(files.map((f) => f.projectPathAbs))).toEqual(new Set([repo]));
		}
	});
});

describe("runOnce", () => {
	// Three 9 MB records: more than one 16 MB piece.
	const big = (uuid: string): Rec => ({ uuid, cwd: repo, text: "x".repeat(9_000_000) });

	it("uploads a file of several pieces once, then only what is appended", async () => {
		append(big("1"), big("2"), big("3"));
		const first = await runOnce(config(), () => {});
		expect(got).toEqual(["1", "2", "3"]);
		expect(first).toMatchObject({ scannedFiles: 1, uploadedFiles: 1, failedFiles: 0, recordsSent: 3 });

		expect((await runOnce(config(), () => {})).scannedFiles).toBe(0);
		append({ uuid: "4", cwd: repo });
		await runOnce(config(), () => {});
		expect(got).toEqual(["1", "2", "3", "4"]);
	});

	it("never moves past a refused piece, and resumes there", async () => {
		append(big("1"), big("2"), big("3"));
		refuse = "2";
		const failed = await runOnce(config(), () => {});
		expect(failed).toMatchObject({ scannedFiles: 1, uploadedFiles: 0, failedFiles: 1 });
		expect(got).toEqual(["1"]);

		refuse = null;
		await runOnce(config(), () => {});
		expect(got).toEqual(["1", "2", "3"]);
	});

	it("reads a private file once, and again when it grows or its repo is allowed", async () => {
		append({ uuid: "1", cwd: repo }, { uuid: "2" });
		vi.stubEnv("DEPOT_REMOTES", "someone-else");
		const open = vi.spyOn(fs, "openSync");
		const opened = () => open.mock.calls.filter((c) => c[0] === transcript).length;
		await runOnce(config(), () => {});
		await runOnce(config(), () => {});
		expect(opened()).toBe(1);

		append({ uuid: "3" });
		await runOnce(config(), () => {});
		expect(opened()).toBe(2);
		expect(got).toEqual([]);

		vi.stubEnv("DEPOT_REMOTES", "acme");
		await runOnce(config(), () => {});
		expect(got).toEqual(["1", "2", "3"]);
	});

	it("a dry run sends and saves nothing", async () => {
		append(big("1"), big("2"), big("3"));
		const out = await runOnce(config(true), () => {});
		expect(out).toMatchObject({ scannedFiles: 1, recordsSent: 3 });
		expect(got).toEqual([]);
		expect(loadState(path.join(root, "state")).files).toEqual({});
	});

	it("does not open a file with nothing new", async () => {
		append({ uuid: "1", cwd: repo });
		const open = vi.spyOn(fs, "openSync");
		const read = vi.spyOn(fs, "readFileSync");
		const touched = () =>
			[...open.mock.calls, ...read.mock.calls].filter((c) => c[0] === transcript).length;
		await runOnce(config(), () => {});
		expect(touched()).toBe(1);
		await runOnce(config(), () => {});
		expect(touched()).toBe(1);
	});
});
