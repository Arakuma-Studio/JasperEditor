// Media runtime status (S01:LIFE-050): per asset availability, playback/proxy/poster/sprite/peaks URLs and
// derivative progress, never in the document. Fed by `GET /api/media/:key` on attach/import and by the
// engine events `derivative.ready`, `media.updated` and `job.*` (ARCHITECTURE §9.2).
import type {
	DerivativeStatus as ApiDerivativeStatus,
	DerivativeKind,
	EngineJob,
	MediaStatus,
	TypedEvent,
} from '@jasper/api';
import { MEDIA_STATUS_BATCH_MAX, TERMINAL_JOB_STATES } from '@jasper/api';
import { lottieThumbnail, pdfThumbnail } from '@jasper/compositions';
import { type EngineClient, EngineError } from '@jasper/engine-client';
import { browserPictureNeed, type MediaAsset, mediaLoaderPath } from '@jasper/project';
import type { DerivativeStatus, EditorSession, MediaRuntime } from '@jasper/session';
import { mediaKeyOf } from './assets.ts';

type Subscribe = (listener: (e: TypedEvent | null) => void) => () => void;

type Slot = 'proxy' | 'thumbs' | 'peaks' | 'poster' | 'playback-audio' | 'scrub';

const SLOT_OF_KIND: Partial<Record<DerivativeKind, Slot>> = {
	poster: 'poster',
	sprite: 'thumbs',
	peaks: 'peaks',
	'proxy-720': 'proxy',
	'proxy-540': 'proxy',
	'playback-audio': 'playback-audio',
	scrub: 'scrub',
};
const SLOT_OF_JOB: Partial<Record<EngineJob['kind'], Slot>> = {
	poster: 'poster',
	sprite: 'thumbs',
	peaks: 'peaks',
	proxy: 'proxy',
	'playback-audio': 'playback-audio',
};

type ProxyKind = 'proxy-720' | 'proxy-540';
type ProxyTiers = Partial<Record<ProxyKind, { status: DerivativeStatus; url?: string }>>;
const PROXY_STATE_RANK: Record<DerivativeStatus['state'], number> = {
	ready: 4,
	running: 3,
	queued: 2,
	failed: 1,
	none: 0,
};

/** The proxy tier the runtime reports: a ready one (720 first), else the one that is furthest along. */
function bestProxyTier(tiers: ProxyTiers): { status: DerivativeStatus; url?: string } {
	let best: { status: DerivativeStatus; url?: string } = { status: { state: 'none', progress: 0 } };
	for (const kind of ['proxy-720', 'proxy-540'] as const) {
		const t = tiers[kind];
		if (t && PROXY_STATE_RANK[t.status.state] > PROXY_STATE_RANK[best.status.state]) best = t;
	}
	return best;
}

