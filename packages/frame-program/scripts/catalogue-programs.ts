// Every GLSL program the planner can hand to an executor, as {id, fragment, vertex?} lines, for a native GLES driver:
//   tsx packages/frame-program/scripts/catalogue-programs.ts > programs.jsonl
//   jasper-render compile < programs.jsonl
// Each GPU effect and transition is planned at its defaults and with each option and each flag changed alone. What
// planned no program, or was refused, is listed on stderr. The planner's own programs (placement, masks, blend modes,
// retiming, 3D layers, grading) follow.
import { writeSync } from 'node:fs';
import {
	applyTransaction,
	BLEND_MODES,
	buildRenderSnapshot,
	type Command,
	createCounterIdSource,
	createEmptyProject,
	defaultEffectRegistry,
	defaultRegistries,
	FLICKS_PER_SECOND,
	maskFragmentShader,
	type ParamSpec,
	type ParamValue,
	type RenderSnapshot,
	TRANSITION_SPECS,
} from '@jasper/project';
import { prepareRange } from '../src/index.ts';
import * as flow from '../src/shaders/flow.ts';
import * as layer from '../src/shaders/layer.ts';
import * as lut from '../src/shaders/lut.ts';
import * as classic from '../src/three-d/classic.ts';

const W = 320;
const H = 180;
const cmd = (c: Record<string, unknown>) => c as unknown as Command;
const video = (ref: string) =>
	cmd({
		type: 'media.register',
		ref,
		asset: {
			kind: 'video',
			fingerprint: `q1:${ref.slice(1).padStart(64, '0')}`,
			originalName: ref,
			sizeBytes: 1,
			container: 'mov,mp4',
			probe: {
				durationFlicks: 10 * FLICKS_PER_SECOND,
				startTimecode: null,
				streams: [
					{
						index: 0,
						type: 'video',
						codec: 'h264',
						width: W,
						height: H,
						pixelAspect: { num: 1, den: 1 },
						frameRate: { num: 30, den: 1 },
						pixelFormat: 'yuv420p',
						bitDepth: 8,
						color: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', range: 'tv' },
						browserDecodable: true,
					},
				],
				rotationDegrees: 0,
				hasAlpha: false,
				variableFrameRate: false,
			},
			locators: [{ type: 'url', url: `x:${ref}` }],
			derivation: null,
			importedAt: '2026-10-05T10:00:00.000Z',
		},
	});
const place = (mediaId: string, track: string, ref: string, at: number) =>
	cmd({
		type: 'clip.place',
		source: { mediaId },
		sourceRange: { in: { seconds: 2 }, out: { seconds: 8 } },
		at,
		tracks: { video: track },
		ref,
	});

function scene(commands: Command[]): RenderSnapshot {
	const ids = createCounterIdSource(1);
	const project = createEmptyProject({ ids, name: 'catalogue', preset: 'hd-720p-30' });
	const sequenceId = Object.keys(project.sequences)[0]!;
	const size = cmd({ type: 'sequence.updateSettings', sequenceId, settings: { width: W, height: H } });
	const { document, result } = applyTransaction(
		project,
		{ label: 'catalogue', origin: 'user', sequenceId, commands: [size, ...commands] },
		{ ids, now: () => '2026-10-08T00:00:00.000Z', revision: 0, registries: defaultRegistries() },
	);
	if (!result.ok) throw new Error(result.errors.map((e) => `${e.code} ${e.message}`).join('; '));
	return buildRenderSnapshot(document, sequenceId, {
		resolveMedia: (a) => ({
			url: '',
			proxyUrl: null,
			kind: a.kind,
			width: W,
			height: H,
			durationFlicks: a.probe.durationFlicks,
			hasAudio: false,
			rotation: 0,
		}),
		resolveFont: () => null,
	});
}

const programs = new Map<string, { id: string; fragment: string; vertex?: string }>();
const notes: string[] = [];

