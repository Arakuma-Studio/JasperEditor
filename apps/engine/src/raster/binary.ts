import { ENV } from '@jasper/config';
import {
	type NativeBinaryResolution,
	type ResolveNativeOptions,
	resolveNativeBinary,
} from '../tools/native-binary.ts';

export const resolveRasterBinary = (opts: ResolveNativeOptions = {}): NativeBinaryResolution =>
	resolveNativeBinary(
		{ name: 'jasper-raster', crate: 'raster', env: ENV.RASTER, build: 'pnpm raster:build' },
		opts,
	);
