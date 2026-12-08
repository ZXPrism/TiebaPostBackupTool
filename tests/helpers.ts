import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Job } from '../src/service/model';
import { JobQueue } from '../src/service/queue';
import { ServiceLogger } from '../src/service/logging';
import type { Runner } from '../src/service/worker';
import type { ArchiveStore } from '../src/service/storage';

export const test_backup = {
    title: '测试备份', backup_date: '2026-10-21T13:12:11.772Z', filename: 'backup.tar', floor_count: 1, image_count: 0,
};

export function create_test_queue(root: string, runner: Runner, storage?: ArchiveStore): JobQueue {
    return new JobQueue(root, new ServiceLogger(root), runner, storage);
}

export async function temp_directory(t: TestContext, prefix: string): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), prefix));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

export async function wait_until(ready: () => boolean, description: string): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!ready()) {
        if (Date.now() >= deadline) { throw new Error(`Timed out waiting for ${description}`); }
        await delay(10);
    }
}

export function wait_for_job(job: Job): Promise<void> {
    return wait_until(() => job.status !== 'running' && job.status !== 'queued', `job ${job.id}`);
}

export async function read_tar_entries(path: string): Promise<Map<string, Buffer>> {
    const tar = await readFile(path);
    const entries = new Map<string, Buffer>();
    for (let offset = 0; tar[offset];) {
        const name = tar.toString('utf8', offset, offset + 100).split('\0')[0];
        const size = parseInt(tar.toString('ascii', offset + 124, offset + 135), 8);
        entries.set(name, tar.subarray(offset + 512, offset + 512 + size));
        offset += 512 + Math.ceil(size / 512) * 512;
    }
    return entries;
}
