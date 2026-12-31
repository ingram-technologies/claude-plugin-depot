/**
 * One upload pass: scan a piece of a file → upload it → advance the file's
 * cursor. The cursor advances ONLY after that piece's upload fully succeeds,
 * so the pass is idempotent and safe to interrupt.
 */

import type { Config } from "./config.ts";
import { resolveAccount, resolveMachine } from "./identity.ts";
import { scan } from "./scan.ts";
import { loadState, saveState, type StateFile } from "./state.ts";
import { uploadFile, type UploaderOptions } from "./upload.ts";

export type RunSummary = {
	scannedFiles: number;
	uploadedFiles: number;
	failedFiles: number;
	recordsSent: number;
	inserted: number;
	deduped: number;
	skippedLines: number;
	/** Records kept on this machine because their cwd has no git remote. */
	droppedRecords: number;
	dryRun: boolean;
	errors: string[];
};

export async function runOnce(
	config: Config,
	log: (msg: string) => void,
): Promise<RunSummary> {
	const machine = resolveMachine(config.stateDir);
	const account = resolveAccount(config.accountIdOverride);
	const state: StateFile = loadState(config.stateDir);

	const summary: RunSummary = {
		scannedFiles: 0,
		uploadedFiles: 0,
		failedFiles: 0,
		recordsSent: 0,
		inserted: 0,
		deduped: 0,
		skippedLines: 0,
		droppedRecords: 0,
		dryRun: config.flags.dryRun,
		errors: [],
	};

	if (config.flags.verbose) {
		log(`account: ${account.vendorAccountId} (source: ${account.source})`);
		log(`machine: ${machine.fingerprint.slice(0, 12)}… (${machine.os})`);
	}

	if (!config.flags.dryRun && !config.token) {
		summary.errors.push("DEPOT_TOKEN is not set");
		return summary;
	}

	const uploaderOpts: UploaderOptions = {
		depotUrl: config.depotUrl,
		token: config.token ?? "",
		machine,
		account,
		maxRecordsPerRequest: config.maxRecordsPerRequest,
		verbose: config.flags.verbose,
		log,
	};

	const seen = new Set<string>();
	// A refused piece stops its file: a later piece would move the cursor past it.
	const failed = new Set<string>();

	for (const file of scan({
		projectsDir: config.projectsDir,
		state,
		projectFilter: config.flags.project,
		stop: failed,
	})) {
		seen.add(file.filePath);
		summary.scannedFiles = seen.size;
		summary.skippedLines += file.skippedLines;
		summary.droppedRecords += file.droppedRecords;

		if (config.flags.dryRun) {
			summary.recordsSent += file.records.length;
			log(
				`[dry-run] ${file.providerSessionId}: ${file.records.length} new record(s)` +
					`${file.skippedLines > 0 ? `, ${file.skippedLines} malformed` : ""}` +
					` — ${file.projectPathAbs}`,
			);
			continue;
		}

		const result = await uploadFile(file, uploaderOpts);
		summary.recordsSent += result.recordsSent;

		if (!result.ok) {
			failed.add(file.filePath);
			summary.failedFiles = failed.size;
			summary.errors.push(
				`${file.providerSessionId}: ${result.error ?? "failed"}`,
			);
			if (config.flags.verbose) {
				log(`✗ ${file.providerSessionId}: ${result.error ?? "failed"}`);
			}
			continue; // cursor NOT advanced — retried next run
		}

		summary.inserted += result.inserted;
		summary.deduped += result.deduped;

		// Advance + persist the cursor immediately on success, so an
		// interrupt later in the pass never loses already-committed progress.
		state.files[file.filePath] = {
			bytesUploaded: file.newBytesUploaded,
			linesUploaded: file.newLinesUploaded,
			sha256OfLastUpload: file.sha256,
			lastRunAt: new Date().toISOString(),
		};
		saveState(config.stateDir, state);

		if (config.flags.verbose) {
			log(
				`✓ ${file.providerSessionId}: +${result.inserted} inserted, ` +
					`${result.deduped} deduped (${result.chunks} chunk(s))`,
			);
		}
	}

	if (!config.flags.dryRun) {
		summary.uploadedFiles = seen.size - failed.size;
		saveState(config.stateDir, state); // the private files the scan noted
	}
	return summary;
}

export function formatSummary(summary: RunSummary): string {
	if (summary.dryRun) {
		return (
			`dry-run: ${summary.scannedFiles} file(s), ${summary.recordsSent} new ` +
			`record(s) would be sent` +
			(summary.skippedLines > 0
				? `, ${summary.skippedLines} malformed skipped`
				: "")
		);
	}
	const parts = [
		`${summary.uploadedFiles}/${summary.scannedFiles} file(s) uploaded`,
		`${summary.inserted} inserted`,
		`${summary.deduped} deduped`,
	];
	if (summary.failedFiles > 0) {
		parts.push(`${summary.failedFiles} failed`);
	}
	if (summary.skippedLines > 0) {
		parts.push(`${summary.skippedLines} malformed skipped`);
	}
	if (summary.droppedRecords > 0) {
		parts.push(`${summary.droppedRecords} kept private (no git remote, or not in DEPOT_REMOTES)`);
	}
	return parts.join(", ");
}
