import { temp_directory, wait_for_job } from './helpers';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, access, open, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquire_server_lock } from '../src/service/lock';

async function server_config(directory: string, port = 0): Promise<string> {
    const value = JSON.parse(await readFile('config.json', 'utf8'));
    Object.assign(value, { data_dir: directory, host: '127.0.0.1', port });
    value.cos.enabled = false;
    const path = join(directory, 'config.json');
    await writeFile(path, JSON.stringify(value));
    return path;
}

function launch_service(config_path: string, preload?: string) {
    const args = ['--import', 'tsx'];
    if (preload) { args.push('--import', preload); }
    const child = spawn(process.execPath, [...args, 'src/service/server.ts'], {
        env: { ...process.env, TIEBA_COOKIE: 'BDUSS=synthetic-startup', TIEBA_CONFIG: config_path },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    const listening = new Promise<string | undefined>((resolve, reject) => {
        let output = '';
        child.stdout.on('data', chunk => {
            output += chunk;
            const match = output.match(/http:\/\/127\.0\.0\.1:\d+/);
            if (match) { resolve(match[0]); }
        });
        child.once('error', reject);
        child.once('close', () => resolve(undefined));
    });
    return { child, closed, listening, get stderr() { return stderr; } };
}

test('service starts, holds a durable lock and releases it on SIGTERM', { timeout: 15000 }, async t => {
    const directory = await temp_directory(t, 'tieba-server-');
    const service = launch_service(await server_config(directory));
    try {
        const origin = await service.listening;
        assert(origin, service.stderr);
        await assert.rejects(acquire_server_lock(join(directory, 'server.lock')), /数据目录已被服务占用/);
        const initial_log = await readFile(join(directory, 'jobs/service.log'), 'utf8');
        assert.match(initial_log, /"level":"info","event":"service_starting"/);
        assert.match(initial_log, /"level":"debug","event":"service_configuration"/);
        assert.match(initial_log, /"event":"service_listening"/);
        const response = await fetch(`${origin}/api/posts?url=123`);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), { post_id: 123, url: 'https://tieba.baidu.com/p/123', backups: [], last_attempt_failed: false });
        assert.equal((await fetch(`${origin}/api/jobs`)).status, 404);
        assert.equal((await fetch(origin)).status, 200);
        assert.equal((await fetch(`${origin}/.data/session.json`)).status, 404);
        {
            const failed_directory = await temp_directory(t, 'tieba-server-failed-');
            const failed = spawn(process.execPath, ['--import', 'tsx', 'src/service/server.ts'], {
                env: { ...process.env, TIEBA_COOKIE: 'BDUSS=synthetic-startup', TIEBA_CONFIG: await server_config(failed_directory, Number(new URL(origin).port)) }, stdio: 'ignore',
            });
            const [code] = await once(failed, 'close');
            assert.notEqual(code, 0);
            const failed_log = await readFile(join(failed_directory, 'jobs/service.log'), 'utf8');
            assert.match(failed_log, /"level":"fatal","event":"service_startup_failed"/);
            assert.match(failed_log, /EADDRINUSE/);
            await (await acquire_server_lock(join(failed_directory, 'server.lock'))).close();
        }
    } finally {
        service.child.kill('SIGTERM');
        await service.closed;
    }
    assert.equal(await readFile(join(directory, 'server.lock'), 'utf8'), `pid=${service.child.pid}\n`);
    await (await acquire_server_lock(join(directory, 'server.lock'))).close();
    assert.equal(service.stderr, '');
    const final_log = await readFile(join(directory, 'jobs/service.log'), 'utf8');
    assert.match(final_log, /"level":"trace","event":"http_request"/);
    assert.match(final_log, /"level":"info","event":"http_response"/);
    assert.match(final_log, /"level":"warn","event":"http_response"/);
    assert.match(final_log, /"level":"info","event":"service_stopped"/);
});


test('after SIGKILL exactly one concurrent restart acquires the data directory', { timeout: 15000 }, async t => {
    const directory = await temp_directory(t, 'tieba-server-killed-');
    const config_path = await server_config(directory);
    const first = launch_service(config_path);
    const services = [first];
    try {
        assert(await first.listening, first.stderr);
        first.child.kill('SIGKILL');
        await first.closed;
        const contenders = [launch_service(config_path), launch_service(config_path)];
        services.push(...contenders);
        const listening = await Promise.all(contenders.map(service => service.listening));
        assert.equal(listening.filter(Boolean).length, 1);
        const loser = contenders[listening.indexOf(undefined)];
        assert.equal((await loser.closed)[0], 1);
        assert(loser.stderr.includes(join(directory, 'server.lock')));
        assert.match(loser.stderr, /数据目录已被服务占用/);
        const origin = listening.find(Boolean);
        assert.equal((await fetch(`${origin}/api/posts?url=123`)).status, 200);
    } finally {
        for (const service of services) { service.child.kill('SIGTERM'); }
        await Promise.all(services.map(service => service.closed));
    }
});

