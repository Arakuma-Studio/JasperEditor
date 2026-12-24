// Video frames for captured pages. Remotion's <OffthreadVideo>, and its <Video> for files a browser cannot decode, ask
// `http://localhost:<remotion_proxyPort>/proxy?src=…&time=…` for each frame. This server answers from the same frame
// extractor a Remotion render starts, so the pixels are the same, with one difference: Remotion downloads the whole
// source file from the engine first, and here a file of this computer is read where it is. ProRes files are read many
// frames at a time instead (intra-frames.ts), with the same pixels.
import { createServer, get, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import type { Ffmpeg } from '../tools/ffmpeg.ts';
import { IntraFrames } from './intra-frames.ts';

/** The parts of `RenderInternals.prepareServer`'s result used here. */
type FrameServer = {
	offthreadPort: number;
	compositor: { executeCommand(command: 'ExtractFrame', payload: object): Promise<Uint8Array> };
	closeServer(force: boolean): Promise<unknown>;
};

export type FrameExtractorOptions = {
	/** Starts Remotion's server; called at the first frame asked for. */
	start(): Promise<FrameServer>;
	/** The local file of a source the page may read; null = Remotion's server fetches it. */
	resolve(src: string): Promise<string | null>;
	ffmpeg: Ffmpeg;
	log?(line: string): void;
};

const QuerySchema = z.object({
	src: z.string().min(1),
	time: z.coerce.number().min(0),
	transparent: z.enum(['true', 'false']),
	toneMapped: z.enum(['true', 'false']),
});

/** The extractor keeps the files it read open and their frames in memory: it ends when nobody asked for this long. */
const IDLE_MS = 60_000;

export class FrameExtractor {
	private listening: Promise<number> | null = null;
	private readonly server = createServer((req, res) => {
		void this.answer(req, res).catch((e: Error) => {
			this.o.log?.(`web-capture: a video frame could not be read: ${e.message}`);
			if (res.headersSent) res.destroy();
			else
				res
					.writeHead(500, { 'content-type': 'application/json' })
					.end(JSON.stringify({ code: 'E_IO', message: e.message, retryable: true }));
		});
	});
	private frames: Promise<FrameServer> | null = null;
	private asked = 0;
	private timer: NodeJS.Timeout | null = null;

	private readonly intra: IntraFrames;

	constructor(private readonly o: FrameExtractorOptions) {
		this.intra = new IntraFrames(o.ffmpeg);
	}

	/** The port pages use as `remotion_proxyPort`. */
	port(): Promise<number> {
		this.listening ??= new Promise((resolve, reject) => {
			this.server.once('error', reject);
			this.server.listen(0, '127.0.0.1', () => {
				this.server.unref();
				resolve((this.server.address() as AddressInfo).port);
			});
		});
		return this.listening;
	}

	async stop(): Promise<void> {
		if (this.timer) clearTimeout(this.timer);
		this.server.close();
		this.server.closeAllConnections();
		this.intra.stop();
		await this.end();
	}

	private async end(): Promise<void> {
		this.intra.clear();
		const frames = this.frames;
		this.frames = null;
		await frames?.then((f) => f.closeServer(true)).catch(() => undefined);
	}

	private async answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
		res.setHeader('access-control-allow-origin', '*');
		res.setHeader('cache-control', 'no-store');
		const url = new URL(req.url ?? '/', 'http://localhost');
		if (req.method !== 'GET' || url.pathname !== '/proxy') {
			res.writeHead(404).end();
			return;
		}
		const query = QuerySchema.safeParse(Object.fromEntries(url.searchParams));
		if (!query.success) {
			res.writeHead(400).end();
			return;
		}
		if (this.timer) clearTimeout(this.timer);
		this.asked++;
		try {
			await this.extract(query.data, url, res);
		} finally {
			if (--this.asked === 0) {
				this.timer = setTimeout(() => void this.end(), IDLE_MS);
				this.timer.unref();
			}
		}
	}

	private async extract(q: z.infer<typeof QuerySchema>, url: URL, res: ServerResponse): Promise<void> {
		const file = await this.o.resolve(q.src);
		const own = file && (await this.intra.picture(file, q.time, q.transparent === 'true'));
		if (own) {
			send(res, own);
			return;
		}
		this.frames ??= this.o.start();
		const frames = await this.frames.catch((e: unknown) => {
			this.frames = null;
			throw e;
		});
		if (file === null) {
			await new Promise<void>((resolve, reject) => {
				get(`http://localhost:${frames.offthreadPort}${url.pathname}${url.search}`, (from) => {
					res.writeHead(from.statusCode ?? 502, { 'content-type': from.headers['content-type'] ?? '' });
					from.pipe(res);
					from.once('error', reject).once('end', resolve);
				}).once('error', reject);
			});
			return;
		}
		const picture = await frames.compositor.executeCommand('ExtractFrame', {
			src: file,
			original_src: q.src,
			time: q.time,
			transparent: q.transparent === 'true',
			tone_mapped: q.toneMapped === 'true',
		});
		send(res, untagged(Buffer.from(picture.buffer, picture.byteOffset, picture.byteLength)));
	}
}

/**
 * A PNG without its colour chunks. Remotion's extractor calls the pictures with alpha gamma 2.2, and the browser converts
 * them: (26, 26, 30) is shown as (19, 19, 24), darker than in the preview, in the native export and in the same footage
 * without alpha.
 */
export function untagged(png: Buffer): Buffer {
	if (png[0] !== 0x89) return png;
	const parts = [png.subarray(0, 8)];
	for (let at = 8; at + 12 <= png.length; ) {
		const end = at + 12 + png.readUInt32BE(at);
		if (!/gAMA|cHRM|sRGB|cICP|iCCP/.test(png.toString('latin1', at + 4, at + 8)))
			parts.push(png.subarray(at, end));
		at = end;
	}
	return Buffer.concat(parts);
}

function send(res: ServerResponse, picture: Uint8Array): void {
	const type = picture[0] === 0x89 ? 'image/png' : 'image/bmp';
	res.writeHead(200, { 'content-type': type, 'content-length': picture.byteLength }).end(picture);
}
