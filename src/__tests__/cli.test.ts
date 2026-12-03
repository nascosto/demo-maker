// SPDX-License-Identifier: MIT
// Copyright (c) 2026 nascosto and the demo-maker contributors

import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vite-plus/test';

import { checkOut, failuresOf, main, readOverrides, readRunInfo, settleRun } from '../cli.ts';
import type { Timeline } from '../timeline.ts';
import { startServer, type TestServer } from './fixtures/server.ts';
import { tempDirs } from './tempDir.ts';

const tempDir = tempDirs();
let server: TestServer;

beforeAll(async () => {
	server = await startServer('after', 100);
});
afterAll(() => server.close());

/** What a command wrote to stdout and stderr, and what it returned or threw. */
const outputOf = async (run: () => Promise<unknown>) => {
	let stdout = '';
	let stderr = '';
	const out = vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
		stdout += String(chunk);
		return true;
	});
	const err = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => {
		stderr += String(chunk);
		return true;
	});
	try {
		return { result: await run().catch((error: unknown) => error), stdout, stderr };
	} finally {
		out.mockRestore();
		err.mockRestore();
	}
};

const timelineOf = (sideDir: string) =>
	JSON.parse(readFileSync(path.join(sideDir, 'timeline.json'), 'utf8')) as Timeline;

const dataOf = (html: string) =>
	JSON.parse(/<script id="demo-data" type="application\/json">(.*?)<\/script>/s.exec(html)![1]) as {
		rows: { status: string; aria: { noise: number } }[];
	};

