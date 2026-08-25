/**
 * Streaming NDJSON I/O for large training datasets.
 *
 * Format:
 *   Line 1  : JSON header { version: 1, totalSamples: N, ...metadata }
 *   Line 2+ : one compact JSON sample per line
 *
 * Falls back to legacy whole-file JSON for files written before this format.
 */
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';

import type { TrainingSample } from '../../src/lib/server/ai/training';

export type DatasetHeader = Record<string, unknown>;

// ─── Write ────────────────────────────────────────────────────────────────────

/**
 * Write samples as NDJSON: one header line then one compact JSON line per sample.
 * Never builds the full dataset as a single string → supports any dataset size.
 */
export async function writeSamplesNdjson(
	path: string,
	header: DatasetHeader,
	samples: TrainingSample[]
): Promise<void> {
	mkdirSync(dirname(path), { recursive: true });
	const stream = createWriteStream(path);

	const { totalSamples, ...rest } = header;
	void totalSamples;
	stream.write(JSON.stringify({ version: 1, totalSamples: samples.length, ...rest }) + '\n');

	for (const sample of samples) {
		const flushed = stream.write(JSON.stringify(sample) + '\n');
		if (!flushed) {
			await new Promise<void>((res) => stream.once('drain', res));
		}
	}

	return new Promise<void>((resolve, reject) => {
		stream.end();
		stream.on('finish', resolve);
		stream.on('error', reject);
	});
}

/**
 * Append samples to an existing dataset buffer, dropping the oldest samples
 * when the total would exceed `maxSamples` (FIFO replay buffer).
 *
 * Reads the existing file (NDJSON or legacy whole-file JSON), merges the new
 * samples at the end, trims from the oldest, and rewrites the buffer in NDJSON
 * format with an up-to-date `totalSamples` header.
 *
 * Returns { keptExisting, dropped, added, total }.
 */
export async function appendSamplesNdjson(
	path: string,
	samples: TrainingSample[],
	maxSamples: number
): Promise<{ keptExisting: number; dropped: number; added: number; total: number }> {
	mkdirSync(dirname(path), { recursive: true });

	let existing: TrainingSample[] = [];
	if (existsSync(path)) {
		existing = loadExistingSamples(path);
	}

	const added = samples.length;
	const merged = [...existing, ...samples];
	const dropped = Math.max(0, merged.length - maxSamples);
	const keptExisting = Math.max(0, existing.length - dropped);
	const toWrite = merged.slice(dropped);

	const stream = createWriteStream(path);
	stream.write(
		JSON.stringify({
			version: 1,
			totalSamples: toWrite.length,
			buffer: { maxSamples, added, droppedAtTrim: dropped, lastAppendAt: new Date().toISOString() }
		}) + '\n'
	);

	for (const sample of toWrite) {
		const flushed = stream.write(JSON.stringify(sample) + '\n');
		if (!flushed) {
			await new Promise<void>((res) => stream.once('drain', res));
		}
	}

	await new Promise<void>((resolve, reject) => {
		stream.end();
		stream.on('finish', resolve);
		stream.on('error', reject);
	});

	return { keptExisting, dropped, added, total: toWrite.length };
}

/**
 * Load existing samples from either the legacy NDJSON / compact whole-file JSON
 * or the pretty-printed legacy JSON. Returns [] when nothing was found.
 */
