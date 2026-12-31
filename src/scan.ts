/**
 * Scan `~/.claude/projects/**\/*.jsonl`, read each file from its cursor, parse the
 * new lines, and yield upload batches one at a time. Git metadata is resolved best
 * effort and never fatal.
 *
 * A session is not one place: records carry their own `cwd`, and a session
 * that `cd`s between repos belongs to each of them. So the git remote is
 * resolved per DISTINCT cwd (not per file), shipped as `remotes` (cwd →
 * origin), and — the privacy gate — records whose cwd has no remote are dropped
 * here, one by one, before anything leaves the machine. A file none of whose
 * cwds has a remote is skipped entirely.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { allowedRemote } from "./config.ts";
import type { FileCursor, StateFile } from "./state.ts";

export type ScannedFile = {
	/** Absolute path of the .jsonl on disk (the cursor key). */
	filePath: string;
	/** sessionId = filename without `.jsonl`. */
	providerSessionId: string;
	/** The session's starting directory (first record's cwd). */
	projectPathAbs: string;
	/** cwd → raw origin remote, for every directory the kept records sat in. */
	remotes: Record<string, string>;
	gitBranch?: string;
	/** sha256 of the exact new bytes being sent for this file. */
	sha256: string;
	/** Parsed new records (malformed lines and remote-less cwds dropped). */
	records: unknown[];
	/** Records dropped because their cwd has no git remote (never uploaded). */
	droppedRecords: number;
	/** Byte offset to persist once the upload of `records` succeeds. */
	newBytesUploaded: number;
	/** Line count to persist once the upload succeeds. */
	newLinesUploaded: number;
	/** Lines that failed to JSON.parse (reported, not uploaded). */
	skippedLines: number;
};

const cwdCache = new Map<string, { remote?: string; branch?: string }>();

function decodeProjectDir(encoded: string): string {
	// `-home-adys-src-foo` → `/home/adys/src/foo`. The encoded form replaces `/`
	// with `-` and leads with `-`. This is a lossy fallback: a record's own `cwd`
	// is preferred when present (dashes in real path segments are ambiguous here).
	if (encoded.startsWith("-")) {
		return `/${encoded.slice(1).replace(/-/g, "/")}`;
	}
	return encoded.replace(/-/g, "/");
}

function gitInfo(projectPathAbs: string): { remote?: string; branch?: string } {
	const cached = cwdCache.get(projectPathAbs);
	if (cached) {
		return cached;
	}

	const run = (args: string[]): string | undefined => {
		try {
			const out = execFileSync("git", ["-C", projectPathAbs, ...args], {
				stdio: ["ignore", "pipe", "ignore"],
				encoding: "utf8",
				timeout: 5000,
			});
			const trimmed = out.trim();
			return trimmed.length > 0 ? trimmed : undefined;
		} catch {
			return undefined;
		}
	};

	const info = {
		remote: run(["config", "--get", "remote.origin.url"]),
		branch: run(["rev-parse", "--abbrev-ref", "HEAD"]),
	};
	cwdCache.set(projectPathAbs, info);
	return info;
}

/** Walk the projects dir for *.jsonl files. */
function listTranscripts(projectsDir: string): string[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(projectsDir, { withFileTypes: true });
	} catch {
		return [];
	}

	const out: string[] = [];
	for (const entry of entries) {
		const full = path.join(projectsDir, entry.name);
		if (entry.isDirectory()) {
			out.push(...listTranscripts(full));
		} else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
			out.push(full);
		}
	}
	return out;
}

function pickProjectPath(records: unknown[], encodedDir: string): string {
	for (const rec of records) {
		if (typeof rec === "object" && rec !== null) {
			const cwd = (rec as Record<string, unknown>).cwd;
			if (typeof cwd === "string" && cwd.length > 0) {
				return cwd;
			}
		}
	}
	return decodeProjectDir(encodedDir);
}

function recordCwd(rec: unknown): string | null {
	if (typeof rec === "object" && rec !== null) {
		const cwd = (rec as Record<string, unknown>).cwd;
		if (typeof cwd === "string" && cwd.length > 0) {
			return cwd;
		}
	}
	return null;
}

