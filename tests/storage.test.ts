import type { ExportedPost } from '../src/shared/types';
import { create_snapshot } from '../src/service/snapshot';
import { create_test_queue, temp_directory, test_backup, wait_for_job } from './helpers';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFile, readFile, access, mkdir, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { join } from 'node:path';
import COS from 'cos-nodejs-sdk-v5';
import { cos_config, CosArchiveStore, type ArchiveStore } from '../src/service/storage';
import { config } from '../src/service/config';
import { create_app } from '../src/service/http';

const options = { bucket: 'example-1234567890', region: 'ap-guangzhou', secret_id: 'test-id', secret_key: 'test-key' };
test('COS is opt-in and incomplete configuration fails without revealing secrets', () => {
    assert.equal(cos_config({}), undefined);
    assert.throws(() => cos_config({ TIEBA_COS_SECRET_KEY: 'private-key' }, { ...config.cos, enabled: true }), error =>
        error instanceof Error && error.message.includes('TIEBA_COS_SECRET_ID') && !error.message.includes('private-key'));
});

test('COS uploads private verified representations, signs downloads and preserves source on verification failure', async t => {
    const directory = await temp_directory(t, 'tieba-cos-');
    await writeFile(join(directory, 'backup.tar'), 'archive content '.repeat(1000));
    const uploaded: COS.UploadFileParams[] = [];
    const deleted: string[] = [];
    const client = {
        uploadFile(params: COS.UploadFileParams, callback: (error: unknown) => void) {
            uploaded.push(params);
            params.onTaskReady?.('task');
            callback(null);
        },
        async headObject() {
            const params = uploaded.at(-1);
            assert(params);
            return { headers: { 'content-length': String((await stat(params.FilePath)).size), 'content-encoding': params.ContentEncoding } };
        },
        async deleteObject(params: COS.ObjectParams) { deleted.push(params.Key); },
    } as unknown as COS;
    const store = new CosArchiveStore(options, client);
    const counts: number[] = [];
    const archive = await store.publish('test-job', directory, '测试.tar', async value => { counts.push(value.current ?? 0); }, new AbortController().signal);
    assert.equal(uploaded.length, 2);
    assert.deepEqual(uploaded.map(value => value.ContentEncoding), [undefined, 'gzip']);
    assert(uploaded.every(value => value.ACL === 'private' && value.ContentDisposition?.includes(encodeURIComponent('测试.tar'))));
    assert((counts.at(-1) ?? 0) > 0);
    const signing = new CosArchiveStore(options);
    for (const method of ['GET', 'HEAD'] as const) {
        for (const encoding of ['identity', 'gzip'] as const) {
            const url = new URL(await signing.url(archive, encoding, method, "测试吧_It's (100%)！.tar"));
            assert.equal(url.protocol, 'https:');
            assert.equal(url.pathname, '/backups/test-job/' + encoding);
            assert.equal(url.searchParams.get('q-url-param-list'), 'response-content-disposition');
            assert.equal(url.searchParams.get('response-content-disposition'),
                'attachment; filename="backup.tar"; filename*=UTF-8\'\'%E6%B5%8B%E8%AF%95%E5%90%A7_It%27s%20%28100%25%29%EF%BC%81.tar');
            assert(url.searchParams.has('q-signature'));
        }
    }
    client.headObject = (() => Promise.resolve({ ETag: '', headers: { 'content-length': '0' } })) as typeof client.headObject;
    await assert.rejects(store.publish('bad', directory, 'backup.tar', async () => {}, new AbortController().signal), /校验失败/);
    assert.deepEqual(deleted, ['backups/bad/identity']);
    await access(join(directory, 'backup.tar'));
});

