import type { ProgressCount } from './progress';

export interface BackupSummary {
    id: string;
    title: string;
    backup_date: string;
    filename: string;
    floor_count: number;
    image_count: number;
}

export type JobPhase = 'floors' | 'replies' | 'images' | 'packaging' | 'uploading';
export const failure_reasons = ['post_deleted', 'post_hidden', 'post_unavailable', 'disk_space', 'traffic_limit'] as const;
export type FailureReason = typeof failure_reasons[number];

export interface HealthStatus {
    status: 'ok';
    version: string;
    queue: { running: boolean; queued: number; max_pending: number };
}

export interface JobBase {
    id: string;
    post_id: number;
    url: string;
    created_at: string;
    updated_at: string;
}
export interface QueuedJob extends JobBase { status: 'queued' }
export interface RunningJob extends JobBase {
    status: 'running';
    phase: JobPhase;
    overall: number;
    progress?: ProgressCount;
    remaining_seconds?: number;
}
export interface CompleteJob extends JobBase { status: 'complete'; backup: BackupSummary }
export interface FailedJob extends JobBase { status: 'failed'; failure_reason?: FailureReason }
export type ActiveJob = QueuedJob | RunningJob;
export type Job = ActiveJob | CompleteJob | FailedJob;
export interface JobList { items: Job[]; next_cursor?: string }
export interface BackupDetail extends BackupSummary { post_id: number; url: string }
export interface ArchiveUrl { url: string }

export interface PostBackups {
    post_id: number;
    url: string;
    backups: BackupSummary[];
    active_job?: ActiveJob;
    last_attempt_failed: boolean;
    failure_reason?: FailureReason;
}

export interface SnapshotFloor { index: number; author: string; date: string; content: string }
export interface Snapshot { floors: SnapshotFloor[] }

export const uuid_pattern = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
export const canonical_uuid = new RegExp(uuid_pattern);
export const statuses = ['queued', 'running', 'complete', 'failed'] as const;

export const problems = {
    invalid_post_id: [400, 'Invalid Post ID'], invalid_job_id: [400, 'Invalid Job ID'],
    invalid_backup_id: [400, 'Invalid Backup ID'], invalid_status: [400, 'Invalid Status Filter'],
    invalid_limit: [400, 'Invalid Limit'], invalid_cursor: [400, 'Invalid Cursor'],
    unexpected_body: [400, 'Unexpected Request Body'], not_found: [404, 'Not Found'],
    method_not_allowed: [405, 'Method Not Allowed'], not_acceptable: [406, 'Not Acceptable'],
    payload_too_large: [413, 'Content Too Large'], queue_full: [503, 'Queue Full'],
    disk_space: [503, 'Insufficient Disk Space'], traffic_limit: [503, 'Daily Traffic Limit Reached'],
    traffic_unavailable: [503, 'Traffic Monitoring Unavailable'], storage_unavailable: [503, 'Storage Unavailable'],
    service_unavailable: [503, 'Service Unavailable'], internal_error: [500, 'Internal Server Error'],
} as const;

export type ErrorCode = keyof typeof problems;
export interface ProblemDetails { type: string; title: string; status: number; detail: string; code: ErrorCode }
