import { ENV } from '@jasper/config';
import {
	type NativeBinaryResolution,
	type ResolveNativeOptions,
	resolveNativeBinary,
} from '../../tools/native-binary.ts';

export const resolveRenderBinary = (opts: ResolveNativeOptions = {}): NativeBinaryResolution =>
	resolveNativeBinary(
		{ name: 'jasper-render', crate: 'render', env: ENV.RENDER, build: 'pnpm render:build' },
		opts,
	);