/** Plans two moments, with `params` laid over those of the one effect or transition called `id`. */
function plan(
	doc: RenderSnapshot,
	id: string,
	frames: readonly number[],
	params: Record<string, ParamValue>,
) {
	const steady = Object.fromEntries(
		Object.entries(params).map(([k, value]) => [k, { value, keyframes: [] }]),
	);
	const range = prepareRange(
		{
			...doc,
			videoTracks: doc.videoTracks.map((t) => ({
				...t,
				transitions: t.transitions?.map((x) => ({ ...x, params: { ...x.params, ...steady } })),
				clips: t.clips.map((c) => ({
					...c,
					effects: c.effects.map((e) => ({ ...e, params: { ...e.params, ...steady } })),
				})),
			})),
		},
		{ start: 0, end: 80, bakes: { picture: () => ({ refused: 'no pictures' }), key: () => '' } },
	);
	const refused = new Set(
		frames.flatMap((n) => range.frame(n).unsupported.map((u) => `${u.feature}: ${u.detail}`)),
	);
	for (const p of range.tables.programs) {
		const key = `${p.fragment}\0${p.vertex ?? ''}`;
		if (!programs.has(key))
			programs.set(key, { id: `${id} ${JSON.stringify(params)} #${programs.size}`, ...p });
	}
	return { refused, own: range.tables.shapes.some((s) => s.label.startsWith(id)) };
}

function variants(specs: readonly ParamSpec[]): Record<string, ParamValue>[] {
	return specs.flatMap((p): Record<string, ParamValue>[] => {
		if (p.type === 'boolean') return [{ [p.name]: !p.default }];
		if (p.type !== 'enum') return [];
		return (p.options ?? []).filter((o) => o !== p.default).map((o) => ({ [p.name]: o }));
	});
}

let planned = 0;
function every(id: string, specs: readonly ParamSpec[], frames: readonly number[], commands: Command[]) {
	try {
		const doc = scene([
			video('$a'),
			video('$b'),
			cmd({ type: 'track.add', kind: 'video', count: 1 }),
			...commands,
		]);
		let drawn = false;
		const refused = new Set<string>();
		for (const params of [{}, ...variants(specs)]) {
			const r = plan(doc, id, frames, params);
			drawn ||= r.own;
			for (const w of r.refused) refused.add(w);
			planned++;
		}
		for (const w of refused) notes.push(`${id}: ${w}`);
		if (specs.length && !drawn && !refused.size) notes.push(`${id}: no pass of its own`);
	} catch (e) {
		notes.push(`${id}: ${e instanceof Error ? e.message : String(e)}`);
	}
}

const effects = defaultEffectRegistry.list().filter((s) => s.appliesTo === 'video' && s.gpu && !s.internal);
for (const s of effects)
	every(
		s.id,
		s.params,
		[0, 12],
		[
			place('$b', 'V1', '$under', 0),
			place('$a', 'V2', '$clip', 0),
			cmd({ type: 'effect.add', target: { clipId: '$clip' }, effectId: s.id, ref: '$fx' }),
		],
	);
const transitions = TRANSITION_SPECS.filter((t) => t.appliesTo === 'video' && t.gpu);
for (const t of transitions)
	every(
		t.id,
		t.params ?? [],
		[33, 45],
		[
			place('$a', 'V1', '$clip', 0),
			place('$b', 'V1', '$next', 40),
			cmd({ type: 'transition.add', clipId: '$next', edge: 'in', effectId: t.id, duration: 20 }),
		],
	);

for (const mode of BLEND_MODES)
	every(
		`blend ${mode}`,
		[],
		[0],
		[
			place('$b', 'V1', '$under', 0),
			place('$a', 'V2', '$clip', 0),
			cmd({ type: 'clip.update', clipId: '$clip', patch: { blendMode: mode } }),
		],
	);
const own: Record<string, unknown> = {
	...flow,
	...layer,
	...lut,
	...classic,
	frameBlend: flow.frameBlendFs(true),
	flowInterp: flow.flowInterpFs(true),
	classicComposite: classic.classicCompositeFs(true),
	mask: maskFragmentShader(true),
};
for (const [id, fragment] of Object.entries(own))
	if (typeof fragment === 'string' && fragment.startsWith('#version') && !programs.has(`${fragment}\0`))
		programs.set(`${fragment}\0`, { id, fragment });

const out = Buffer.from([...programs.values()].map((p) => `${JSON.stringify(p)}\n`).join(''));
for (let at = 0; at < out.length; ) at += writeSync(1, out, at);
console.error(
	`${effects.length} effects and ${transitions.length} transitions, ${planned} parameter sets, ${programs.size} programs`,
);
for (const n of notes) console.error(`  ${n}`);
