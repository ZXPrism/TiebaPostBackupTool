import { mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import { config, data_dir, jobs_dir } from './config';
import { JobQueue } from './queue';
import { create_runner } from './worker';
import { create_app } from './http';
import { cos_config, CosArchiveStore } from './storage';
import { create_traffic_gate } from './traffic';
import { ServiceLogger } from './logging';
import { acquire_server_lock } from './lock';
import { load_cookie } from './session';

const logger = new ServiceLogger(jobs_dir);

async function report_failure(phase: 'startup' | 'shutdown', error: unknown): Promise<void> {
    process.exitCode = 1;
    console.error(`服务${phase === 'startup' ? '启动' : '停止'}失败：${error instanceof Error ? error.message : String(error)}`);
    await logger.write('fatal', `service_${phase}_failed`, error);
}

async function serve(queue: JobQueue): Promise<void> {
    const server = create_app(queue);
    const stopping = new AbortController();
    const stop = AbortSignal.any([stopping.signal, queue.failure]);
    const on_signal = (signal: NodeJS.Signals) => stopping.abort(signal);
    process.on('SIGINT', on_signal);
    process.on('SIGTERM', on_signal);
    try {
        await queue.initialize();
        if (stop.aborted) { return; }
        await new Promise<void>((resolve, reject) => {
            server.once('error', reject);
            server.listen(config.port, config.host, () => { server.off('error', reject); resolve(); });
        });
        const address = server.address();
        const port = address && typeof address !== 'string' ? address.port : config.port;
        const host = config.host.includes(':') ? `[${config.host}]` : config.host;
        await queue.log('info', 'service_listening', { url: `http://${host}:${port}${config.base_path}/` });
        console.log(`贴吧备份服务: http://${host}:${port}${config.base_path}/（采集后端 API，原生 HTTP，无浏览器，单任务执行）`);
        console.log(`内容接口串行，间隔至少 ${config.api_request_interval_ms} ms，临时错误最多重试 ${config.api_max_retries} 次；图片最多 ${config.image_concurrency} 并发，启动间隔至少 ${config.image_request_interval_ms} ms，不自动重试`);
        console.log(`接口任务上限 ${config.job_timeout_ms / 60000} 分钟，楼层及每层楼中楼分别最多 ${config.max_api_pages} 个接口分页`);
        if (!stop.aborted) { await once(stop, 'abort'); }
    } catch (error) {
        await report_failure('startup', error);
    } finally {
        const detail = { reason: stop.reason ?? 'startup_failed' };
        try {
            await queue.log('info', 'service_stopping', detail);
            try {
                if (server.listening) {
                    const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
                    server.closeAllConnections();
                    await closed;
                }
            } finally { await queue.close(); }
            await queue.log('info', 'service_stopped', detail);
        } catch (error) { await report_failure('shutdown', error); }
        finally {
            process.off('SIGINT', on_signal);
            process.off('SIGTERM', on_signal);
        }
    }
}

async function main(): Promise<void> {
    await mkdir(data_dir, { recursive: true, mode: 0o700 });
    await load_cookie();
    let storage: CosArchiveStore | undefined;
    const options = cos_config();
    if (options) {
        const traffic = create_traffic_gate(options, config.cos, (level, event, detail) => logger.write(level, event, detail));
        storage = new CosArchiveStore(options, undefined, traffic);
    }
    const queue = new JobQueue(jobs_dir, logger, create_runner(), storage);
    const lock_path = join(data_dir, 'server.lock');
    const lock = await acquire_server_lock(lock_path).catch(async error => {
        await logger.write('fatal', 'service_lock_failed', { path: lock_path, error });
        throw error;
    });
    try {
        await queue.log('info', 'service_starting', { pid: process.pid, backend: 'api' });
        await queue.log('debug', 'service_configuration', config);
        await serve(queue);
    } finally {
        await lock.close().catch(error => report_failure('shutdown', error));
    }
}

await main().catch(error => report_failure('startup', error));