/** Keeps `session.state.media` in sync with the engine. */
export function createMediaRuntimeSync(
	session: EditorSession,
	engine: EngineClient,
	subscribe: Subscribe | null,
): { dispose(): void } {
	/** mediaKey → media ids (several assets may share a key after "import again" in other projects). */
	let byKey = new Map<string, string[]>();
	let byFingerprint = new Map<string, string[]>();
	/** media id → the engine key it was resolved with (a relink to another file resolves again). */
	const known = new Map<string, string | null>();
	/** mediaKey → last reported status of each proxy tier. */
	const proxyTiers = new Map<string, ProxyTiers>();
	let disposed = false;
	// ui-perf: the patches of a sweep over every medium (opening a project resolves them all) reach the session as one
	// store update; an update per medium re-ran every subscriber once per medium. Outside a sweep they apply at once.
	let pending: [string, Partial<MediaRuntime>][] | null = null;
	const setRuntime = (id: string, patch: Partial<MediaRuntime>) => {
		if (pending) pending.push([id, patch]);
		else session.setMediaRuntime(id, patch);
	};
	const sweep = (fn: () => void) => {
		if (pending) return fn();
		pending = [];
		try {
			fn();
		} finally {
			const batch = pending;
			pending = null;
			if (!disposed) session.setMediaRuntimes(batch);
		}
	};
	/** The runtime of a medium including the patches of the current sweep. */
	const runtimeOf = (id: string): Partial<MediaRuntime> | undefined => {
		let r: Partial<MediaRuntime> | undefined = session.getState().media[id];
		for (const [pid, patch] of pending ?? []) if (pid === id) r = { ...r, ...patch };
		return r;
	};

	const reindex = () => {
		const media = session.getCommitted().media;
		byKey = new Map();
		byFingerprint = new Map();
		for (const m of Object.values(media) as MediaAsset[]) {
			const key = mediaKeyOf(m);
			if (key) byKey.set(key, [...(byKey.get(key) ?? []), m.id]);
			byFingerprint.set(m.fingerprint, [...(byFingerprint.get(m.fingerprint) ?? []), m.id]);
		}
		return media;
	};

	const patchKey = (key: string, patch: Partial<MediaRuntime>) => {
		if (disposed) return;
		for (const id of byKey.get(key) ?? []) setRuntime(id, patch);
	};

	const applyDerivative = (key: string, kind: DerivativeKind, status: DerivativeStatus, url?: string) => {
		const slot = SLOT_OF_KIND[kind];
		if (!slot || disposed || !byKey.has(key)) return;
		const ready = status.state === 'ready';
		switch (slot) {
			case 'poster':
				patchKey(key, ready ? { posterUrl: url ?? engine.mediaUrl(key, 'poster') } : {});
				break;
			case 'thumbs':
				patchKey(key, {
					thumbs: status,
					...(ready ? { spriteUrl: url ?? engine.mediaUrl(key, 'sprite.json') } : {}),
				});
				break;
			case 'peaks':
				patchKey(key, {
					peaks: status,
					...(ready ? { peaksUrl: url ?? engine.mediaUrl(key, 'peaks.json') } : {}),
				});
				break;
			case 'playback-audio':
				// pp-wma-preview: the engine reports "none" for media that need no playback audio; only a needed one shows.
				patchKey(key, {
					playbackAudio: status,
					playbackAudioUrl: ready ? (url ?? engine.mediaUrl(key, 'playback-audio.json')) : null,
				});
				break;
			case 'scrub':
				if (ready) patchKey(key, { scrubUrl: url ?? null });
				break;
			case 'proxy': {
				// Both tiers share the runtime's one proxy slot: a tier that was never made ("none") must not
				// hide the other tier's ready proxy (the mandatory proxy of ProRes media is the 720 one).
				const tiers = proxyTiers.get(key) ?? {};
				tiers[kind as ProxyKind] = {
					status,
					...(ready
						? { url: url ?? engine.mediaUrl(key, { proxy: kind === 'proxy-540' ? '540' : '720' }) }
						: {}),
				};
				proxyTiers.set(key, tiers);
				const best = bestProxyTier(tiers);
				patchKey(key, { proxy: best.status, ...(best.url ? { proxyUrl: best.url } : {}) });
			}
		}
	};

	const applyStatus = (s: Pick<MediaStatus, 'mediaKey' | 'status' | 'derivatives' | 'offline'>) => {
		const availability: MediaRuntime['availability'] =
			s.status === 'missing' ? 'offline' : s.status === 'error' ? 'error' : 'online';
		patchKey(s.mediaKey, {
			availability,
			offlineReason: s.status === 'missing' ? (s.offline ?? 'missing') : undefined,
			playbackUrl: engine.mediaUrl(s.mediaKey),
		});
		for (const [kind, d] of Object.entries(s.derivatives ?? {}) as [DerivativeKind, ApiDerivativeStatus][]) {
			applyDerivative(
				s.mediaKey,
				kind,
				{ state: d.state, progress: d.progress, ...(d.error ? { error: d.error } : {}) },
				d.url,
			);
		}
	};

	const resolveFailed = (key: string, e: unknown) => {
		if (e instanceof EngineError && (e.code === 'ASSET_NOT_FOUND' || e.code === 'NOT_FOUND'))
			patchKey(key, { availability: 'offline' });
		else if (e instanceof EngineError && e.code === 'NETWORK')
			patchKey(key, { availability: 'needs-engine' });
		else patchKey(key, { availability: 'error' });
	};
	const resolve = (key: string) => {
		patchKey(key, { availability: 'resolving', playbackUrl: engine.mediaUrl(key) });
		engine
			.mediaStatus(key)
			.then((s) => applyStatus(s))
			.catch((e) => resolveFailed(key, e));
	};
	/**
	 * Batch lookups publish one store update per response, limiting both network requests and subscriber work.
	 */
	let batchRoute = true;
	const resolveMany = (keys: readonly string[]) => {
		if (keys.length === 0) return;
		if (keys.length === 1 || !batchRoute) {
			for (const key of keys) resolve(key);
			return;
		}
		for (const key of keys) patchKey(key, { availability: 'resolving', playbackUrl: engine.mediaUrl(key) });
		for (let i = 0; i < keys.length; i += MEDIA_STATUS_BATCH_MAX) {
			const chunk = keys.slice(i, i + MEDIA_STATUS_BATCH_MAX);
			engine
				.mediaStatusBatch(chunk)
				.then((r) =>
					sweep(() => {
						for (const st of r.statuses) applyStatus(st);
						for (const key of r.unknown) patchKey(key, { availability: 'offline' });
					}),
				)
				.catch((e) => {
					// The engine is unreachable: every medium of the batch needs it.
					if (e instanceof EngineError && e.code === 'NETWORK') {
						sweep(() => {
							for (const key of chunk) resolveFailed(key, e);
						});
						return;
					}
					// Anything else (an engine without the batch route, a refused body): ask per medium, as before.
					batchRoute = false;
					sweep(() => {
						for (const key of chunk) resolve(key);
					});
				});
		}
	};

	const syncNew = () =>
		sweep(() => {
			const media = reindex();
			const toResolve = new Set<string>();
			for (const m of Object.values(media) as MediaAsset[]) {
				const key = mediaKeyOf(m);
				if (known.has(m.id) && known.get(m.id) === key) continue;
				known.set(m.id, key);
				if (key) toResolve.add(key);
				// wp interchange: an imported placeholder has no file yet (Link Media links it).
				else if (m.fingerprint.startsWith('pending:interchange:'))
					setRuntime(m.id, { availability: 'offline' });
				else setRuntime(m.id, { availability: 'needs-engine' });
			}
			resolveMany([...toResolve]);
		});

	// Key interpreted pictures per asset: two assets of the same file can have different interpretations.
	const variantKeyOf = (m: MediaAsset): string | null => {
		const need = browserPictureNeed(m);
		return need.picture ? `${need.picture}:${need.variant}` : null;
	};
	const requested = new Map<string, string>();
	const timers = new Set<ReturnType<typeof setTimeout>>();
	const isReady = (id: string, vk: string) => {
		const v = runtimeOf(id)?.variant;
		return v?.key === vk && v.state === 'ready';
	};
	/**
	 * Asks the engine for an interpreted picture; until it is ready the request is repeated (idempotent on the engine)
	 * with a growing delay, so a `media.variant.ready` event that raced the answer or was missed cannot leave the
	 * picture pending. A ready state is never downgraded by a late answer.
	 */
	const askVariant = (
		id: string,
		key: string,
		vk: string,
		kind: 'display' | 'proxy',
		variant: string,
		attempt: number,
	) => {
		engine
			.requestMediaVariant(key, { kind, variant })
			.then((st) => {
				if (disposed || requested.get(id) !== vk || isReady(id, vk)) return;
				setRuntime(id, {
					variant: {
						key: vk,
						state: st.state,
						...(st.url ? { url: st.url } : {}),
						...(st.error ? { error: st.error } : {}),
					},
					...(st.state === 'ready' && st.url && kind === 'display' ? { posterUrl: st.url } : {}),
				});
				if ((st.state === 'queued' || st.state === 'running') && attempt < 60) {
					const t = setTimeout(
						() => {
							timers.delete(t);
							if (!disposed && requested.get(id) === vk && !isReady(id, vk))
								askVariant(id, key, vk, kind, variant, attempt + 1);
						},
						Math.min(15_000, 1000 * 1.5 ** attempt),
					);
					timers.add(t);
				}
			})
			.catch((e: unknown) => {
				if (disposed || requested.get(id) !== vk || isReady(id, vk)) return;
				setRuntime(id, {
					variant: { key: vk, state: 'failed', error: e instanceof Error ? e.message : String(e) },
				});
			});
	};
	const syncVariants = (ids?: readonly string[]) => sweep(() => syncVariantsNow(ids));
	const syncVariantsNow = (ids?: readonly string[]) => {
		if (disposed) return;
		const media = session.getCommitted().media as Record<string, MediaAsset>;
		for (const m of ids
			? ids.map((id) => media[id]).filter((x): x is MediaAsset => !!x)
			: Object.values(media)) {
			const key = mediaKeyOf(m);
			const vk = variantKeyOf(m);
			if (!key || !vk) {
				if (requested.has(m.id)) {
					requested.delete(m.id);
					setRuntime(m.id, { variant: undefined });
				}
				continue;
			}
			if (requested.get(m.id) === vk) continue;
			requested.set(m.id, vk);
			const [kind, variant] = [vk.slice(0, vk.indexOf(':')), vk.slice(vk.indexOf(':') + 1)] as [
				'display' | 'proxy',
				string,
			];
			setRuntime(m.id, { variant: { key: vk, state: 'queued' } });
			askVariant(m.id, key, vk, kind, variant, 0);
		}
	};
	const onVariantReady = (p: { mediaKey: string; kind: string; variant: string; url: string }) => {
		const vk = `${p.kind}:${p.variant}`;
		for (const id of byKey.get(p.mediaKey) ?? [])
			if (requested.get(id) === vk)
				setRuntime(id, {
					variant: { key: vk, state: 'ready', url: p.url },
					// A still's display picture is its poster too (the engine's ffmpeg poster may not read the format).
					...(p.kind === 'display' ? { posterUrl: p.url } : {}),
				});
	};
	// imports: posters of media the engine does not decode — SVG is its own poster, PDF pages and Lottie animations are
	// drawn in the page (pdf.js, the Lottie player).
	const posters = new Map<string, string>();
	const syncPosters = () => {
		if (disposed) return;
		const media = session.getCommitted().media as Record<string, MediaAsset>;
		const base = engine.mediaUrl('k').replace(/\/media\/.*$/, '');
		for (const m of Object.values(media)) {
			const path = mediaLoaderPath(m);
			if (!path) continue;
			const key = `${path}|${m.vector?.page ?? ''}`;
			if (posters.get(m.id) === key) continue;
			posters.set(m.id, key);
			const url = `${base}${path}`;
			const done = (posterUrl: string) => {
				if (!disposed && posters.get(m.id) === key) setRuntime(m.id, { posterUrl });
			};
			if (m.vector?.format === 'svg') done(url);
			else if (m.vector?.format === 'pdf')
				void pdfThumbnail(url, m.vector.page ?? 1).then(done, () => undefined);
			else if (m.lottie) void lottieThumbnail(url).then(done, () => undefined);
		}
	};

	const jobTargets = (job: EngineJob): string[] => {
		const keys: string[] = [];
		if (job.assetId && byKey.has(job.assetId)) keys.push(job.assetId);
		const fp = job.dedupeKey?.split(':').slice(2).join(':');
		if (!keys.length && fp) {
			for (const id of byFingerprint.get(fp) ?? []) {
				const key = mediaKeyOf(session.getCommitted().media[id] as MediaAsset | undefined);
				if (key) keys.push(key);
			}
		}
		return keys;
	};

	const onEvent = (e: TypedEvent | null) => {
		if (!e || disposed) return;
		switch (e.type) {
			case 'derivative.ready':
				applyDerivative(e.payload.mediaKey, e.payload.kind, { state: 'ready', progress: 1 }, e.payload.url);
				break;
			case 'media.variant.ready':
				onVariantReady(e.payload);
				break;
			case 'media.updated':
				applyStatus({
					mediaKey: e.payload.mediaKey,
					status: e.payload.status,
					derivatives: e.payload.derivatives ?? ({} as MediaStatus['derivatives']),
				});
				break;
			case 'job.created':
			case 'job.updated':
			case 'job.finished': {
				const job = e.payload;
				const slot = SLOT_OF_JOB[job.kind];
				if (!slot || slot === 'poster') break;
				const state: DerivativeStatus['state'] =
					job.state === 'queued'
						? 'queued'
						: job.state === 'succeeded'
							? 'ready'
							: TERMINAL_JOB_STATES.has(job.state)
								? 'failed'
								: 'running';
				if (state === 'ready') break; // derivative.ready carries the URL
				const kind: DerivativeKind =
					slot === 'thumbs'
						? 'sprite'
						: slot === 'peaks'
							? 'peaks'
							: slot === 'playback-audio'
								? 'playback-audio'
								: 'proxy-720';
				for (const key of jobTargets(job))
					applyDerivative(key, kind, {
						state,
						progress: job.progress ?? 0,
						...(job.error ? { error: job.error.message } : {}),
					});
				break;
			}
		}
	};

	syncNew();
	syncVariants();
	syncPosters();
	const offDoc = session.on('doc.changed', (ev) => {
		const touched = [...ev.created, ...ev.changed].filter((id) => id.startsWith('med_'));
		// A relink (Link Media, Replace Footage) changes a medium's engine key: syncNew resolves the new key (it skips
		// media whose key did not change).
		if (touched.length || ev.deleted.some((id) => id.startsWith('med_')) || ev.isUndo || ev.isRedo) syncNew();
		// imports: Interpret Footage changed a media (or it was just added): its interpreted picture.
		if (touched.length || ev.isUndo || ev.isRedo) {
			syncVariants(ev.isUndo || ev.isRedo ? undefined : touched);
			syncPosters();
		}
	});
	const offEvents = subscribe ? subscribe(onEvent) : () => undefined;

	return {
		dispose() {
			disposed = true;
			for (const t of timers) clearTimeout(t);
			timers.clear();
			offDoc();
			offEvents();
		},
	};
}