test('COS cancellation stops upload and never publishes a successful result', async t => {
    const directory = await temp_directory(t, 'tieba-cancel-');
    await writeFile(join(directory, 'backup.tar'), 'archive');
    const controller = new AbortController();
    const events: string[] = [];
    const client = {
        uploadFile(params: COS.UploadFileParams) {
            controller.abort(new Error('cancelled'));
            setImmediate(() => { params.onTaskStart?.({ id: 'upload' } as COS.Task); events.push('registered'); });
        },
        cancelTask(task: string) { events.push('cancel ' + task); },
        async headObject() { return {}; },
        async deleteObject(params: COS.ObjectParams) { events.push('delete ' + params.Key); },
    } as unknown as COS;
    await assert.rejects(new CosArchiveStore(options, client).publish('job', directory, 'backup.tar', async () => {}, controller.signal), /cancelled/);
    assert.deepEqual(events, ['registered', 'cancel upload', 'delete backups/job/identity']);
    await access(join(directory, 'backup.tar'));
});

test('a failed or aborted multipart gzip upload rolls back both keys and its unfinished parts', async t => {
    const directory = await temp_directory(t, 'tieba-cos-rollback-');
    await writeFile(join(directory, 'backup.tar'), randomBytes(8 * 1024 * 1024 + 1));
    for (const failure of ['upload', 'cancel', 'head', 'cleanup']) {
        const controller = new AbortController();
        const objects = new Map<string, COS.UploadFileParams>();
        const aborted: string[] = [], deleted: string[] = [];
        const client = {
            uploadFile(params: COS.UploadFileParams, callback: (error?: unknown, result?: { VersionId: string }) => void) {
                objects.set(params.Key, params); // Even a lost PUT response may leave an object.
                params.onTaskStart?.({ id: params.Key } as COS.Task);
                if (params.ContentEncoding === 'gzip') {
                    if (failure === 'cancel') { controller.abort(new Error('cancelled')); return; }
                    if (failure !== 'head') { callback({ code: 'UploadError', message: 'SECRET' }); return; }
                }
                callback(null, { VersionId: params.Key + '/v1' });
            },
            cancelTask(task: string) { assert.equal(task, 'backups/job/gzip'); },
            async headObject({ Key }: COS.ObjectParams) {
                const params = objects.get(Key);
                assert(params);
                if (params.ContentEncoding === 'gzip') { throw Object.assign(new Error('SECRET'), { code: 'HeadError' }); }
                return { headers: { 'content-length': String((await stat(params.FilePath)).size) } };
            },
            async abortUploadTask(params: COS.AbortUploadTaskParams) {
                assert.equal(params.Level, 'file');
                aborted.push(params.Key);
                return { errorList: failure === 'cleanup' ? [{ UploadId: 'SECRET' }] : [] };
            },
            async deleteObject({ Key, VersionId }: COS.ObjectParams & { VersionId?: string }) {
                deleted.push(Key);
                if (failure === 'head' || Key.endsWith('/identity')) { assert.equal(VersionId, Key + '/v1'); }
                if (failure === 'cleanup' && Key.endsWith('/identity')) { throw Object.assign(new Error('SECRET'), { code: 'DeleteError' }); }
                objects.delete(Key);
            },
        } as unknown as COS;
        const expected = failure === 'head' ? /HeadError/ : failure === 'cancel' ? /cancelled/ : /UploadError/;
        await assert.rejects(new CosArchiveStore(options, client).publish('job', directory, 'test.tar', async () => {}, controller.signal), error => {
            assert(error instanceof Error);
            assert.match(error.message, expected);
            assert(!error.message.includes('SECRET'));
            if (failure === 'cleanup') { assert.match(error.message, /分块上传清理失败.*DeleteError/); }
            return true;
        });
        assert.deepEqual(aborted, failure === 'head' ? [] : ['backups/job/gzip']);
        assert.deepEqual(deleted, ['backups/job/identity', 'backups/job/gzip']);
        assert.equal(objects.size, failure === 'cleanup' ? 1 : 0);
        await access(join(directory, 'backup.tar'));
    }
});

