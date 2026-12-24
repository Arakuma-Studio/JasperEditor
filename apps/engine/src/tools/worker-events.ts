export type WorkerEvent =
	| { type: 'progress'; fraction: number; stage: string }
	| { type: 'done' }
	| { type: 'error'; message: string; code?: string };

/** jasper-speech: the execution providers really used by an attempt (spec 16 SG-003). */
export type SpeechWorkerEvent =
	| WorkerEvent
	| { type: 'device'; encoder: string; decoder: string; attempt: number }
	/** `--keep`: the job is done and the process waits for the next one. */
	| { type: 'idle' };

export type RotoWorkerEvent =
	| WorkerEvent
	| {
			type: 'frame';
			frame: number;
			area: number;
			done: number;
			total: number;
	  };
