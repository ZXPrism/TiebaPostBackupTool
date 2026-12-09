import type { Job as StoredJob } from './model';
import { canonical_uuid, statuses, type BackupSummary, type Job, type JobList, type PostBackups } from '../shared/service-contract';
import { parse_post_id } from '../shared/post-url';
import { newest_first, type JobQueue } from './queue';
import { HttpProblem } from './problem';
import { running_progress } from './progress';

export function post_id(raw: string): number {
    try { return parse_post_id(raw); }
    catch { throw new HttpProblem('invalid_post_id', '贴子 ID 必须为正整数'); }
}

export function backup_summary(job: StoredJob & { status: 'complete' }): BackupSummary {
    const { id, title, backup_date, filename, floor_count, image_count } = job;
    return { id, title, backup_date, filename, floor_count, image_count };
}

export function job_resource(job: StoredJob): Job {
    const { id, post_id, url, created_at, updated_at, status } = job;
    const base = { id, post_id, url, created_at, updated_at };
    switch (status) {
        case 'queued': return { ...base, status };
        case 'running': return { ...base, status, ...running_progress(job) };
        case 'complete': return { ...base, status, backup: backup_summary(job) };
        case 'failed': return { ...base, status, failure_reason: job.failure_reason };
    }
}

export function post_resource(queue: JobQueue, id: number): PostBackups {
    const jobs = queue.for_post(id);
    const active = jobs.find(job => job.status === 'queued' || job.status === 'running');
    const resource = active && job_resource(active);
    const failed = !active && jobs[0]?.status === 'failed';
    return { post_id: id, url: 'https://tieba.baidu.com/p/' + id,
        backups: jobs.filter(job => job.status === 'complete').map(backup_summary)
            .sort((a, b) => b.backup_date.localeCompare(a.backup_date)),
        active_job: resource?.status === 'queued' || resource?.status === 'running' ? resource : undefined,
        last_attempt_failed: failed, failure_reason: failed ? jobs[0].failure_reason : undefined };
}

function cursor_position(raw: string) {
    const invalid = new HttpProblem('invalid_cursor', '无效的任务分页游标');
    // A millisecond UTC timestamp, one separator, and a canonical UUID take 61 bytes.
    if (!/^[A-Za-z0-9_-]{82}$/.test(raw)) { throw invalid; }
    const decoded = Buffer.from(raw, 'base64url');
    const [date, id] = decoded.toString('utf8').split('|');
    if (decoded.toString('base64url') !== raw || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(date)
        || !canonical_uuid.test(id) || !Number.isFinite(Date.parse(date)) || new Date(date).toISOString() !== date) { throw invalid; }
    return { created_at: date, id };
}

export function list_jobs(queue: JobQueue, query: URLSearchParams): JobList {
    const raw_limit = query.get('limit') ?? '50';
    if (!/^[1-9]\d*$/.test(raw_limit) || Number(raw_limit) > 100) { throw new HttpProblem('invalid_limit', 'limit 必须为 1 到 100 的整数'); }
    const limit = Number(raw_limit);
    const filter = query.get('status')?.split(',');
    if (filter?.some(value => !statuses.some(status => status === value))) { throw new HttpProblem('invalid_status', '无效的任务状态'); }
    const id = query.has('post_id') ? post_id(query.get('post_id') ?? '') : undefined;
    const cursor = query.has('cursor') ? cursor_position(query.get('cursor') ?? '') : undefined;
    const jobs = id === undefined ? queue.list() : queue.for_post(id);
    const page = jobs.filter(job => (!filter || filter.includes(job.status)) && (!cursor || newest_first(job, cursor) > 0));
    const items = page.slice(0, limit).map(job_resource);
    const last = items.at(-1);
    return { items, next_cursor: page.length > limit && last
        ? Buffer.from(last.created_at + '|' + last.id).toString('base64url') : undefined };
}
