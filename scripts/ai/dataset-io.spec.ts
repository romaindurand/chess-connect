import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, describe, expect, it } from 'vitest';

import type { TrainingSample } from '../../src/lib/server/ai/training';
import {
	appendSamplesNdjson,
	readDatasetHeader,
	streamSampleLines,
	writeSamplesNdjson
} from './dataset-io';

function makeSample(i: number): TrainingSample {
	return {
		encoded: [i / 1000, 0, 1],
		mctsDistribution: [1, 0],
		outcome: i % 2 === 0 ? 1 : -1
	};
}

describe('appendSamplesNdjson (replay buffer)', () => {
	let dir: string;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), 'ai-dataset-'));
	});

	afterEach(async () => {
		await rm(join(dir, 'samples.json'), { force: true }).catch(() => {});
	});

	async function file(): Promise<string> {
		return (await readFile(join(dir, 'samples.json'), 'utf8')).trim().split('\n');
	}

	it('creates the buffer when no file exists', async () => {
		const target = join(dir, 'samples.json');
		const result = await appendSamplesNdjson(target, [makeSample(0), makeSample(1)], 100);
		expect(result).toEqual({ keptExisting: 0, dropped: 0, added: 2, total: 2 });

		const header = await readDatasetHeader(target);
		expect(header.totalSamples).toBe(2);

		const count = await streamSampleLines(target, () => {});
		expect(count).toBe(2);
	});

	it('appends to an existing NDJSON buffer and keeps existing samples', async () => {
		const target = join(dir, 'samples.json');
		await writeSamplesNdjson(target, { summary: { source: 'old' } }, [makeSample(0)]);
		await appendSamplesNdjson(target, [makeSample(1), makeSample(2)], 100);

		const lines = await file();
		const samples = lines.slice(1).map((l) => JSON.parse(l) as TrainingSample);
		expect(samples.length).toBe(3);
		expect(samples[0].encoded[0]).toBe(0);
		expect(samples[2].encoded[0]).toBe(2 / 1000);

		const header = await readDatasetHeader(target);
		expect(header.totalSamples).toBe(3);
	});

	it('drops the oldest samples when exceeding maxSamples (FIFO)', async () => {
		const target = join(dir, 'samples.json');
		await writeSamplesNdjson(target, {}, [makeSample(0), makeSample(1), makeSample(2)]);
		const result = await appendSamplesNdjson(target, [makeSample(3), makeSample(4)], 4);

		expect(result).toEqual({ keptExisting: 2, dropped: 1, added: 2, total: 4 });

		const lines = await file();
		const samples = lines.slice(1).map((l) => JSON.parse(l) as TrainingSample);
		expect(samples.length).toBe(4);
		// oldest (index 0) dropped, remaining 1..4 kept
		expect(samples.map((s) => s.encoded[0])).toEqual([0.001, 0.002, 0.003, 0.004]);

		const header = await readDatasetHeader(target);
		expect(header.totalSamples).toBe(4);
	});

	it('caps at maxSamples without trimming when under the cap', async () => {
		const target = join(dir, 'samples.json');
		const result = await appendSamplesNdjson(target, [makeSample(0)], 50_000);
		expect(result).toEqual({ keptExisting: 0, dropped: 0, added: 1, total: 1 });
	});

	it('migrates a legacy whole-file JSON dataset while preserving its samples', async () => {
		const target = join(dir, 'samples.json');
		const legacy = {
			generatedFromGames: 2,
			samples: [makeSample(0), makeSample(1)],
			summary: { totalGames: 2 }
		};
		await writeFile(target, JSON.stringify(legacy, null, 2));
		const result = await appendSamplesNdjson(target, [makeSample(2)], 100);
		expect(result.added).toBe(1);
		expect(result.total).toBe(3);

		const samples: TrainingSample[] = [];
		await streamSampleLines(target, (s) => samples.push(s));
		expect(samples.length).toBe(3);
		expect(samples[0].encoded[0]).toBe(0);
		expect(samples[2].encoded[0]).toBe(2 / 1000);

		const header = await readDatasetHeader(target);
		expect(header.totalSamples).toBe(3);
	});
});
