import type { EnvelopeJson, Lease } from '@jasper/api';

export type StoredEnvelope = { envelope: EnvelopeJson; revision: number };
export type SaveOutcome =
	| { ok: true; revision: number }
	| { ok: false; conflict: true; revision: number }
	/** `unleased`: an editor holds the project's lease (it saves from now on); nothing was written. */
	| { ok: false; leaseHeld: true; sessionId: string };
export type LeaseInfo = Pick<Lease, 'sessionId' | 'leaseId' | 'expiresAt'>;

export interface AgentProjectStore {
	/** Changes whenever the stored project does (its file's identity, size and time); null = not stored. */
	stamp?(projectId: string): Promise<string | null>;
	/** The envelope and its revision, or null when the project does not exist. */
	load(projectId: string): Promise<StoredEnvelope | null>;
	/**
	 * Writes the envelope if the stored revision still equals `baseRevision`. `unleased` (headless writes): also only
	 * while no editor holds the project's lease, checked atomically with the write and with lease grants.
	 */
	save(
		projectId: string,
		envelope: EnvelopeJson,
		baseRevision: number,
		opts?: { unleased?: boolean },
	): Promise<SaveOutcome>;
	/** The live lease on the project, if the store tracks leases (S01:PER-040). */
	leaseHolder?(projectId: string): LeaseInfo | null | Promise<LeaseInfo | null>;
}