describe('demo CLI', () => {
	it.each([
		[['gallery', 'before', '--out', 'gallery.html'], 'gallery takes <before dir> <after dir>'],
		[['shot', 'https://example.com'], '--out is required'],
		[['review', 'demo', '--base', 'url'], 'review takes no --base'],
		...['before', ':after', 'before:'].map(value => [
			['review', 'demo', '--gallery', value],
			`--gallery is <before dir>:<after dir>, not ${value}`,
		]),
	] as [string[], string][])('rejects invalid arguments %j', async (args, message) => {
		await expect(main(args)).rejects.toThrow(message);
	});

	it('records a demo, writes its report through review, then rebuilds it', async () => {
		const dir = tempDir('demo-cli-');
		const script = path.join(dir, 'demo.ts');
		writeFileSync(
			script,
			`import type { DemoScript } from '@slickrock/demo-maker/script';
export default {
	title: 'CLI',
	kind: 'feature',
	async run(demo) {
		await demo.goto('/');
		await demo.stop('start');
	},
} satisfies DemoScript;
`
		);
		writeFileSync(path.join(dir, 'stops.json'), JSON.stringify({ start: { caption: 'Hi' } }));
		const demoDir = path.join(dir, 'out');
		const run = path.join(demoDir, 'main', 'laptop');
		const { result, stdout } = await outputOf(() =>
			main(['record', script, '--after', server.url, '--out', demoDir])
		);
		expect(result).toBe(0);
		expect(stdout).toContain(`${run}\n`);
		expect(stdout).toContain(`Next: demo-maker review ${demoDir}`);
		expect(existsSync(path.join(run, 'demo', 'video.mp4'))).toBe(true);
		// Record makes no page: review does.
		expect(existsSync(path.join(run, 'report'))).toBe(false);
		expect(readOverrides(undefined, script)).toEqual({ start: { caption: 'Hi' } });

		const report = path.join(run, 'report', 'index.html');
		await expect(outputOf(() => main(['review', demoDir]))).resolves.toMatchObject({ result: 0 });
		expect(existsSync(path.join(demoDir, 'review.html'))).toBe(true);
		expect(readFileSync(report, 'utf8')).toContain('"caption":"Hi"');

		writeFileSync(
			path.join(dir, 'stops.json'),
			JSON.stringify({ start: { caption: 'Changed later' } })
		);
		await outputOf(() => main(['review', demoDir]));
		expect(readFileSync(report, 'utf8')).toContain('Changed later');

		writeFileSync(
			path.join(run, 'run.json'),
			JSON.stringify({ ...readRunInfo(run), label: 'kept label' })
		);
		await outputOf(() => main(['review', demoDir]));
		expect(readFileSync(report, 'utf8')).toContain('kept label');
	}, 60_000);

	it('records one clip with no before for a new feature', async () => {
		const dir = tempDir('demo-cli-feature-');
		const script = path.join(dir, 'demo.ts');
		writeFileSync(
			script,
			`export default {
	title: 'New',
	kind: 'feature',
	async run(demo) {
		await demo.goto('/');
		await demo.stop('seen-' + demo.side);
	},
};
`
		);
		const demoDir = path.join(dir, 'out');
		const run = path.join(demoDir, 'main', 'laptop');
		await expect(
			outputOf(() => main(['record', script, '--after', server.url, '--out', demoDir]))
		).resolves.toMatchObject({ result: 0 });
		expect(existsSync(path.join(run, 'demo', 'video.mp4'))).toBe(true);
		expect(existsSync(path.join(run, 'before'))).toBe(false);
		await outputOf(() => main(['review', demoDir]));
		const html = readFileSync(path.join(run, 'report', 'index.html'), 'utf8');
		expect(html).toContain('"compare":false');
		// The one clip is of the after app, so the script goes its after way.
		expect(html).toContain('seen-after');
		const share = path.join(dir, 'share');
		await outputOf(() => main(['share', demoDir, '--out', share]));
		expect(existsSync(path.join(share, 'main', 'laptop', 'demo.mp4'))).toBe(true);
	}, 60_000);

	it('records one run for each of --sizes, each with its size', async () => {
		const dir = tempDir('demo-cli-sizes-');
		const script = path.join(dir, 'demo.ts');
		writeFileSync(
			script,
			`export default { title: 'Sizes', kind: 'feature', async run(demo) { await demo.goto('/'); await demo.stop('on-' + demo.size.name); } };\n`
		);
		const demoDir = path.join(dir, 'out');
		const { result, stdout } = await outputOf(() =>
			main([
				'record',
				script,
				'--after',
				server.url,
				'--out',
				demoDir,
				'--part',
				'add-team',
				'--sizes',
				'laptop,phone',
			])
		);
		expect(result).toBe(0);
		for (const [size, viewport] of [
			['laptop', { width: 1280, height: 800 }],
			['phone', { width: 390, height: 844 }],
		] as const) {
			const run = path.join(demoDir, 'add-team', size);
			expect(stdout).toContain(`${run}\n`);
			expect(readRunInfo(run)).toMatchObject({ part: 'add-team', size, title: 'Sizes' });
			expect(readRunInfo(run).at).toMatch(/^\d{4}-\d\d-\d\dT/);
			const timeline = timelineOf(path.join(run, 'demo'));
			expect(timeline).toMatchObject({ size, viewport });
			expect(timeline.events.find(event => event.type === 'stop')).toMatchObject({
				name: `on-${size}`,
			});
		}
		expect(existsSync(path.join(demoDir, 'main'))).toBe(false);
	}, 120_000);

	it('tries a script on the --size asked for, and prints its stops', async () => {
		const dir = tempDir('demo-cli-try-');
		const script = path.join(dir, 'demo.ts');
		writeFileSync(
			script,
			`export default { title: 'Try', async run(demo) { await demo.goto('/'); await demo.stop('first'); await demo.stop('second'); } };\n`
		);
		const out = path.join(dir, 'run');
		const { result, stdout } = await outputOf(() =>
			main(['try', script, '--base', server.url, '--out', out, '--size', 'phone'])
		);
		expect(result).toBe(0);
		expect(stdout).toContain('Stops: first, second\n');
		expect(stdout).toContain(`${out}\n`);
		expect(timelineOf(path.join(out, 'demo'))).toMatchObject({
			size: 'phone',
			viewport: { width: 390, height: 844 },
			device: 'phone',
		});
		expect(readRunInfo(out).size).toBe('phone');
		expect(existsSync(`${out}.new`)).toBe(false);
	}, 60_000);

	it('starts a run from an empty folder, so an old side cannot join it', async () => {
		const dir = tempDir('demo-cli-');
		const script = path.join(dir, 'demo.ts');
		writeFileSync(
			script,
			`export default { title: 'Fresh', sizes: ['640x400'], async run(demo) { await demo.goto('/'); await demo.stop('start'); } };\n`
		);
		const out = path.join(dir, 'run');
		mkdirSync(path.join(out, 'before2'), { recursive: true });
		writeFileSync(path.join(out, 'source.json'), JSON.stringify({ script }));
		writeFileSync(path.join(out, 'before2', 'timeline.json'), '{}');
		await expect(
			outputOf(() => main(['try', script, '--base', server.url, '--out', out]))
		).resolves.toMatchObject({ result: 0 });
		expect(existsSync(path.join(out, 'before2'))).toBe(false);
	}, 60_000);

	it('refuses a file with no script', async () => {
		const dir = tempDir('demo-cli-');
		const script = path.join(dir, 'empty.ts');
		writeFileSync(script, 'export default {};\n');
		await expect(main(['try', script, '--base', server.url, '--out', dir])).rejects.toThrow(
			'must export default a demo script'
		);
	});

	it('prints usage and fails with no command', async () => {
		await expect(outputOf(() => main([]))).resolves.toMatchObject({ result: 1 });
	});

	it('prints usage and succeeds with --help', async () => {
		await expect(outputOf(() => main(['--help']))).resolves.toMatchObject({ result: 0 });
	});

	it('says when a demo folder holds no run', async () => {
		const nothing = path.join(tempDir('demo-cli-'), 'nothing');
		await expect(main(['review', nothing])).rejects.toThrow('holds no run');
		await expect(main(['share', nothing, '--out', `${nothing}-share`])).rejects.toThrow(
			'has no good run'
		);
		expect(existsSync(`${nothing}-share`)).toBe(false);
	});
});

