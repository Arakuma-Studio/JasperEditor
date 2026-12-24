// Frames of Lottie animations as SVG texts: lottie-web, the player of the preview, runs in a worker on a document that
// only keeps elements. It cannot see anything of the engine, and code inside an animation (expressions) never runs.
import { createRequire } from 'node:module';
import { Helper, type HelperMain } from './helper.ts';

/** Runs inside the player's own context: what lottie-web's SVG renderer needs of a page. Only its text is used. */
function page(player: (exports: object, module: object) => void): void {
	const g = globalThis as unknown as Record<string, unknown>;
	class Element {
		attributes = new Map<string, string>();
		children: Element[] = [];
		parentNode: Element | null = null;
		style: Record<string, string> = {};
		textContent = '';
		constructor(readonly tagName: string) {}
		setAttribute(k: string, v: unknown) {
			this.attributes.set(k, String(v));
		}
		setAttributeNS(_: string, k: string, v: unknown) {
			this.setAttribute(k, v);
		}
		getAttribute(k: string) {
			return this.attributes.get(k) ?? null;
		}
		get childNodes() {
			return this.children;
		}
		appendChild(e: Element) {
			return this.insertBefore(e, null);
		}
		insertBefore(e: Element, before: Element | null) {
			e.parentNode?.removeChild(e);
			const i = before ? this.children.indexOf(before) : -1;
			this.children.splice(i < 0 ? this.children.length : i, 0, e);
			e.parentNode = this;
			return e;
		}
		removeChild(e: Element) {
			const i = this.children.indexOf(e);
			if (i >= 0) this.children.splice(i, 1);
			e.parentNode = null;
			return e;
		}
		addEventListener() {}
		getContext() {
			return { fillRect() {} };
		}
		getElementsByTagName() {
			return [];
		}
		/** What the element's style hides is left out. */
		write(out: string[], root = false) {
			if (this.style.display === 'none') return;
			const text = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
			out.push('<', this.tagName);
			for (const [k, v] of this.attributes) out.push(' ', k, '="', text(v), '"');
			const style = root
				? ''
				: Object.entries(this.style)
						.filter(([k, v]) => v && k !== 'display')
						.map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${v}`)
						.join(';');
			if (style) out.push(' style="', text(style), '"');
			out.push('>', text(this.textContent));
			for (const c of this.children) c.write(out);
			out.push('</', this.tagName, '>');
		}
	}
	const body = new Element('body');
	g.window = g;
	g.navigator = { userAgent: 'chrome' };
	g.document = {
		body,
		readyState: 'complete',
		createElement: (n: string) => new Element(n),
		createElementNS: (_: string, n: string) => new Element(n),
		getElementsByClassName: () => [],
		getElementsByTagName: () => [],
		querySelectorAll: () => [],
	};
	let later: (() => void)[] = [];
	g.setTimeout = (f: () => void) => later.push(f);
	g.clearTimeout = () => {};
	g.setInterval = () => 0;
	g.clearInterval = () => {};
	g.requestAnimationFrame = () => 0;
	g.cancelAnimationFrame = () => {};
	const module = { exports: {} as { default?: { loadAnimation(o: object): Animation } } };
	type Animation = { isLoaded: boolean; goToAndStop(frame: number, isFrame: boolean): void };
	player(module.exports, module);
	g.load = (json: string) => {
		const doc = JSON.parse(json);
		const host = new Element('div');
		const animation = module.exports.default!.loadAnimation({
			container: host,
			renderer: 'svg',
			loop: false,
			autoplay: false,
			animationData: doc,
			// As `LottieLayer` in compositions.
			rendererSettings: { preserveAspectRatio: 'none', progressiveLoad: false, hideOnTransparent: true },
		});
		for (let i = 0; i < 100 && later.length; i++) for (const f of later.splice(0)) f();
		later = [];
		if (!animation.isLoaded) throw new Error('the animation did not load');
		return (frame: number) => {
			animation.goToAndStop(frame, true);
			const out: string[] = [];
			host.children[0]!.write(out, true);
			return out.join('');
		};
	};
}

/** What nobody but a browser draws as a browser does, else null. */
function problem(v: unknown): string | null {
	const stack: unknown[] = [v];
	for (let n = 0; stack.length; n++) {
		if (n > 20_000_000) return 'an animation of too many parts';
		const o = stack.pop();
		if (!o || typeof o !== 'object') continue;
		if (!Array.isArray(o) && typeof (o as { x?: unknown }).x === 'string') return 'expressions';
		for (const x of Object.values(o)) if (x && typeof x === 'object') stack.push(x);
	}
	const doc = v as { fonts?: { list?: unknown[] }; chars?: unknown[] };
	if (doc.fonts?.list?.length && !doc.chars?.length) return 'text without its letters';
	return null;
}

type Asked = { file: string; frames: number[] };

/** In the worker. */
const main: HelperMain<Asked> = (load, args) => {
	const fs = load('node:fs') as typeof import('node:fs');
	const vm = load('node:vm') as typeof import('node:vm');
	const timeout = 30_000;
	const script = new vm.Script(
		`var __name = (f) => f; (${args.page})(function (exports, module) { ${fs.readFileSync(args.player as string, 'utf8')}\n});`,
	);
	const known = new Map<string, import('node:vm').Context>();
	const open = (file: string) => {
		const hit = known.get(file);
		if (hit) return hit;
		const json = fs.readFileSync(file, 'utf8');
		const why = problem(JSON.parse(json));
		if (why) throw Object.assign(new Error(why), { refusal: 'lottie-feature' });
		const context = vm.createContext(Object.create(null), {
			codeGeneration: { strings: false, wasm: false },
		});
		script.runInContext(context, { timeout });
		context.json = json;
		vm.runInContext('frame = load(json); json = null;', context, { timeout });
		known.set(file, context);
		if (known.size > 4) known.delete(known.keys().next().value!);
		return context;
	};
	return ({ file, frames }) => {
		try {
			const context = open(file);
			return frames.map((f) => String(vm.runInContext(`frame(${Number(f)})`, context, { timeout })));
		} catch (e) {
			known.delete(file);
			throw e;
		}
	};
};

/** Read as text by the worker, so the bundled engine has the package beside it (`apps/desktop/scripts/package.mjs`). */
const playerPath = () =>
	createRequire(import.meta.url).resolve('lottie-web/build/player/cjs/lottie_svg.min.js');

/** Answers with the SVG of each frame, counted from the animation's first, of a Lottie JSON file. */
export const lottieFrames = () =>
	new Helper<Asked, string[]>(main, () => ({ page: page.toString(), player: playerPath() }), [problem]);
