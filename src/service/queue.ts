import { TrafficLimitError, TrafficUnavailableError } from './traffic';
import { PostUnavailableError } from './api';
import { statfsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { config } from './config';
import { parse_post_url, type Job, type Progress } from './model';
import type { Runner } from './worker';
import type { ServiceLogger, LogLevel } from './logging';
import { remove_local_archive, type ArchiveStore, type StoredArchive } from './storage';
import { record_progress } from './progress';
import { archive_filename } from './filename';

export class ServiceUnavailableError extends Error {
    constructor() { super('服务正在停止'); }
}

type JobPosition = Pick<Job, 'created_at' | 'id'>;

export function newest_first(a: JobPosition, b: JobPosition): number {
    if (a.created_at !== b.created_at) { return a.created_at > b.created_at ? -1 : 1; }
    if (a.id === b.id) { return 0; }
    return a.id > b.id ? -1 : 1;
}

export class QueueFullError extends Error {
    constructor() { super('任务队列已满，请稍后再试'); }
}

export class DiskSpaceError extends Error {
    constructor() { super('服务器磁盘空间不足，暂时无法开始备份'); }
}

/** A single worker with durable job records. Interrupted jobs are never reported as complete. */
export class JobQueue {
    private readonly jobs = new Map<string, Job>();
    private readonly jobs_by_post = new Map<number, Job[]>();
    private readonly admissions = new Map<number, Promise<Job>>();
    private readonly fatal = new AbortController();
    private running = false;
    private stopped = false;
    private current?: AbortController;
    private task?: Promise<void>;
    private writes = Promise.resolve();

    constructor(private readonly root: string, private readonly logger: ServiceLogger,
        private readonly runner: Runner, readonly storage?: ArchiveStore) {}

    async initialize(): Promise<void> {
        await this.log('info', 'queue_initializing', {});
        for (const name of await readdir(this.root)) {
            if (!/^[a-f0-9-]{36}$/.test(name)) { continue; }
            let job: Job;
            try {
                job = JSON.parse(await readFile(join(this.root, name, 'job.json'), 'utf8')) as Job;
                if (job.id !== name) { throw new Error('任务 ID 不匹配'); }
            } catch (error) {
                await this.log('warn', 'job_record_unreadable', { id: name, error });
                continue;
            }
            if (job.status === 'running' || job.status === 'queued') {
                job.status = 'failed';
                job.error = '服务在任务完成前停止，请重新提交';
                job.updated_at = new Date().toISOString();
                await this.save(job);
                await this.log('warn', 'interrupted', job.error, job.id);
            }
            const id_suffix = `_${job.post_id}.tar`;
            if (job.status === 'complete' && job.filename.endsWith(id_suffix)) {
                const prefix = job.filename.slice(0, -id_suffix.length);
                let filename = job.filename;
                try {
                    // Only an underscore can hide a character replaced in the original forum name.
                    const forum = prefix.includes('_')
                        ? JSON.parse(await readFile(join(this.directory(job.id), 'post.json'), 'utf8')).tieba_name
                        : prefix;
                    filename = archive_filename(forum, job.title);
                } catch (error) { await this.log('warn', 'archive_name_unavailable', error, job.id); }
                if (filename !== job.filename) {
                    job.filename = filename;
                    await this.save(job);
                }
            }
            this.jobs.set(job.id, job);
            this.index_job(job);
        }
        await this.log('info', 'queue_ready', { jobs: this.jobs.size });
        this.start();
    }

    health() {
        let running = false, queued = 0;
        for (const job of this.jobs.values()) {
            if (job.status === 'running') { running = true; }
            if (job.status === 'queued') { queued++; }
        }
        return { stopped: this.stopped, running, queued, max_pending: config.max_pending };
    }

    get failure(): AbortSignal { return this.fatal.signal; }
    get(id: string): Job | undefined { return this.jobs.get(id); }
    list(): Job[] { return [...this.jobs.values()].sort(newest_first); }
    for_post(post_id: number): Job[] {
        return [...(this.jobs_by_post.get(post_id) ?? [])].sort(newest_first);
    }

    private index_job(job: Job): void {
        const jobs = this.jobs_by_post.get(job.post_id);
        if (jobs) { jobs.push(job); }
        else { this.jobs_by_post.set(job.post_id, [job]); }
    }

    directory(id: string): string { return join(this.root, id); }

    log(level: LogLevel, event: string, detail: unknown, id?: string): Promise<void> {
        return this.logger.write(level, event, detail, id);
    }

    private check_disk_space(): void {
        const space = statfsSync(this.root, { bigint: true });
        if (space.bavail * space.bsize < BigInt(config.min_free_disk_bytes)) { throw new DiskSpaceError(); }
    }

    async submit(input: unknown): Promise<Job> {
        if (this.stopped) { throw new ServiceUnavailableError(); }
        const post = parse_post_url(input);
        const previous = this.admissions.get(post.id) ?? this.jobs_by_post.get(post.id)?.find(job => job.status === 'queued' || job.status === 'running');
        if (previous) { return previous; }
        await this.storage?.traffic?.check();
        if (this.stopped) { throw new ServiceUnavailableError(); }
        const admitting = this.admissions.get(post.id);
        if (admitting) { return admitting; }
        const pending = [...this.jobs.values()].filter(job => job.status === 'queued' || job.status === 'running');
        const existing = pending.find(job => job.post_id === post.id);
        if (existing) {
            await this.log('debug', 'reused_pending_job', { post_id: post.id }, existing.id);
            return existing;
        }
        if (pending.length + this.admissions.size >= config.max_pending) { throw new QueueFullError(); }
        this.check_disk_space();
        const now = new Date().toISOString();
        const job: Job = {
            id: randomUUID(), post_id: post.id, url: post.url, status: 'queued',
            created_at: now, updated_at: now, progress: { stage: '排队中' },
        };
        const admission = this.enqueue(job);
        this.admissions.set(post.id, admission);
        return admission;
    }

    private async enqueue(job: Job): Promise<Job> {
        try { await this.save(job); }
        finally { this.admissions.delete(job.post_id); }
        this.jobs.set(job.id, job);
        this.index_job(job);
        await this.log('info', 'queued', { post_id: job.post_id }, job.id);
        this.start();
        return job;
    }

    private save(job: Job): Promise<void> {
        const contents = JSON.stringify(job, null, 2);
        const write = this.writes.then(async () => {
            const dir = this.directory(job.id);
            await mkdir(dir, { recursive: true });
            await writeFile(join(dir, 'job.json.tmp'), contents);
            await rename(join(dir, 'job.json.tmp'), join(dir, 'job.json'));
        });
        this.writes = write.catch(() => undefined);
        return write;
    }

    private start(): void {
        if (this.running || this.stopped) { return; }
        this.running = true;
        this.task = this.drain().catch(async error => {
            this.stopped = true;
            this.fatal.abort(error);
            await this.log('fatal', 'queue_stopped', error);
        }).finally(() => {
            this.running = false;
            if (!this.stopped && this.list().some(job => job.status === 'queued')) { this.start(); }
        });
    }

    private async wait_for_traffic(signal: AbortSignal): Promise<void> {
        while (this.storage?.traffic) {
            signal.throwIfAborted();
            try { await this.storage.traffic.check(); return; }
            catch (error) {
                if (!(error instanceof TrafficUnavailableError)) { throw error; }
                await delay(error.retry_after_ms, undefined, { signal });
            }
        }
    }

    private async drain(): Promise<void> {
        while (!this.stopped) {
            const job = [...this.jobs.values()].filter(item => item.status === 'queued')
                .sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
            if (!job) { return; }
            const controller = new AbortController();
            this.current = controller;
            let timer: NodeJS.Timeout | undefined;
            let terminal: Job;
            let archive: StoredArchive | undefined;
            try {
                await this.wait_for_traffic(controller.signal);
                controller.signal.throwIfAborted();
                timer = setTimeout(() => controller.abort(new Error(`任务运行超过 ${config.job_timeout_ms / 60000} 分钟，已中止`)), config.job_timeout_ms);
                this.check_disk_space();
                job.status = 'running';
                job.updated_at = new Date().toISOString();
                await this.save(job);
                await this.log('info', 'started', { post_id: job.post_id }, job.id);
                let last_phase: ReturnType<typeof record_progress> | undefined;
                let next_checkpoint = 0;
                const update_progress = async (progress: Progress) => {
                    const now = Date.now();
                    const phase = record_progress(job, progress, now);
                    job.updated_at = new Date(now).toISOString();
                    if (phase === last_phase && performance.now() < next_checkpoint) { return; }
                    last_phase = phase;
                    next_checkpoint = performance.now() + 5000;
                    await this.save(job);
                    await this.log('debug', 'progress', progress, job.id);
                };
                const result = await this.runner(job, this.directory(job.id), update_progress,
                    controller.signal, (level, event, detail) => this.log(level, event, detail, job.id));
                controller.signal.throwIfAborted();
                if (this.storage) {
                    await this.log('info', 'archive_upload_started', {}, job.id);
                    archive = await this.storage.publish(job.id, this.directory(job.id), result.filename, update_progress, controller.signal);
                    await this.log('info', 'archive_upload_verified', {}, job.id);
                }
                controller.signal.throwIfAborted();
                terminal = { ...job, ...result, archive, status: 'complete', progress: { stage: '备份完成' } };
            } catch (error) {
                const reason = controller.signal.aborted ? controller.signal.reason : error;
                const failure_reason = reason instanceof PostUnavailableError ? reason.failure_reason
                    : reason instanceof DiskSpaceError ? 'disk_space' : reason instanceof TrafficLimitError ? 'traffic_limit' : undefined;
                terminal = { ...job, status: 'failed', error: reason instanceof Error ? reason.message : String(reason),
                    failure_reason, progress: { stage: '备份失败' } };
                await this.log('error', 'failed', error, job.id);
            } finally {
                clearTimeout(timer);
                this.current = undefined;
            }
            terminal.updated_at = new Date().toISOString();
            try {
                await this.save(terminal);
                Object.assign(job, terminal);
            } finally {
                if (archive && !job.archive) {
                    try { await this.storage?.discard(archive); }
                    catch (error) { await this.log('error', 'archive_cleanup_failed', error, job.id); }
                }
            }
            if (terminal.status === 'complete') { await this.log('info', 'complete', terminal, job.id); }
            if (job.archive) {
                try { await remove_local_archive(this.directory(job.id)); }
                catch (error) { await this.log('warn', 'local_archive_cleanup_failed', error, job.id); }
            }
        }
    }

    async close(): Promise<void> {
        this.stopped = true;
        this.current?.abort(new Error('服务正在停止，任务已中止'));
        await Promise.allSettled(this.admissions.values());
        await this.task;
        await this.writes;
        await this.log('info', 'queue_closed', {});
        await this.logger.flush();
        this.failure.throwIfAborted();
    }
}