describe('the run helpers a project runner uses', () => {
	const runIn = (folder: string, events: object[]) => {
		mkdirSync(path.join(folder, 'after'), { recursive: true });
		writeFileSync(path.join(folder, 'source.json'), '{}');
		writeFileSync(path.join(folder, 'after', 'timeline.json'), JSON.stringify({ events }));
	};

	it('keeps a good run in place when the next one fails, and replaces it with a good one', () => {
		const dir = tempDir('demo-helpers-');
		const out = path.join(dir, 'run');
		runIn(out, [{ type: 'stop', t: 1, name: 's', still: 'stops/s.webp', aria: 'aria/s.txt' }]);
		const failed = path.join(dir, 'run.new');
		runIn(failed, [{ type: 'fail', t: 2500, message: 'Timeout', detail: 'Call log' }]);
		expect(failuresOf(failed)).toEqual(['after stopped at 2.5 s: Timeout\nCall log']);
		expect(settleRun(failed, out, true)).toBe(`${out}.failed`);
		expect(failuresOf(out)).toEqual([]);

		const good = path.join(dir, 'run.new');
		runIn(good, [{ type: 'stop', t: 1, name: 's', still: 'stops/s.webp', aria: 'aria/s.txt' }]);
		expect(settleRun(good, out, false)).toBe(out);
		expect(existsSync(`${out}.failed`)).toBe(false);
	});
});

