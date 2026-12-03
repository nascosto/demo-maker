// SPDX-License-Identifier: MIT
// Copyright (c) 2026 nascosto and the demo-maker contributors

import { execFile, execFileSync, spawn } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it, vi } from 'vite-plus/test';

import {
	branchSlug,
	demoDir,
	demoHome,
	markMerged,
	readMeta,
	recordRun,
	runDir,
	runKey,
	type RunMeta,
	statusOf,
	writeIndex,
	writeStatus,
} from '../store.ts';
import { tempDirs } from './tempDir.ts';

const tempDir = tempDirs();

const run = (key: string, over: Partial<RunMeta> = {}): RunMeta => ({
	key,
	main: 'a'.repeat(40),
	branch: 'b'.repeat(40),
	after: 'c'.repeat(40),
	tree: 't1',
	trial: true,
	at: '2026-11-30T10:00:00Z',
	title: 'Team levels',
	...over,
});

describe('store', () => {
	it('keys a run by its main and branch commits', () => {
		expect(runKey('a1b2c3d4e5', 'f6e7d8c9b0')).toBe('a1b2c3d-f6e7d8c');
		expect(branchSlug('feat/team-levels')).toBe('feat--team-levels');
		expect(branchSlug('feat/x')).not.toBe(branchSlug('feat-x'));
		expect(branchSlug('feat/x')).not.toBe(branchSlug('feat--x'));
		expect(branchSlug('a-/b')).not.toBe(branchSlug('a/-b'));
		expect(demoHome({ DEMO_HOME: '/x' })).toBe('/x');
	});

	it('keeps a branch named only of dots inside the store home', () => {
		const home = tempDir('demo-store-');
		for (const branch of ['.', '..', '...', '']) {
			const dir = demoDir(home, branch);
			expect(path.dirname(dir)).toBe(home);
			expect(path.basename(dir)).not.toMatch(/^\.*$/);
			recordRun(home, branch, run('k1'));
			expect(readMeta(home, branch)!.branch).toBe(branch);
		}
	});

	it('adds runs and replaces a run with the same key', () => {
		const home = tempDir('demo-store-');
		recordRun(home, 'feat/a', run('k1'));
		recordRun(home, 'feat/a', run('k2'));
		recordRun(home, 'feat/a', run('k1', { title: 'Again' }));
		const meta = readMeta(home, 'feat/a')!;
		expect(meta.runs.map(r => [r.key, r.title])).toEqual([
			['k2', 'Team levels'],
			['k1', 'Again'],
		]);
		expect(runDir(home, 'feat/a', 'k1')).toBe(path.join(home, 'feat--a', 'runs', 'k1'));
	});

	it('keeps two branches with similar names apart', () => {
		const home = tempDir('demo-store-');
		recordRun(home, 'feat/x', run('k1'));
		expect(markMerged(home, 'feat--x', { sha: 'm', tree: 't', pr: 9 })).toBeUndefined();
		recordRun(home, 'feat--x', run('k2'));
		markMerged(home, 'feat--x', { sha: 'm', tree: 't', pr: 9 });
		expect(readMeta(home, 'feat/x')!.runs.map(r => r.key)).toEqual(['k1']);
		expect(readMeta(home, 'feat/x')!.merged).toBeUndefined();
		expect(readMeta(home, 'feat--x')!.runs.map(r => r.key)).toEqual(['k2']);
		expect(readMeta(home, 'feat--x')!.merged?.pr).toBe(9);
	});

	it('keeps using the folders of a store made with the older slugs', () => {
		const home = tempDir('demo-store-');
		// The older slug of both `feat--x` and `feat/x` was `feat--x`, and that of
		// `feat/ü` was `feat---`.
		const old = (folder: string, branch: string) => {
			mkdirSync(path.join(home, folder));
			writeFileSync(
				path.join(home, folder, 'meta.json'),
				JSON.stringify({ branch, runs: [run('old')] })
			);
		};
		old('feat--x', 'feat--x');
		old('feat---', 'feat/ü');
		recordRun(home, 'feat--x', run('k1'));
		recordRun(home, 'feat/ü', run('k1'));
		expect(demoDir(home, 'feat--x')).toBe(path.join(home, 'feat--x'));
		expect(demoDir(home, 'feat/ü')).toBe(path.join(home, 'feat---'));
		expect(readMeta(home, 'feat/ü')!.runs.map(r => r.key)).toEqual(['old', 'k1']);

		recordRun(home, 'feat/x', run('k2'));
		expect(demoDir(home, 'feat/x')).not.toBe(path.join(home, 'feat--x'));
		expect(readMeta(home, 'feat/x')!.runs.map(r => r.key)).toEqual(['k2']);
		expect(readMeta(home, 'feat--x')!.runs.map(r => r.key)).toEqual(['old', 'k1']);
		const html = readFileSync(writeIndex(home), 'utf8');
		expect(html).toContain(`${path.basename(demoDir(home, 'feat/x'))}/runs/k2/report/index.html`);
		expect(html).toContain('feat---/runs/k1/report/index.html');
	});

	it('refuses a folder that holds the demo of another branch', () => {
		const home = tempDir('demo-store-');
		const dir = demoDir(home, 'feat--y');
		mkdirSync(dir);
		writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ branch: 'other', runs: [] }));
		expect(demoDir(home, 'feat--y')).toBe(dir);
		expect(readMeta(home, 'feat--y')).toBeUndefined();
		expect(() => recordRun(home, 'feat--y', run('k1'))).toThrow(`${dir} holds the demo of other`);
		expect(markMerged(home, 'feat--y', { sha: 'm', tree: 't' })).toBeUndefined();
		expect(JSON.parse(readFileSync(path.join(dir, 'meta.json'), 'utf8')).branch).toBe('other');
	});

	it('gives no stale warning for a run of explicit commits', () => {
		const meta = { branch: 'feat/a', runs: [run('k1', { explicit: true })] };
		expect(statusOf(meta, meta.runs[0], { main: 'z', branch: 'y' })).toEqual({});
	});

	it('warns when main or the branch moved after a run', () => {
		const meta = { branch: 'feat/a', runs: [run('k1')] };
		expect(statusOf(meta, meta.runs[0], { main: 'a'.repeat(40), branch: 'b'.repeat(40) })).toEqual(
			{}
		);
		expect(statusOf(meta, meta.runs[0], { main: 'z', branch: 'y' })).toEqual({
			stale: ['main', 'the branch'],
		});
	});

	it('marks the run whose tree equals the merge tree as merged', () => {
		const home = tempDir('demo-store-');
		recordRun(home, 'feat/a', run('k1', { tree: 'old' }));
		recordRun(home, 'feat/a', run('k2', { tree: 'merged-tree' }));
		recordRun(home, 'feat/a', run('k3', { tree: 'merged-tree', trial: false }));
		markMerged(home, 'feat/a', {
			sha: 'm'.repeat(40),
			tree: 'merged-tree',
			pr: 1504,
		});
		// A run of the merge's own commit, recorded after the merge.
		recordRun(home, 'feat/a', run('k4', { tree: 'merged-tree', trial: false, explicit: true }));
		const meta = readMeta(home, 'feat/a')!;
		const asShown = 'Merged (#1504) as shown: the merge has the tree of this run.';
		expect(meta.runs.map(r => statusOf(meta, r).merged === asShown)).toEqual([
			false,
			true,
			true,
			true,
		]);
		expect(statusOf(meta, meta.runs[0]).merged).toContain('main moved after this run');
		expect(markMerged(home, 'feat/none', { sha: 'x', tree: 'y' })).toBeUndefined();
	});

	it('writes a status file that a report reads', () => {
		const home = tempDir('demo-store-');
		recordRun(home, 'feat/a', run('k1'));
		mkdirSync(runDir(home, 'feat/a', 'k1'), { recursive: true });
		writeStatus(home, 'feat/a', { main: 'z' });
		expect(readFileSync(path.join(runDir(home, 'feat/a', 'k1'), 'status.js'), 'utf8')).toBe(
			'window.DEMO_STATUS = {"stale":["main"]};\n'
		);
	});

	it('lists the other demos when one meta file does not parse', () => {
		const home = tempDir('demo-store-');
		recordRun(home, 'feat/good', run('k1', { title: 'Good' }));
		mkdirSync(path.join(home, 'torn'));
		writeFileSync(path.join(home, 'torn', 'meta.json'), '{"branch": "feat/torn", "ru');
		mkdirSync(path.join(home, 'empty'));
		writeFileSync(path.join(home, 'empty', 'meta.json'), '');
		const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
		try {
			expect(readFileSync(writeIndex(home), 'utf8')).toContain('>Good<');
			expect(warn.mock.calls.map(call => String(call[0]).split(':')[1])).toEqual(
				expect.arrayContaining([' skipped torn', ' skipped empty'])
			);
		} finally {
			warn.mockRestore();
		}
	});

	it('loses no run when several processes record runs at once', async () => {
		const home = tempDir('demo-store-');
		const store = fileURLToPath(new URL('../store.ts', import.meta.url));
		const writer = path.join(home, 'writer.mjs');
		writeFileSync(
			writer,
			`import { recordRun } from ${JSON.stringify(store)};
const [home, writer] = process.argv.slice(2);
for (let i = 0; i < 50; i++) {
	recordRun(home, 'feat/busy', { key: writer + '-' + i, main: 'a', branch: 'b', after: 'c', tree: 't', trial: true, at: '2026-11-30T10:00:00Z', title: 'Busy' });
}
`
		);
		await Promise.all(
			Array.from({ length: 8 }, (_, index) =>
				promisify(execFile)(process.execPath, [writer, home, `w${index}`])
			)
		);
		const meta = JSON.parse(
			readFileSync(path.join(demoDir(home, 'feat/busy'), 'meta.json'), 'utf8')
		) as { runs: RunMeta[] };
		expect(meta.runs).toHaveLength(400);
		expect(readdirSync(demoDir(home, 'feat/busy'))).toEqual(['meta.json']);
	});

	it('takes over the lock of a process that is gone, or of one that is too old', () => {
		const home = tempDir('demo-store-');
		recordRun(home, 'feat/a', run('k1'));
		const lock = path.join(demoDir(home, 'feat/a'), 'meta.json.lock');
		const gone = Number(
			execFileSync(process.execPath, ['-p', 'process.pid'], { encoding: 'utf8' })
		);
		writeFileSync(lock, `${hostname()} ${gone} token`);
		recordRun(home, 'feat/a', run('k2'));
		writeFileSync(lock, `${hostname()} ${process.ppid} token`);
		utimesSync(lock, 0, 0);
		recordRun(home, 'feat/a', run('k3'));
		writeFileSync(lock, '');
		utimesSync(lock, 0, 0);
		markMerged(home, 'feat/a', { sha: 'm', tree: 't' });
		expect(readMeta(home, 'feat/a')!.runs.map(r => r.key)).toEqual(['k1', 'k2', 'k3']);
		expect(readMeta(home, 'feat/a')!.merged?.sha).toBe('m');
		expect(readdirSync(demoDir(home, 'feat/a'))).toEqual(['meta.json']);
	});

	it('keeps the store in ~/demos unless DEMO_HOME names another folder', () => {
		expect(demoHome({})).toBe(path.join(homedir(), 'demos'));
	});

	it('refuses a meta.json that is not the meta of a demo', () => {
		const home = tempDir('demo-store-');
		const dir = demoDir(home, 'feat/a');
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, 'meta.json'), '{"name": "not a demo"}');
		// The folder has no owner that the store can read, so it is still the branch's.
		expect(demoDir(home, 'feat/a')).toBe(dir);
		expect(() => readMeta(home, 'feat/a')).toThrow(/is not the meta of a demo/);
	});

	it('refuses a run with no time, or a title that is not text', () => {
		const home = tempDir('demo-store-');
		const { at: _at, ...timeless } = run('k1');
		expect(() => recordRun(home, 'feat/a', timeless as RunMeta)).toThrow(/has no time/);
		expect(() => recordRun(home, 'feat/a', run('k1', { title: 5 as unknown as string }))).toThrow(
			/is not text/
		);
		expect(existsSync(path.join(demoDir(home, 'feat/a'), 'meta.json'))).toBe(false);
	});

	it('waits for a live holder of the lock, and records its run once the lock is free', async () => {
		const home = tempDir('demo-store-');
		recordRun(home, 'feat/a', run('k1'));
		const lock = path.join(demoDir(home, 'feat/a'), 'meta.json.lock');
		writeFileSync(lock, `${hostname()} ${process.pid} held`);
		const freer = spawn(
			process.execPath,
			// The path goes as an argument, not into the code.
			['-e', "setTimeout(() => require('fs').rmSync(process.argv[1]), 300)", lock],
			{ stdio: 'ignore' }
		);
		const started = Date.now();
		recordRun(home, 'feat/a', run('k2'));
		expect(Date.now() - started).toBeGreaterThanOrEqual(250);
		expect(readMeta(home, 'feat/a')!.runs.map(r => r.key)).toEqual(['k1', 'k2']);
		await new Promise(resolve => freer.on('exit', resolve));
	});

	it.skipIf(process.getuid?.() === 0)('fails with the reason when it cannot make the lock', () => {
		const home = tempDir('demo-store-');
		recordRun(home, 'feat/a', run('k1'));
		const dir = demoDir(home, 'feat/a');
		chmodSync(dir, 0o555);
		try {
			expect(() => recordRun(home, 'feat/a', run('k2'))).toThrow(/EACCES/);
		} finally {
			chmodSync(dir, 0o755);
		}
		expect(readMeta(home, 'feat/a')!.runs.map(r => r.key)).toEqual(['k1']);
	});

	it('says a run merged with no pull request number when the merge has none', () => {
		const home = tempDir('demo-store-');
		recordRun(home, 'feat/a', run('k1'));
		const meta = markMerged(home, 'feat/a', { sha: 'm'.repeat(40), tree: 't1' })!;
		expect(statusOf(meta, meta.runs[0])).toEqual({
			merged: 'Merged as shown: the merge has the tree of this run.',
		});
	});

	it('writes no status for a branch with no demo, or for a run whose folder is gone', () => {
		const home = tempDir('demo-store-');
		writeStatus(home, 'feat/none');
		recordRun(home, 'feat/a', run('k1'));
		writeStatus(home, 'feat/a');
		expect(existsSync(runDir(home, 'feat/a', 'k1'))).toBe(false);
		expect(readdirSync(demoDir(home, 'feat/a'))).toEqual(['meta.json']);
	});

	it('lists the newest run of a demo with its verdict, its merge and its older runs', () => {
		const home = tempDir('demo-store-');
		const verdict = {
			unchanged: 1,
			explained: 2,
			unexplained: 0,
			added: 3,
			removed: 4,
			unreached: 5,
		};
		recordRun(home, 'feat/a', run('newer', { at: '2026-11-30T12:00:00Z', verdict }));
		recordRun(home, 'feat/a', run('older', { at: '2026-11-30T09:00:00Z' }));
		markMerged(home, 'feat/a', { sha: 'm'.repeat(40), tree: 't1', pr: 12 });
		recordRun(home, 'feat/b', run('single', { title: 'Single' }));
		const html = readFileSync(writeIndex(home), 'utf8');
		expect(html).toContain(
			'1 unchanged, 2 explained, 0 no reason, 3 new, 4 removed, 5 not reached'
		);
		expect(html).toContain('<td>Merged #12</td>');
		expect(html).toContain('>older</a>');
		expect(html).toContain('<td>2026-11-30 12:00</td>');
		expect(html).toContain('Single clip');
		expect(html).toContain('<td>Open</td>');
	});

	it('lists every demo, newest first, with escaped titles', () => {
		const home = tempDir('demo-store-');
		recordRun(home, 'feat/old', run('k1', { at: '2026-11-01T00:00:00Z', title: 'Old' }));
		recordRun(home, 'feat/new', run('k2', { at: '2026-11-29T00:00:00Z', title: '<b>New</b>' }));
		const html = readFileSync(writeIndex(home), 'utf8');
		expect(html.indexOf('&lt;b&gt;New')).toBeGreaterThan(0);
		expect(html.indexOf('&lt;b&gt;New')).toBeLessThan(html.indexOf('>Old<'));
		expect(html).toContain('feat--new/runs/k2/report/index.html');
	});
});
