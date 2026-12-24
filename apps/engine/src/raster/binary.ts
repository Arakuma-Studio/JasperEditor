import { ENV } from '@jasper/config';
import {
	type NativeResolution,
	type ResolveNativeOptions,
	resolveNativeBinary,
} from '../tools/native-binary.ts';

export const resolveRasterBinary = (opts: ResolveNativeOptions = {}): NativeResolution =>
	resolveNativeBinary(
		{ name: 'jasper-raster', crate: 'raster', env: ENV.RASTER, build: 'pnpm raster:build' },
		opts,
	);
