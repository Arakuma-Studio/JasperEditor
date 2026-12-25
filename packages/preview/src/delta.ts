// A render snapshot sent to the worker piece by piece: only clips and fields that changed since the last one, told by
// identity (the snapshot builder keeps the objects of everything an edit does not touch).
import type { RenderSnapshot, RenderVisualClip } from '@jasper/project';

type Track = RenderSnapshot['videoTracks'][number];
type MatteTrack = NonNullable<RenderSnapshot['matteTracks']>[number];
type Fields = Omit<RenderSnapshot, 'videoTracks' | 'matteTracks' | 'audioClips' | 'audioMix'>;
type Thin<T> = Omit<T, 'clips'> & { clips: number[] };

export type SnapshotDelta = {
	fields: Partial<Fields>;
	/** Fields that are gone. */
	dropped: string[];
	videoTracks: Thin<Track>[];
	matteTracks: Thin<MatteTrack>[] | null;
	clips: [id: number, clip: RenderVisualClip][];
};

/** Sound stays with the page. */
const LEFT_OUT = new Set(['videoTracks', 'matteTracks', 'audioClips', 'audioMix']);

export class SnapshotSender {
	private fields: Record<string, unknown> = {};
	private sent = new Map<RenderVisualClip, number>();
	private next = 0;

	delta(doc: RenderSnapshot): SnapshotDelta {
		const clips: SnapshotDelta['clips'] = [];
		const now = new Map<RenderVisualClip, number>();
		const thin = <T extends { clips: RenderVisualClip[] }>(t: T): Thin<T> => ({
			...t,
			clips: t.clips.map((c) => {
				let id = now.get(c) ?? this.sent.get(c);
				if (id === undefined) {
					id = this.next++;
					clips.push([id, c]);
				}
				now.set(c, id);
				return id;
			}),
		});
		const videoTracks = doc.videoTracks.map(thin);
		const matteTracks = doc.matteTracks?.map(thin) ?? null;
		this.sent = now;
		const fields: Record<string, unknown> = {};
		const all: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(doc)) {
			if (LEFT_OUT.has(k) || v === undefined) continue;
			all[k] = v;
			if (!Object.is(this.fields[k], v)) fields[k] = v;
		}
		const dropped = Object.keys(this.fields).filter((k) => !(k in all));
		this.fields = all;
		return { fields: fields as Partial<Fields>, dropped, videoTracks, matteTracks, clips };
	}
}

export class SnapshotReceiver {
	private fields: Record<string, unknown> = {};
	private clips = new Map<number, RenderVisualClip>();

	apply(d: SnapshotDelta): RenderSnapshot {
		for (const k of d.dropped) delete this.fields[k];
		Object.assign(this.fields, d.fields);
		const fresh = new Map(d.clips);
		const now = new Map<number, RenderVisualClip>();
		const full = <T extends { clips: number[] }>(t: T) => ({
			...t,
			clips: t.clips.map((id) => {
				const c = fresh.get(id) ?? this.clips.get(id);
				if (!c) throw new Error(`clip ${id} was never sent`);
				now.set(id, c);
				return c;
			}),
		});
		const videoTracks = d.videoTracks.map(full);
		const matteTracks = d.matteTracks?.map(full);
		this.clips = now;
		return {
			...(this.fields as Fields),
			videoTracks,
			...(matteTracks ? { matteTracks } : {}),
			audioClips: [],
		};
	}
}
