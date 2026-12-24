#!/usr/bin/env node
// `node scripts/crate-notices.mjs`: writes `licenses/crates/<program>.md`, the Rust crates linked into each native
// program below and the C libraries that come with them, with their licence texts. Needs cargo and the crates' sources
// (`cargo fetch`); run it when a Cargo.lock changes, then `pnpm notices`, which copies the files and refuses versions that
// Cargo.lock no longer has.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const skia = join(root, 'licenses', 'crates', 'skia');
const PROGRAMS = ['audio', 'raster', 'render', 'track'];
const LICENSE = /^(?:licen[cs]e|copying|notice|unlicense)(?:[-_.].*)?$/i;
/** Libraries inside the prebuilt Skia that skia-bindings links. */
const SKIA = [
	['Skia (with skcms)', 'https://skia.org', 'BSD-3-Clause', 'skia'],
	['FreeType', 'https://freetype.org', 'FTL', 'freetype'],
	['HarfBuzz', 'https://harfbuzz.github.io', 'MIT-Modern-Variant', 'harfbuzz'],
	['ICU and its data', 'https://icu.unicode.org', 'Unicode-3.0', 'icu'],
	['libjpeg-turbo', 'https://libjpeg-turbo.org', 'IJG AND BSD-3-Clause AND Zlib', 'libjpeg-turbo'],
	['libpng', 'http://www.libpng.org', 'libpng-2.0', 'libpng'],
	['zlib', 'https://zlib.net', 'Zlib', 'zlib'],
	['Expat', 'https://libexpat.github.io', 'MIT', 'expat'],
	['Wuffs', 'https://github.com/google/wuffs', 'Apache-2.0 OR MIT', 'wuffs'],
];

const cargo = (dir, ...args) =>
	execFileSync('cargo', args, {
		cwd: dir,
		encoding: 'utf8',
		maxBuffer: 1 << 28,
		stdio: ['ignore', 'pipe', 'inherit'],
	});
const table = (rows) => [
	'| Name | Version | Licence |',
	'|---|---|---|',
	...rows.map((r) => `| ${r.join(' | ')} |`),
];

for (const name of PROGRAMS) {
	const dir = join(root, 'native', name);
	const meta = JSON.parse(cargo(dir, 'metadata', '--format-version', '1', '--locked'));
	const linked = new Set(
		cargo(dir, 'tree', '-e', 'normal', '--prefix', 'none', '--locked', '--format', '{p}')
			.split('\n')
			.map((l) => /^(\S+) v(\S+)/.exec(l))
			.flatMap((m) => (m ? [`${m[1]}@${m[2]}`] : [])),
	);
	const crates = meta.packages
		.filter((p) => p.source && linked.has(`${p.name}@${p.version}`))
		.sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en'));
	// The same text often comes with many crates.
	const texts = new Map();
	const add = (text, who) => texts.set(text, [...(texts.get(text) ?? []), who]);
	for (const p of crates) {
		const from = dirname(p.manifest_path);
		const files = readdirSync(from)
			.filter((f) => LICENSE.test(f))
			.sort();
		// Of licences to choose from, MIT.
		const mit = /^(?!.*\bAND\b).*\bMIT\b/.test(p.license ?? '') ? files.filter((f) => /mit/i.test(f)) : [];
		for (const f of mit.length ? mit : files)
			add(readFileSync(join(from, f), 'utf8').replaceAll('\r\n', '\n').trim(), `${p.name} ${p.version}`);
	}
	const withSkia = crates.find((p) => p.name === 'skia-bindings');
	if (withSkia)
		for (const [title, , , file] of SKIA) add(readFileSync(join(skia, `${file}.txt`), 'utf8').trim(), title);
	const lines = [
		`# jasper-${name}`,
		'',
		...table(
			crates.map((p) => [p.name, p.version, (p.license ?? 'see its text').replace(/\s*\/\s*/g, ' OR ')]),
		),
		'',
		...(withSkia
			? [
					`Libraries built into Skia (skia-bindings ${withSkia.version}). This software is based in part on the work of the`,
					'FreeType Team and of the Independent JPEG Group.',
					'',
					...table(SKIA.map(([title, url, license]) => [`[${title}](${url})`, 'as in Skia', license])),
					'',
				]
			: []),
		...[...texts].flatMap(([text, who]) => [`Licence of ${who.join(', ')}:`, '', '```text', text, '```', '']),
	];
	const out = join(root, 'licenses', 'crates', `jasper-${name}.md`);
	writeFileSync(out, `${lines.join('\n').trimEnd()}\n`);
	console.log(`wrote ${out} (${crates.length} crates)`);
}