test('lock acquisition respects live legacy owners and releases the handle if writing the PID fails', async t => {
    const directory = await temp_directory(t, 'tieba-lock-write-');
    const path = join(directory, 'server.lock');
    await writeFile(path, String(process.ppid));
    await assert.rejects(acquire_server_lock(path), /数据目录已被服务占用/);
    assert.equal(await readFile(path, 'utf8'), String(process.ppid));
    const old = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await once(old, 'close');
    await writeFile(path, String(old.pid));
    const handle = await open(path);
    const prototype = Object.getPrototypeOf(handle);
    await handle.close();
    const failure = t.mock.method(prototype, 'writeFile', async () => { throw new Error('PID write failed'); });
    try { await assert.rejects(acquire_server_lock(path), /PID write failed/); }
    finally { failure.mock.restore(); }
    await (await acquire_server_lock(path)).close();
});

test('a shutdown failure is reported and the lock is released', { timeout: 15000 }, async t => {
    const directory = await temp_directory(t, 'tieba-shutdown-error-');
    const preload = join(directory, 'fail-close.mjs');
    const queue_module = pathToFileURL(resolve('src/service/queue.ts')).href;
    await writeFile(preload, `import { JobQueue } from ${JSON.stringify(queue_module)};
        JobQueue.prototype.close = async () => { throw new Error('injected queue close failure'); };`);
    const service = launch_service(await server_config(directory), pathToFileURL(preload).href);
    try {
        assert(await service.listening, service.stderr);
        service.child.kill('SIGTERM');
        assert.equal((await service.closed)[0], 1);
        assert.match(service.stderr, /服务停止失败：injected queue close failure/);
        assert.match(await readFile(join(directory, 'jobs/service.log'), 'utf8'), /"event":"service_shutdown_failed"/);
        await (await acquire_server_lock(join(directory, 'server.lock'))).close();
    } finally { service.child.kill('SIGKILL'); await service.closed; }
});

test('a failed final job write exits the service and the next process recovers the interrupted record', { timeout: 15000 }, async t => {
    const directory = await temp_directory(t, 'tieba-final-write-');
    const preload = join(directory, 'fail-final-write.mjs');
    const queue_module = pathToFileURL(resolve('src/service/queue.ts')).href;
    await writeFile(preload, `import { JobQueue } from ${JSON.stringify(queue_module)};
        const initialize = JobQueue.prototype.initialize;
        JobQueue.prototype.initialize = function () {
            this.runner = async () => ({ filename: 'backup.tar', floor_count: 1, image_count: 0 });
            return initialize.call(this);
        };
        const save = JobQueue.prototype.save;
        JobQueue.prototype.save = function (job) {
            if (job.status === 'complete') throw new Error('ENOSPC during final save');
            return save.call(this, job);
        };`);
    const path = await server_config(directory);
    const service = launch_service(path, pathToFileURL(preload).href);
    try {
        const origin = await service.listening;
        assert(origin, service.stderr);
        const response = await fetch(origin + '/api/jobs', { method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: '{"url":"123"}' });
        assert.equal(response.status, 202);
        const { active } = await response.json();
        assert.deepEqual(await service.closed, [1, null]);
        assert.match(service.stderr, /ENOSPC during final save/);
        const restarted = launch_service(path);
        try {
            assert(await restarted.listening, restarted.stderr);
            const record = JSON.parse(await readFile(join(directory, 'jobs', active.id, 'job.json'), 'utf8'));
            assert.equal(record.status, 'failed');
            assert.match(record.error, /服务在任务完成前停止/);
        } finally { restarted.child.kill('SIGTERM'); await restarted.closed; }
    } finally { service.child.kill('SIGKILL'); await service.closed; }
});

