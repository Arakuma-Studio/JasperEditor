// Text units for animators (S11:TXA-010/011, R-ANM §2): segmentation with Intl.Segmenter (anime.js `splitText`
// is banned: it rewrites React-owned DOM and measures with getBoundingClientRect; the pure segmentation lives in
// `@jasper/mg-templates`, shared with the anime templates' motion model). Lines: `lines.ts`.

export type TextUnit = 'char' | 'word' | 'line';

export { needsShaping, segmentText, type TextSegment } from '@jasper/mg-templates';
