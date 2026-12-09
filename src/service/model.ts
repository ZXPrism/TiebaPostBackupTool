import type { Progress } from '../shared/progress';
import type { JobPhase, BackupSummary, FailureReason } from '../shared/service-contract';
export type { Progress } from '../shared/progress';

export type Job = {
    archive?: import('./storage').StoredArchive;
    id: string;
    post_id: number;
    url: string;
    created_at: string;
    updated_at: string;
    progress: Progress;
    phase_timing?: { phase: JobPhase; started_at: number; initial_current: number };
    error?: string;
    failure_reason?: FailureReason;
} & ({ status: 'queued' | 'running' | 'failed' } | ({ status: 'complete' } & Omit<BackupSummary, 'id'>));

export { parse_post_url } from '../shared/post-url';
