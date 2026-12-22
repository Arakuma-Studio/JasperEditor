import { installCaptureSafeCanvases, markDrawable } from '../../src/fx/capture-safe-canvas.ts';

installCaptureSafeCanvases();
markDrawable(document.getElementById('host') as HTMLCanvasElement);