function loadExistingSamples(path: string): TrainingSample[] {
	const raw = readFileSync(path, 'utf8');
	if (!raw.trim()) return [];

	// Whole-file JSON (legacy compact or pretty-printed).
	try {
		const parsed = JSON.parse(raw) as WithSamples;
		return parsed.samples ?? [];
	} catch {
		// not a single JSON document — fall through to NDJSON
	}

	// NDJSON: first line is a header, then one JSON per line.
	const lines = raw.split('\n');
	const samples: TrainingSample[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (!line) continue;
		try {
			const parsed = JSON.parse(line) as TrainingSample;
			// Skip the header line (it has no `encoded` array)
			if (Array.isArray((parsed as TrainingSample).encoded)) {
				samples.push(parsed);
			}
		} catch {
			// skip malformed
		}
	}
	return samples;
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

async function* readLines(path: string): AsyncGenerator<string> {
	const rl = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
	try {
		for await (const line of rl) {
			const trimmed = line.trim();
			if (trimmed) yield trimmed;
		}
	} finally {
		rl.close();
	}
}

type WithSamples = DatasetHeader & { samples?: TrainingSample[] };

function parseLegacyFile(path: string): { header: DatasetHeader; samples: TrainingSample[] } {
	const raw = JSON.parse(readFileSync(path, 'utf8')) as WithSamples;
	const { samples, ...rest } = raw;
	return { header: rest, samples: samples ?? [] };
}

// ─── Read: header only ────────────────────────────────────────────────────────

/**
 * Read only the header line without loading samples.
 * Useful when only metadata is needed (e.g. train.ts reading self-play metadata).
 */
export async function readDatasetHeader(path: string): Promise<DatasetHeader> {
	for await (const line of readLines(path)) {
		let parsed: DatasetHeader;
		try {
			parsed = JSON.parse(line) as DatasetHeader;
		} catch {
			// Multi-line pretty-printed legacy JSON
			return parseLegacyFile(path).header;
		}
		// NDJSON header or legacy compact JSON — strip the samples array if present
		const { samples: _s, ...rest } = parsed as WithSamples;
		void _s;
		return rest;
	}
	return {};
}

// ─── Read: stream samples ─────────────────────────────────────────────────────

/**
 * Stream samples one at a time without loading them all into memory.
 * Skips the NDJSON header line automatically.
 * Falls back to iterating the legacy samples array for old-format files.
 * Returns the actual number of samples streamed.
 */
export async function streamSampleLines(
	path: string,
	onSample: (sample: TrainingSample, index: number) => void
): Promise<number> {
	let isFirstLine = true;
	let isNdjson = false;
	let index = 0;

	for await (const line of readLines(path)) {
		if (isFirstLine) {
			isFirstLine = false;
			let parsed: DatasetHeader;
			try {
				parsed = JSON.parse(line) as DatasetHeader;
			} catch {
				// Multi-line legacy JSON
				const { samples } = parseLegacyFile(path);
				for (let i = 0; i < samples.length; i++) onSample(samples[i], i);
				return samples.length;
			}

			if (typeof parsed.version === 'number') {
				isNdjson = true;
				continue; // header line consumed, samples follow
			}

			// Compact legacy JSON (full file on one line)
			const samples = (parsed as WithSamples).samples ?? [];
			for (let i = 0; i < samples.length; i++) onSample(samples[i], i);
			return samples.length;
		}

		if (!isNdjson) break;

		try {
			onSample(JSON.parse(line) as TrainingSample, index++);
		} catch {
			// Skip malformed lines
		}
	}

	return index;
}

// ─── Read: all samples into memory ───────────────────────────────────────────

/**
 * Read all samples and header into memory (single pass).
 * For backward compat, handles both NDJSON and legacy whole-file JSON.
 * Avoid this for very large (> few hundred MB) files; prefer streamSampleLines.
 */
export async function readSamplesNdjson(
	path: string
): Promise<{ header: DatasetHeader; samples: TrainingSample[] }> {
	let header: DatasetHeader = {};
	let isFirstLine = true;
	let isNdjson = false;
	const samples: TrainingSample[] = [];

	for await (const line of readLines(path)) {
		if (isFirstLine) {
			isFirstLine = false;
			let parsed: DatasetHeader;
			try {
				parsed = JSON.parse(line) as DatasetHeader;
			} catch {
				return parseLegacyFile(path);
			}

			if (typeof parsed.version === 'number') {
				isNdjson = true;
				const { samples: _s, ...rest } = parsed as WithSamples;
				void _s;
				header = rest;
				continue;
			}

			// Compact legacy JSON
			const { samples: s, ...rest } = parsed as WithSamples;
			return { header: rest, samples: s ?? [] };
		}

		if (!isNdjson) break;

		try {
			samples.push(JSON.parse(line) as TrainingSample);
		} catch {
			// Skip malformed lines
		}
	}

	return { header, samples };
}