/**
 * Attribute each record to a directory (its own cwd, else the previous
 * record's, else the file's starting directory), resolve each directory's
 * origin remote once, and keep only the records whose directory has one.
 * Exported for tests; pure given `remoteOf`.
 */
export function gateRecordsByRemote(
	records: unknown[],
	defaultCwd: string,
	remoteOf: (cwd: string) => string | undefined,
): {
	kept: unknown[];
	remotes: Record<string, string>;
	dropped: number;
	/** Every directory the records sat in. */
	cwds: string[];
	/** Where a following record without its own cwd would sit. */
	endCwd: string;
} {
	const remotes: Record<string, string> = {};
	const known = new Map<string, string | undefined>();
	const kept: unknown[] = [];
	let dropped = 0;
	let lastCwd: string | null = null;
	for (const rec of records) {
		const own = recordCwd(rec);
		if (own) {
			lastCwd = own;
		}
		const cwd = lastCwd ?? defaultCwd;
		if (!known.has(cwd)) {
			const remote = remoteOf(cwd);
			known.set(cwd, remote);
			if (remote) {
				remotes[cwd] = remote;
			}
		}
		if (known.get(cwd)) {
			kept.push(rec);
		} else {
			dropped += 1;
		}
	}
	return {
		kept,
		remotes,
		dropped,
		cwds: [...known.keys()],
		endCwd: lastCwd ?? defaultCwd,
	};
}

function pickBranch(records: unknown[]): string | undefined {
	// Last record's branch is the most current.
	for (let i = records.length - 1; i >= 0; i--) {
		const rec = records[i];
		if (typeof rec === "object" && rec !== null) {
			const b = (rec as Record<string, unknown>).gitBranch;
			if (typeof b === "string" && b.length > 0) {
				return b;
			}
		}
	}
	return undefined;
}

export type ScanOptions = {
	projectsDir: string;
	state: StateFile;
	projectFilter: string | null;
	/** Files to stop reading, checked before each piece. */
	stop?: ReadonlySet<string>;
	/** Bytes read at a time; tests shrink it. */
	windowBytes?: number;
};

/** Transcripts reach hundreds of MB and there are thousands: never hold more than about this much of one. */
const WINDOW_BYTES = 16_000_000;

/** Fill `buf` from `position`; returns the bytes read (short only at end of file). */
function readAt(fd: number, buf: Buffer, position: number): number {
	let filled = 0;
	while (filled < buf.length) {
		const n = fs.readSync(fd, buf, filled, buf.length - filled, position + filled);
		if (n === 0) {
			break;
		}
		filled += n;
	}
	return filled;
}

/**
 * Yield the NEW content past each transcript's cursor, one piece of whole lines
 * at a time, so a caller that uploads as it goes holds one piece in memory. A
 * large file yields several ScannedFiles, in order; each is what an upload pass
 * run at that moment would have sent, so the cursor may stop after any of them.
 * Files with no new lines (or only malformed new lines) are omitted. A file with
 * nothing to send is noted in `state.private`, for the caller to save.
 */
export function* scan(opts: ScanOptions): Generator<ScannedFile> {
	for (const filePath of listTranscripts(opts.projectsDir)) {
		let fd: number;
		try {
			// Sizes first: nearly every file has nothing new, and is never opened.
			const size = fs.statSync(filePath).size;
			if (size <= (opts.state.files[filePath]?.bytesUploaded ?? 0)) {
				continue;
			}
			const known = opts.state.private?.[filePath];
			if (
				known?.bytes === size &&
				!known.cwds.some((cwd) => allowedRemote(gitInfo(cwd).remote))
			) {
				continue;
			}
			fd = fs.openSync(filePath, "r");
		} catch {
			continue;
		}
		try {
			yield* scanFile(filePath, fd, opts);
		} finally {
			fs.closeSync(fd);
		}
	}
}

