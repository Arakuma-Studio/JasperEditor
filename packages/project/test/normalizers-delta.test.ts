import { produce } from 'immer';
import { describe, expect, it } from 'vitest';
import { normalizedBase } from '../src/commands/draft-read.ts';
import { Harness } from './helpers.ts';

describe('synthetic references', () => {
	it('keep a synthetic its project item still uses when its last clip goes', () => {
		const h = new Harness({ seed: 9 });
		h.ok([{ type: 'synthetic.create', kind: 'black-video' }]);
		const item = Object.values(h.doc.items).find((it) => it.kind === 'synthetic')!;
		h.ok([{ type: 'clip.place', source: { projectItemId: item.id }, at: 0 }]);
		const clip = h.clips('V1')[0]!.id;
		h.ok([{ type: 'clip.lift', clipIds: [clip] }]);
		expect(h.doc.synthetics[(item as { syntheticId: string }).syntheticId]).toBeDefined();
	});
});

it('a document from a file is looked through once, not with every move of a gesture on it', () => {
	const h = new Harness({ seed: 9 });
	h.ok([{ type: 'clip.addSolid', at: 0, duration: 50, track: 'V1', color: [1, 0, 0, 1] }]);
	const clip = h.clips('V1')[0]!.id;
	const known = () => {
		let base: object | null = null;
		produce(h.doc, (d) => {
			base = normalizedBase(d);
		});
		return base === h.doc;
	};
	h.doc = structuredClone(h.doc);
	expect(known()).toBe(false);
	const file = h.doc;
	h.ok([{ type: 'param.set', target: ['clip', clip, 'opacity'], value: 50 }]);
	h.doc = file;
	expect(known()).toBe(true);
});