describe('demo CLI, with an earlier run', () => {
	it('refuses to record into a run folder of the older layout', async () => {
		const dir = tempDir('demo-cli-old-');
		const script = path.join(dir, 'demo.ts');
		writeFileSync(
			script,
			"export default { title: 'T', kind: 'feature', async run(demo) { await demo.goto('/'); await demo.stop('s'); } };\n"
		);
		const old = path.join(dir, 'run');
		mkdirSync(path.join(old, 'demo'), { recursive: true });
		writeFileSync(path.join(old, 'source.json'), '{}');
		writeFileSync(path.join(old, 'demo', 'timeline.json'), '{}');
		await expect(main(['record', script, '--after', server.url, '--out', old])).rejects.toThrow(
			/run folder of an older version/
		);
		expect(existsSync(path.join(old, 'main'))).toBe(false);
	});

	const GOOD = `export default { title: 'Good', kind: 'feature', async run(demo) { await demo.goto('/'); await demo.stop('start'); } };\n`;

	/** A folder with a script and a good run of it in `<demo>/main/laptop`. */
	const withRun = async () => {
		const dir = tempDir('demo-cli-');
		const script = path.join(dir, 'demo.ts');
		writeFileSync(script, GOOD);
		const demoDir = path.join(dir, 'out');
		const { result } = await outputOf(() =>
			main(['record', script, '--after', server.url, '--out', demoDir])
		);
		expect(result).toBe(0);
		const run = path.join(demoDir, 'main', 'laptop');
		return { dir, script, demoDir, run };
	};

	/** What a run folder holds that a new run would change. */
	const stateOf = (run: string) =>
		readFileSync(path.join(run, 'run.json'), 'utf8') +
		readFileSync(path.join(run, 'demo', 'timeline.json'), 'utf8');

	it('touches nothing when the command, a flag or a value is wrong', async () => {
		const { script, demoDir, run } = await withRun();
		const before = stateOf(run);
		for (const args of [
			['recrod', script, '--after', server.url, '--out', demoDir],
			['try', script, '--out', run],
			['try', script, '--base', server.url, '--out', run, '--codec', 'vp9'],
			['try', script, '--base', server.url, '--out', run, '--side', '..'],
			['try', script, '--base', server.url, '--out', run, '--side', ''],
			['try', script, '--base', server.url, '--out', run, '--size', 'huge'],
			['record', script, '--out', demoDir],
			['record', script, '--after', server.url, '--out', demoDir, '--sizes', 'laptop,huge'],
			['record', script, '--after', server.url, '--out', demoDir, '--sizes', ','],
			['record', script, '--after', server.url, '--out', demoDir, '--part', '../main'],
			['record', script, '--after', server.url, '--out', demoDir, '--device', 'phone'],
			['record', script, '--after', server.url, '--out', demoDir, '--size', 'phone'],
			['record', script, '--after', server.url, '--out', demoDir, '--sizes', 'toString'],
			['shot', server.url, '--out', path.join(demoDir, 'a.png'), '--sizes', 'phone'],
		]) {
			const { result } = await outputOf(() => main(args));
			expect(result === 1 || result instanceof Error, args.join(' ')).toBe(true);
			expect(stateOf(run), args.join(' ')).toBe(before);
			expect(existsSync(`${run}.new`), args.join(' ')).toBe(false);
		}
	}, 120_000);

	it('refuses an --out that holds files of something else', async () => {
		const dir = tempDir('demo-cli-');
		const script = path.join(dir, 'demo.ts');
		writeFileSync(script, GOOD);
		mkdirSync(path.join(dir, 'demo'));
		writeFileSync(path.join(dir, 'demo', 'keep.ts'), 'keep');
		await expect(main(['try', script, '--base', server.url, '--out', dir])).rejects.toThrow(
			'which a run does not make'
		);
		expect(readFileSync(path.join(dir, 'demo', 'keep.ts'), 'utf8')).toBe('keep');
		// A run folder of a demo is checked the same way.
		const run = path.join(dir, 'out', 'main', 'laptop');
		mkdirSync(run, { recursive: true });
		writeFileSync(path.join(run, 'notes.txt'), 'keep');
		await expect(
			main(['record', script, '--after', server.url, '--out', path.join(dir, 'out')])
		).rejects.toThrow('holds notes.txt, which a run does not make');
		expect(readFileSync(path.join(run, 'notes.txt'), 'utf8')).toBe('keep');
	});

	it('keeps the last good run when a run fails, and says why in full', async () => {
		const { dir, demoDir, run } = await withRun();
		const good = stateOf(run);
		// A file of its own: an import is cached by its path.
		const bad = path.join(dir, 'bad.ts');
		writeFileSync(
			bad,
			`export default { title: 'Bad', kind: 'feature', async run(demo) { await demo.goto('/'); await demo.stop('start'); await demo.page.locator('#nothing-here').click({ timeout: 300 }); } };\n`
		);
		const { result, stderr, stdout } = await outputOf(() =>
			main(['record', bad, '--after', server.url, '--out', demoDir])
		);
		expect(result).toBe(1);
		expect(stderr).toContain('demo stopped at');
		expect(stderr).toContain('#nothing-here');
		expect(stderr).toContain(`the last good run stays in ${run}`);
		expect(stdout).toContain(`${run}.failed\n`);
		expect(stateOf(run)).toBe(good);
		expect(failuresOf(`${run}.failed`)).toHaveLength(1);
		expect(existsSync(`${run}.new`)).toBe(false);
	}, 120_000);

	it('replaces a failed run with the next one, and drops the old failure after a good run', async () => {
		const { dir, script, demoDir, run } = await withRun();
		const bad = path.join(dir, 'bad2.ts');
		writeFileSync(
			bad,
			`export default { title: 'Bad', kind: 'feature', async run(demo) { await demo.goto('/'); await demo.page.locator('#nothing-here').click({ timeout: 300 }); } };\n`
		);
		await outputOf(() => main(['record', bad, '--after', server.url, '--out', demoDir]));
		expect(existsSync(`${run}.failed`)).toBe(true);
		await expect(
			outputOf(() => main(['record', script, '--after', server.url, '--out', demoDir]))
		).resolves.toMatchObject({ result: 0 });
		expect(existsSync(`${run}.failed`)).toBe(false);
		// A run that failed is no good run to keep: the next failure replaces it.
		const other = path.join(dir, 'other');
		await outputOf(() => main(['record', bad, '--after', server.url, '--out', other]));
		const { stderr } = await outputOf(() =>
			main(['record', bad, '--after', server.url, '--out', other])
		);
		expect(stderr).not.toContain('the last good run stays');
		expect(existsSync(path.join(other, 'main', 'laptop'))).toBe(true);
		expect(existsSync(path.join(other, 'main', 'laptop.failed'))).toBe(false);
	}, 180_000);

	it('refuses a run folder that also holds the script, as an older version allowed', async () => {
		const { dir, demoDir, run } = await withRun();
		writeFileSync(path.join(run, 'demo.ts'), GOOD);
		await expect(
			main(['record', path.join(run, 'demo.ts'), '--after', server.url, '--out', demoDir])
		).rejects.toThrow('holds demo.ts, which a run does not make');
		await expect(
			main(['try', path.join(run, 'demo.ts'), '--base', server.url, '--out', run])
		).rejects.toThrow('holds demo.ts, which a run does not make');
		expect(existsSync(path.join(run, 'demo.ts'))).toBe(true);
		// A hidden file such as .DS_Store does not count.
		const plain = path.join(dir, 'plain');
		mkdirSync(plain);
		writeFileSync(path.join(plain, '.DS_Store'), '');
		expect(() => checkOut(plain)).not.toThrow();
		expect(() => checkOut(process.cwd())).toThrow("holds this shell's folder");
	}, 60_000);

	it('tries --side before as one clip that the script sees as before', async () => {
		const dir = tempDir('demo-cli-');
		const script = path.join(dir, 'side.ts');
		writeFileSync(
			script,
			`export default { title: 'Side', sizes: ['640x400'], async run(demo) { await demo.goto('/'); await demo.stop(demo.side); } };\n`
		);
		const out = path.join(dir, 'run');
		await expect(
			outputOf(() => main(['try', script, '--base', server.url, '--out', out, '--side', 'before']))
		).resolves.toMatchObject({ result: 0 });
		const timeline = timelineOf(path.join(out, 'demo'));
		expect(timeline.events.find(event => event.type === 'stop')).toMatchObject({
			name: 'before',
		});
	}, 60_000);

	it('keeps a symlinked --out a symlink, and records where it points', async () => {
		const dir = tempDir('demo-cli-');
		const script = path.join(dir, 'demo.ts');
		writeFileSync(script, GOOD);
		const real = path.join(dir, 'real');
		const link = path.join(dir, 'link');
		symlinkSync(real, link);
		mkdirSync(real);
		await expect(
			outputOf(() => main(['record', script, '--after', server.url, '--out', link]))
		).resolves.toMatchObject({ result: 0 });
		expect(lstatSync(link).isSymbolicLink()).toBe(true);
		expect(existsSync(path.join(real, 'main', 'laptop', 'demo', 'video.mp4'))).toBe(true);

		const tryReal = path.join(dir, 'try-real');
		const tryLink = path.join(dir, 'try-link');
		symlinkSync(tryReal, tryLink);
		mkdirSync(tryReal);
		await expect(
			outputOf(() => main(['try', script, '--base', server.url, '--out', tryLink]))
		).resolves.toMatchObject({ result: 0 });
		expect(lstatSync(tryLink).isSymbolicLink()).toBe(true);
		expect(existsSync(path.join(tryReal, 'demo', 'video.mp4'))).toBe(true);
	}, 120_000);
});

