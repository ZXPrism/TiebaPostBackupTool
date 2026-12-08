import { create_test_queue, temp_directory, test_backup } from './helpers';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { get, type IncomingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { compressed_file, negotiate_encoding } from '../src/service/compression';
import { create_app } from '../src/service/http';
import { write_tar } from '../src/service/archive';
import { archive_filename } from '../src/service/filename';

function raw(url: string, headers: Record<string, string> = {}, method = 'GET') {
    return new Promise<{ status: number | undefined; headers: IncomingHttpHeaders; bytes: Buffer }>((resolve, reject) => {
        get(url, { headers, method }, response => {
            const chunks: Buffer[] = [];
            response.on('data', chunk => chunks.push(chunk));
            response.on('error', reject);
            response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, bytes: Buffer.concat(chunks) }));
        }).on('error', reject);
    });
}

test('archive names keep punctuation and emoji, replace unsafe characters, and fit in 255 UTF-8 bytes', () => {
    assert.equal(archive_filename('摄影吧', '早春 🌱！'), '摄影吧_早春 🌱！.tar');
    assert.equal(archive_filename('A/B吧', 'a\\b:c*?"<>|\r\n'), 'A_B吧_a_b_c______.tar');
    assert.equal(archive_filename('CON.摄影吧', '📷'), '_CON.摄影吧_📷.tar');
    const emoji = '👩‍💻';
    const name = archive_filename('摄影吧', emoji.repeat(100));
    assert.equal(name, '摄影吧_' + emoji.repeat(Math.floor((255 - Buffer.byteLength('摄影吧_.tar')) / Buffer.byteLength(emoji))) + '.tar');
    assert(Buffer.byteLength(archive_filename('吧'.repeat(200), '贴'.repeat(200))) <= 255);
});

test('HTTP encoding negotiation respects quality, explicit refusals and identity', () => {
    for (const [header, expected] of [
        [undefined, 'identity'], ['', 'identity'], ['br', 'identity'], ['gzip, deflate, br', 'gzip'],
        ['gzip;q=0', 'identity'],
        ['identity;q=1, gzip;q=0.5', 'identity'], ['*', 'gzip'], ['*;q=0', undefined],
        ['*;q=0, gzip;q=0.2', 'gzip'], ['*;q=1, br;q=0', 'gzip'],
        ['identity;q=0, br', undefined], ['GZIP; Q=1', 'gzip'], ['gzip;q=invalid', 'identity'],
    ]) { assert.equal(negotiate_encoding(header), expected, String(header)); }
});

test('compression cache is lossless, shared, reusable and invalidated by source replacement', async t => {
    const root = await temp_directory(t, 'tieba-compression-');
    const file = join(root, 'backup.tar');
    const original = Buffer.from('原始备份内容\n'.repeat(10000));
    await writeFile(file, original);
    for (const encoding of ['gzip'] as const) {
        const first = compressed_file(file, encoding);
        assert.equal(compressed_file(file, encoding), first, 'Concurrent downloads share one compressor');
        const cached = await first;
        const bytes = await readFile(cached);
        assert(bytes.length < original.length);
        assert.deepEqual(gunzipSync(bytes), original);
        const before = await stat(cached, { bigint: true });
        assert.equal(await compressed_file(file, encoding), cached);
        assert.equal((await stat(cached, { bigint: true })).mtimeNs, before.mtimeNs);
        await writeFile(cached, 'incomplete');
        assert.deepEqual(gunzipSync(await readFile(await compressed_file(file, encoding))), original);
    }
    const old = await stat(file);
    const changed = Buffer.alloc(original.length, 65);
    await writeFile(file, changed);
    await utimes(file, old.atime, old.mtime);
    for (const encoding of ['gzip'] as const) {
        assert.deepEqual(gunzipSync(await readFile(await compressed_file(file, encoding))), changed);
    }
    assert(!(await readdir(root)).some(name => name.endsWith('.tmp')));
});