test('queue persists COS references before cleanup; snapshots and redirects survive restart; failed upload retains files', async t => {
    const directory = await temp_directory(t, 'tieba-store-');
    const post = JSON.parse(await readFile('tests/regression/post.json', 'utf8')) as ExportedPost;
    post.tieba_name = '🍊&茶吧';
    const filename = '🍊&茶吧_能玩了！.tar';
    let fail = false;
    const storage: ArchiveStore = {
        async publish(_id, directory) {
            await access(join(directory, 'backup.tar'));
            if (fail) { throw new Error('upload failed'); }
            return { bucket: options.bucket, region: options.region, prefix: 'backups/example' };
        },
        async url(_archive, encoding, method, name) {
            assert.equal(name, filename);
            return 'https://example.invalid/' + encoding + '?method=' + method;
        },
        async discard() {},
    };
    const runner = async (_job: unknown, directory: string) => {
        await writeFile(join(directory, 'backup.tar'), 'archive');
        await writeFile(join(directory, 'post.json'), JSON.stringify(post));
        await writeFile(join(directory, 'snapshot.json'), JSON.stringify(create_snapshot(post)));
        return { title: post.title, backup_date: post.backup_date, filename: '__茶吧_3022463586.tar', floor_count: 28, image_count: 20 };
    };
    const queue = create_test_queue(directory, runner, storage);
    await queue.initialize();
    const job = await queue.submit('3022463586');
    await wait_for_job(job);
    await queue.close();
    assert.equal(job.status, 'complete');
    const record = JSON.parse(await readFile(join(directory, job.id, 'job.json'), 'utf8'));
    assert(record.archive);
    await assert.rejects(access(join(directory, job.id, 'backup.tar')));
    await access(join(directory, job.id, 'post.json'));
    const restored = create_test_queue(directory, runner, storage);
    await restored.initialize();
    assert.deepEqual(JSON.parse(await readFile(join(directory, job.id, 'job.json'), 'utf8')), { ...record, filename });
    const server = create_app(restored, '/tpbt');
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const api = `http://127.0.0.1:${address.port}/tpbt/api/v1`;
    const endpoint = `${api}/backups/${job.id}`;
    try {
        const history = await (await fetch(`${api}/posts/${job.post_id}`)).json();
        assert.deepEqual(history.backups, [{ id: job.id, title: post.title, backup_date: post.backup_date,
            filename, floor_count: 28, image_count: 20 }]);
        const snapshot = await (await fetch(endpoint + '/snapshot')).json();
        assert.equal(snapshot.floors.length, 5);
        const response = await fetch(endpoint + '/archive', { redirect: 'manual', headers: { 'Accept-Encoding': 'gzip' } });
        assert.equal(response.status, 302);
        assert.equal(response.headers.get('location'), 'https://example.invalid/gzip?method=GET');
        const head = await fetch(endpoint + '/archive', { method: 'HEAD', redirect: 'manual', headers: { 'Accept-Encoding': 'gzip' } });
        assert.equal(head.status, 302);
        assert.equal(head.headers.get('location'), 'https://example.invalid/gzip?method=HEAD');
        for (const redirect of [response, head]) {
            assert.equal(redirect.headers.get('vary'), 'Accept-Encoding');
            assert.equal(redirect.headers.get('access-control-allow-origin'), '*');
        }
        const location = await (await fetch(endpoint + '/archive-url', { headers: { 'Accept-Encoding': 'gzip' } })).json();
        assert.equal(location.url, 'https://example.invalid/gzip?method=GET');
        fail = true;
        const failed = await restored.submit('3022463586');
        await wait_for_job(failed);
        assert.equal(failed.status, 'failed');
        assert.equal(failed.archive, undefined);
        await access(join(directory, failed.id, 'backup.tar'));
    } finally {
        await restored.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

test('a final write failure rolls back the verified archive and retains the local copy', async t => {
    const directory = await temp_directory(t, 'tieba-cos-final-write-');
    const archive = { bucket: options.bucket, region: options.region, prefix: 'backups/test' };
    const discarded: typeof archive[] = [];
    const queue = create_test_queue(directory, async (_job, dir) => {
        await writeFile(join(dir, 'backup.tar'), 'archive');
        await mkdir(join(dir, 'job.json.tmp'));
        return test_backup;
    }, {
        async publish() { return archive; },
        async discard(archive) { discarded.push(archive); },
        async url() { return ''; },
    });
    await queue.initialize();
    const stopped = once(queue.failure, 'abort', { signal: AbortSignal.timeout(5000) });
    const job = await queue.submit('123');
    await stopped;
    await assert.rejects(queue.close(), /EISDIR/);
    assert.deepEqual(discarded, [archive]);
    assert.equal(job.archive, undefined);
    assert.equal(job.status, 'running');
    assert.equal(await readFile(join(directory, job.id, 'backup.tar'), 'utf8'), 'archive');
    assert.equal(JSON.parse(await readFile(join(directory, job.id, 'job.json'), 'utf8')).status, 'running');
});

test('official SDK sends compressed bytes and download headers, and deletes uploaded versions on rollback', async t => {
    const { createServer } = await import('node:http');
    const { createHash } = await import('node:crypto');
    const { gunzipSync } = await import('node:zlib');
    const objects = new Map<string, { body: Buffer; encoding: string; disposition: string }>();
    const errors: unknown[] = [];
    const server = createServer(async (request, response) => {
        try {
            assert(request.headers.authorization?.includes('q-signature='));
            const url = new URL(request.url || '/', 'http://localhost');
            const key = url.pathname;
            if (request.method === 'PUT') {
                const chunks: Buffer[] = [];
                for await (const chunk of request) { chunks.push(chunk); }
                const body = Buffer.concat(chunks);
                assert.equal(request.headers['content-md5'], createHash('md5').update(body).digest('base64'));
                assert.equal(request.headers['x-cos-acl'], 'private');
                objects.set(key, { body, encoding: String(request.headers['content-encoding'] || 'identity'),
                    disposition: String(request.headers['content-disposition']) });
                response.writeHead(200, { ETag: '"' + createHash('md5').update(body).digest('hex') + '"', 'x-cos-version-id': 'v1' });
            } else if (request.method === 'DELETE') {
                assert.equal(url.searchParams.get('versionId'), 'v1');
                assert(objects.delete(key));
                response.writeHead(204);
            } else {
                assert.equal(request.method, 'HEAD');
                const object = objects.get(key);
                assert(object);
                response.writeHead(200, { 'Content-Length': key === '/backups/rollback/gzip' ? 0 : object.body.length, ETag: '"test"',
                    ...(object.encoding === 'identity' ? {} : { 'Content-Encoding': object.encoding }) });
            }
            response.end();
        } catch (error) { errors.push(error); response.writeHead(500); response.end(); }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    try {
        const directory = await temp_directory(t, 'tieba-sdk-');
        const content = Buffer.from('archive content '.repeat(3000));
        await writeFile(join(directory, 'backup.tar'), content);
        const client = new COS({ SecretId: options.secret_id, SecretKey: options.secret_key, Domain: `127.0.0.1:${address.port}`,
            Protocol: 'http:', UploadCheckContentMd5: true, Timeout: 2000 });
        const store = new CosArchiveStore(options, client);
        await store.publish('wire', directory, '备份.tar', async () => {}, new AbortController().signal);
        assert.deepEqual(errors, []);
        assert.equal(objects.size, 2);
        for (const object of objects.values()) {
            const decoded = object.encoding === 'gzip' ? gunzipSync(object.body) : object.body;
            assert.deepEqual(decoded, content);
            assert(object.disposition.includes(encodeURIComponent('备份.tar')));
        }
        await assert.rejects(store.publish('rollback', directory, '备份.tar', async () => {}, new AbortController().signal), /校验失败/);
        assert.deepEqual([...objects.keys()], ['/backups/wire/identity', '/backups/wire/gzip']);
        assert.deepEqual(errors, []);
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});
