// jasper-audio (native/audio), the native audio engine: `JASPER_AUDIO` (`off`: the JavaScript engine), a dev checkout's
// build (`pnpm audio:build`), the packaged binary.
import { ENV } from '@jasper/config';
import {
	type NativeBinaryResolution,
	type ResolveNativeOptions,
	resolveNativeBinary,
} from '../../tools/native-binary.ts';

export function resolveAudioBinary(opts: ResolveNativeOptions = {}): NativeBinaryResolution {
	if ((opts.env ?? process.env)[ENV.AUDIO] === 'off')
		return { path: null, reason: `${ENV.AUDIO}=off`, tried: [] };
	return resolveNativeBinary(
		{ name: 'jasper-audio', crate: 'audio', env: ENV.AUDIO, build: 'pnpm audio:build' },
		opts,
	);
}