test('cancelled compression publishes no cache and can be retried', async t => {
    const root = await temp_directory(t, 'tieba-compression-abort-');
    const file = join(root, 'backup.tar');
    await writeFile(file, Buffer.alloc(4 * 1024 * 1024, 65));
    const controller = new AbortController();
    const task = compressed_file(file, 'gzip', controller.signal);
    controller.abort(new Error('test cancellation'));
    await assert.rejects(task, /abort|cancellation/i);
    assert.deepEqual(await readdir(root), ['backup.tar']);
    assert.deepEqual(gunzipSync(await readFile(await compressed_file(file, 'gzip'))), await readFile(file));
});

test('existing local backups download with the title in both encodings and retain their original bytes', async t => {
    const root = await temp_directory(t, 'tieba-compression-http-');
    const job = { ...test_backup, id: '00000000-0000-4000-8000-000000000123', post_id: 123, status: 'complete',
        url: 'https://tieba.baidu.com/p/123', title: '早春 🌱！', filename: '摄影吧_123.tar',
        created_at: test_backup.backup_date, updated_at: test_backup.backup_date, progress: { stage: '备份完成' } };
    const directory = join(root, job.id);
    const json = JSON.stringify({ tieba_name: '摄影吧', title: job.title, text: '测试内容'.repeat(10000) });
    await mkdir(directory);
    await writeFile(join(directory, 'job.json'), JSON.stringify(job));
    await writeFile(join(directory, 'post.json'), json);
    await write_tar(join(directory, 'backup.tar'), { 'post.json': json });
    const archive = await readFile(join(directory, 'backup.tar'));
    const queue = create_test_queue(root, async () => { throw new Error('Unexpected backup run'); });
    await queue.initialize();
    const server = create_app(queue);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    try {
        for (const endpoint of ['download', 'post.json']) {
            const url: string = `${origin}/api/jobs/${job.id}/${endpoint}`;
            const original = endpoint === 'download' ? archive : Buffer.from(json);
            const disposition = endpoint === 'download'
                ? `attachment; filename="backup.tar"; filename*=UTF-8''${encodeURIComponent('摄影吧_早春 🌱！.tar')}`
                : "attachment; filename=\"post.json\"; filename*=UTF-8''post.json";
            for (const encoding of ['gzip']) {
                const headers = { 'Accept-Encoding': encoding };
                const response = await raw(url, headers);
                assert.equal(response.status, 200);
                assert.equal(response.headers['content-encoding'], encoding);
                assert.equal(response.headers.vary, 'Accept-Encoding');
                assert.equal(Number(response.headers['content-length']), response.bytes.length);
                assert(response.bytes.length < original.length);
                assert.deepEqual(gunzipSync(response.bytes), original);
                assert.equal(response.headers['content-type'], endpoint === 'download' ? 'application/x-tar' : 'application/json');
                assert.equal(response.headers['content-disposition'], disposition);
                const head = await raw(url, headers, 'HEAD');
                assert.equal(head.headers['content-disposition'], disposition);
                assert.equal(head.headers['content-length'], response.headers['content-length']);
                assert.equal(head.headers['content-encoding'], encoding);
                assert.equal(head.bytes.length, 0);
                assert.deepEqual((await raw(url, headers)).bytes, response.bytes);
            }
            for (const headers of [{}, { 'Accept-Encoding': 'identity' }, { 'Accept-Encoding': 'gzip;q=0' }] as Record<string, string>[]) {
                const response = await raw(url, headers);
                assert.equal(response.headers['content-encoding'], undefined);
                assert.equal(response.headers['content-disposition'], disposition);
                assert.deepEqual(response.bytes, original);
            }
            assert.equal((await raw(url, { 'Accept-Encoding': '*;q=0' })).status, 406);
        }
        assert.equal((await raw(`${origin}/api/jobs/${job.id}/backup.tar.http.gzip`)).status, 404);
    } finally {
        await queue.close();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
});