test('native HTTP sends signed forms and cookies over the wire and does not follow redirects', async () => {
    const { createServer } = await import('node:http');
    const { open_http_session } = await import('../src/service/transport');
    const { create_api_request, RequestPacer } = await import('../src/service/api');
    const previous = process.env.TIEBA_COOKIE;
    process.env.TIEBA_COOKIE = 'BDUSS=synthetic-session';
    let requests = 0;
    const server = createServer(async (request, response) => {
        requests++;
        if (request.url === '/redirect') {
            response.writeHead(302, { Location: '/unexpected' }); response.end(); return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) { chunks.push(chunk); }
        const form = new URLSearchParams(Buffer.concat(chunks).toString());
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ error_code: 0, data: { method: request.method,
            cookie: request.headers.cookie, type: request.headers['content-type'],
            kz: form.get('kz'), sign: form.get('sign'), referer: request.headers.referer } }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const signal = new AbortController().signal;
    const session = await open_http_session(signal, (url, options) => fetch(`http://127.0.0.1:${address.port}${new URL(String(url)).pathname}`, options));
    try {
        const result = await create_api_request(session.request, 'https://tieba.baidu.com/p/123', new RequestPacer(0), signal)('/c/f/pb/page_pc', { kz: '123' }) as Record<string, unknown>;
        assert.equal(result.method, 'POST');
        assert.equal(result.cookie, 'BDUSS=synthetic-session');
        assert.match(String(result.type), /application\/x-www-form-urlencoded/);
        assert.equal(result.kz, '123');
        assert.match(String(result.sign), /^[a-f0-9]{32}$/);
        assert.equal(result.referer, 'https://tieba.baidu.com/p/123');
        const response = await session.request.get('https://tieba.baidu.com/redirect', {});
        assert.equal(response.status(), 302);
        await response.dispose();
        assert.equal(requests, 2);
        for (const [url, options] of [
            ['https://tieba.baidu.com/c/f/pb/page_pc', {}],
            ['https://imgsrc.baidu.com/c/f/pb/page_pc', { authenticated: true }],
        ] as const) {
            const anonymous = await session.request.post(url, { ...options, headers: { cookie: 'caller-supplied=fixture' } });
            assert.equal(JSON.parse(await anonymous.text()).data.cookie, undefined);
            await anonymous.dispose();
        }
    } finally {
        await session.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        if (previous === undefined) { delete process.env.TIEBA_COOKIE; } else { process.env.TIEBA_COOKIE = previous; }
    }
});


test('service rejects missing or invalid environment cookies before taking the data lock', { timeout: 15000 }, async t => {
    for (const cookie of [undefined, '', 'BAIDUID=synthetic-private-value']) {
        const directory = await temp_directory(t, 'tieba-server-cookie-');
        const env: NodeJS.ProcessEnv = { ...process.env, TIEBA_CONFIG: await server_config(directory) };
        delete env.TIEBA_COOKIE;
        if (cookie !== undefined) { env.TIEBA_COOKIE = cookie; }
        const child = spawn(process.execPath, ['--import', 'tsx', 'src/service/server.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '', stderr = '';
        child.stdout.on('data', chunk => { output += String(chunk); });
        child.stderr.on('data', chunk => { stderr += String(chunk); });
        const [code] = await once(child, 'close');
        assert.equal(code, 1);
        assert.equal(output, '');
        assert.match(stderr, cookie === undefined ? /服务启动失败：未设置 TIEBA_COOKIE/ : /服务启动失败：登录 Cookie 无效/);
        const log = await readFile(join(directory, 'jobs/service.log'), 'utf8');
        assert.match(log, /"level":"fatal","event":"service_startup_failed"/);
        assert(!log.includes('service_listening'));
        assert(!(stderr + log).includes('synthetic-private-value'));
        await assert.rejects(access(join(directory, 'server.lock')));
    }
});

test('configured base paths cover redirects, assets, queries, submissions, snapshots and downloads', async t => {
    const { JobQueue } = await import('../src/service/queue');
    const { create_app } = await import('../src/service/http');
    const { rm } = await import('node:fs/promises');
    const post = JSON.parse(await readFile('tests/regression/post.json', 'utf8'));
    for (const prefix of ['', '/tpbt', '/tools/archive']) {
        const root = await temp_directory(t, 'tieba-prefix-');
        let release!: () => void;
        const hold = new Promise<void>(resolve => { release = resolve; });
        const queue = new JobQueue(root, async (_job, directory) => {
            await hold;
            await writeFile(join(directory, 'post.json'), JSON.stringify(post));
            await writeFile(join(directory, 'backup.tar'), 'test archive');
            return { filename: 'backup.tar', floor_count: 28, image_count: 20 };
        });
        await queue.initialize();
        const server = create_app(queue, prefix);
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        assert(address && typeof address !== 'string');
        const origin = `http://127.0.0.1:${address.port}`;
        const base = origin + prefix;
        try {
            if (prefix) {
                const redirect = await fetch(base + '?x=1', { redirect: 'manual' });
                assert.equal(redirect.status, 308);
                assert.equal(redirect.headers.get('location'), prefix + '/?x=1');
                for (const path of ['/', '/api/posts?url=1234', prefix + '-other/', prefix + '/.codex/server.md']) {
                    assert.equal((await fetch(origin + path)).status, 404);
                }
            }
            for (const asset of ['/', '/app.js', '/style.css']) {
                const get = await fetch(base + asset);
                const head = await fetch(base + asset, { method: 'HEAD' });
                assert.equal(get.status, 200);
                assert.equal(head.status, 200, 'HEAD ' + base + asset);
                const body = await get.text();
                assert.equal(await head.text(), '');
                assert.equal(head.headers.get('content-length'), String(Buffer.byteLength(body)));
                for (const header of ['content-length', 'content-type', 'content-security-policy']) {
                    assert.equal(head.headers.get(header), get.headers.get(header));
                }
                if (asset === '/') {
                    assert(body.includes('src="./app.js"'));
                    assert(body.includes('href="./style.css"'));
                }
            }
            assert.equal((await fetch(base + '/missing.css', { method: 'HEAD' })).status, 404);
            const url = base + '/api/posts?url=' + encodeURIComponent('https://tieba.baidu.com/p/3022463586?pn=1');
            assert.deepEqual((await (await fetch(url)).json()).backups, []);
            const submitted = await fetch(base + '/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ url: String(post.id) }) });
            assert.equal(submitted.status, 202);
            const submission = await submitted.json();
            assert.deepEqual(submission.backups, []);
            const job = queue.list()[0];
            assert.equal(submission.active.id, job.id);
            const watching = url + '&watch=' + job.id;
            const update = await (await fetch(watching)).json();
            assert.equal(update.active.id, job.id);
            assert(!('backups' in update));
            assert.deepEqual((await (await fetch(url + '&watch=previous-job')).json()).backups, []);
            release();
            await wait_for_job(job);
            const result = await (await fetch(watching)).json();
            assert.equal(result.backups.length, 1);
            const endpoint = base + '/api/jobs/' + result.backups[0].id;
            const snapshot = await (await fetch(endpoint + '/snapshot')).json();
            assert.equal(snapshot.floors.length, 5);
            assert.deepEqual(await (await fetch(endpoint + '/post.json')).json(), post);
            assert.equal(await (await fetch(endpoint + '/download')).text(), 'test archive');
            const directory = queue.directory(result.backups[0].id);
            await writeFile(join(directory, 'snapshot.json'), JSON.stringify(snapshot));
            await rm(join(directory, 'post.json'));
            assert.deepEqual(await (await fetch(endpoint + '/snapshot')).json(), snapshot);
        } finally {
            release();
            await queue.close();
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    }
});

test('full queue exposes its actionable message but other submission failures stay generic', async t => {
    const { JobQueue } = await import('../src/service/queue');
    const { create_app } = await import('../src/service/http');
    const { config } = await import('../src/service/config');
    const root = await temp_directory(t, 'tieba-full-queue-');
    const queue = new JobQueue(root, async (_job, _directory, _progress, signal) => {
        await new Promise<void>((_resolve, reject) => {
            signal.throwIfAborted();
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
        throw new Error('unreachable');
    });
    await queue.initialize();
    const server = create_app(queue);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    const submit = (id: number) => fetch(origin + '/api/jobs', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ url: String(id) }),
    });
    try {
        for (let id = 1; id <= config.max_pending; id++) { assert.equal((await submit(id)).status, 202); }
        const full = await submit(config.max_pending + 1);
        assert.equal(full.status, 503);
        assert.deepEqual(await full.json(), { error: '任务队列已满，请稍后再试' });
        assert.equal((await submit(1)).status, 202, 'An existing task can still be reused');
        await queue.close();
        const stopped = await submit(config.max_pending + 1);
        assert.equal(stopped.status, 503);
        assert.deepEqual(await stopped.json(), { error: '暂时无法开始备份，请稍后再试' });
    } finally {
        await queue.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