describe('demo CLI, a change with a noise run', () => {
	it('shows the noise run to the script as before, the side it repeats', async () => {
		const dir = tempDir('demo-cli-');
		const script = path.join(dir, 'demo.ts');
		writeFileSync(
			script,
			`export default { title: 'Sides', sizes: ['640x400'], async run(demo) { if (demo.side !== 'before' && demo.side !== 'after') { throw new Error('side ' + demo.side); } await demo.goto('/'); await demo.stop('start'); } };\n`
		);
		const demoDir = path.join(dir, 'out');
		await expect(
			outputOf(() =>
				main(['record', script, '--before', server.url, '--after', server.url, '--out', demoDir])
			)
		).resolves.toMatchObject({ result: 0 });
		const noise = timelineOf(path.join(demoDir, 'main', '640x400', 'before2'));
		expect(noise.events.some(event => event.type === 'fail')).toBe(false);
	}, 180_000);

	it('records the noise run of a change, and its masking reaches the report', async () => {
		const dir = tempDir('demo-cli-');
		const script = path.join(dir, 'demo.ts');
		// The heading reads and looks different on every run, like a clock. Its
		// text is hidden: glyphs of another width would change pixels outside it.
		writeFileSync(
			script,
			`export default { title: 'Clock', sizes: ['640x400'], async run(demo) { await demo.goto('/'); await demo.page.evaluate(() => { const h1 = document.querySelector('h1'); const c = () => Math.floor(Math.random() * 256); h1.textContent = 'Now ' + Math.random(); h1.style.color = 'transparent'; h1.style.background = 'rgb(' + c() + ',' + c() + ',' + c() + ')'; }); await demo.stop('start'); } };\n`
		);
		const demoDir = path.join(dir, 'out');
		const run = path.join(demoDir, 'main', '640x400');
		await expect(
			outputOf(() =>
				main(['record', script, '--before', server.url, '--after', server.url, '--out', demoDir])
			)
		).resolves.toMatchObject({ result: 0 });
		expect(existsSync(path.join(run, 'before2', 'timeline.json'))).toBe(true);
		await expect(outputOf(() => main(['review', demoDir]))).resolves.toMatchObject({ result: 0 });
		const data = dataOf(readFileSync(path.join(run, 'report', 'index.html'), 'utf8'));
		expect(data.rows[0].status).toBe('unchanged');
		expect(data.rows[0].aria.noise).toBeGreaterThan(0);
	}, 180_000);
});