function* scanFile(
	filePath: string,
	fd: number,
	opts: ScanOptions,
): Generator<ScannedFile> {
	const { state, projectFilter, stop, windowBytes = WINDOW_BYTES } = opts;
	const cursor: FileCursor | undefined = state.files[filePath];
	const encodedDir = path.basename(path.dirname(filePath));

	let offset = cursor?.bytesUploaded ?? 0;
	let lines = cursor?.linesUploaded ?? 0;
	// Carried from piece to piece: where the session started, and the directory
	// the last record sat in, which a next record without a cwd inherits.
	let startPath: string | undefined;
	let lastCwd: string | undefined;
	// Counted in pieces that yielded nothing, reported with the next that does.
	let skippedLines = 0;
	let droppedRecords = 0;
	const cwds = new Set<string>();
	let yielded = false;

	const size = fs.fstatSync(fd).size;
	let want = windowBytes;
	while (offset < size && !stop?.has(filePath)) {
		const buf = Buffer.allocUnsafe(Math.min(want, size - offset));
		let read: number;
		try {
			read = readAt(fd, buf, offset);
		} catch {
			return;
		}

		// Only whole lines: bytes after the last newline are a line cut by the
		// piece's end, or one still being appended, and stay un-cursored.
		const consumedBytes = buf.subarray(0, read).lastIndexOf(10) + 1;
		if (consumedBytes === 0) {
			if (read < want) {
				break; // end of file: the last line is not complete yet
			}
			want *= 2; // one line longer than the piece
			continue;
		}
		want = windowBytes;
		const slice = buf.subarray(0, consumedBytes);
		offset += consumedBytes;

		const records: unknown[] = [];
		for (const line of slice.toString("utf8").split("\n").slice(0, -1)) {
			lines++;
			const trimmed = line.trim();
			if (trimmed.length === 0) {
				continue;
			}
			try {
				records.push(JSON.parse(trimmed) as unknown);
			} catch {
				skippedLines++;
			}
		}

		if (records.length === 0) {
			continue; // no parseable new records
		}

		startPath ??= pickProjectPath(records, encodedDir);
		let projectPathAbs = startPath;

		if (projectFilter && !projectPathAbs.includes(projectFilter)) {
			return;
		}

		// Privacy gate: Depot only keeps memory for git-remote-backed directories.
		// A directory with no `origin` remote may be a private scratch folder, so
		// records that sat in one must never leave this machine — dropped here,
		// per record, so a session that wandered into one still uploads the rest.
		// (The server enforces the same rule, but stopping here means the bytes
		// are never even sent.) A piece with nothing left is skipped entirely.
		const gated = gateRecordsByRemote(
			records,
			lastCwd ?? projectPathAbs,
			(cwd) => allowedRemote(gitInfo(cwd).remote),
		);
		lastCwd = gated.endCwd;
		for (const cwd of gated.cwds) {
			cwds.add(cwd);
		}
		droppedRecords += gated.dropped;
		if (gated.kept.length === 0) {
			continue;
		}

		// With DEPOT_REMOTES set, a start directory it does not list (or one with no
		// remote) must not leak its path or branch through the records kept from a
		// listed repo.
		if (
			process.env.DEPOT_REMOTES !== undefined &&
			!allowedRemote(gitInfo(projectPathAbs).remote)
		) {
			projectPathAbs = Object.keys(gated.remotes)[0] ?? projectPathAbs;
		}

		const branch = pickBranch(gated.kept) ?? gitInfo(projectPathAbs).branch;

		yielded = true;
		yield {
			filePath,
			providerSessionId: path.basename(filePath, ".jsonl"),
			projectPathAbs,
			remotes: gated.remotes,
			gitBranch: branch,
			sha256: crypto.createHash("sha256").update(slice).digest("hex"),
			records: gated.kept,
			droppedRecords,
			newBytesUploaded: offset,
			newLinesUploaded: lines,
			skippedLines,
		};
		skippedLines = 0;
		droppedRecords = 0;
	}

	if (!yielded) {
		state.private ??= {};
		state.private[filePath] = { bytes: size, cwds: [...cwds] };
	}
}
