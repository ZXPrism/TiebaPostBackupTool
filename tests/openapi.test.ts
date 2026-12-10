import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import pkg from '../package.json' with { type: 'json' };
import { create_app } from '../src/service/http';
import { create_openapi_spec, resolve_component } from '../src/service/openapi';
import { render_openapi_docs } from '../src/service/openapi-docs';
import { DiskSpaceError, type JobQueue } from '../src/service/queue';
import { create_snapshot } from '../src/service/snapshot';
import { TrafficUnavailableError } from '../src/service/traffic';
import type { ArchiveStore } from '../src/service/storage';
import { problems, type ErrorCode, type JobList } from '../src/shared/service-contract';
import { create_test_queue, temp_directory, test_backup, wait_until } from './helpers';

const spec = create_openapi_spec('');
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema({ components: spec.components }, 'urn:test:contract');
function validate(schema: string, data: unknown): void {
    const check = ajv.getSchema('urn:test:contract#/components/schemas/' + schema);
    assert(check, schema);
    assert(check(data), schema + ': ' + ajv.errorsText(check.errors));
}

const prefix = '/tools/tieba';
const api_path = prefix + '/api/v1';
const id = (n: number) => 'a0000000-0000-4000-8000-' + n.toString(16).padStart(12, '0');
const post = JSON.parse(await readFile('tests/regression/post.json', 'utf8'));
async function seed(root: string, n: number, status: 'complete' | 'failed', post_id = post.id, remote = false) {
    const dir = join(root, id(n));
    await mkdir(dir);
    const common = { id: id(n), post_id, url: 'https://tieba.baidu.com/p/' + post_id,
        created_at: test_backup.backup_date, updated_at: test_backup.backup_date, status, progress: { stage: 'completed' } };
    const job = status === 'complete' ? { ...common, ...test_backup,
        archive: remote ? { bucket: 'private', region: 'private', prefix: 'private' } : undefined }
        : { ...common, error: 'private diagnostics', failure_reason: 'post_unavailable' };
    await writeFile(join(dir, 'job.json'), JSON.stringify(job));
    if (status === 'complete') {
        await writeFile(join(dir, 'post.json'), JSON.stringify(post));
        await writeFile(join(dir, 'snapshot.json'), JSON.stringify(create_snapshot(post)));
        await writeFile(join(dir, 'backup.tar'), 'archive bytes');
    }
}

async function with_server(queue: JobQueue, run: (origin: string) => Promise<void>) {
    await queue.initialize();
    const server = create_app(queue, prefix);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    try { await run('http://127.0.0.1:' + address.port); }
    finally {
        await queue.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
}

function cors(res: Response): void {
    for (const [name, value] of Object.entries({
        'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS',
        'access-control-allow-headers': 'Content-Type',
        'access-control-expose-headers': 'Location, Content-Disposition, Content-Length, Content-Encoding, Retry-After',
        'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
    })) { assert.equal(res.headers.get(name), value, name); }
}

async function problem(res: Response, code: ErrorCode, v1 = true) {
    const [status, title] = problems[code];
    assert.equal(res.status, status, res.url);
    assert.equal(res.headers.get('content-type'), 'application/problem+json; charset=utf-8');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    if (v1) { cors(res); }
    const body = await res.json();
    validate('ProblemDetails', body);
    assert.deepEqual(body, { type: 'urn:tieba-backup:error:' + code, title, status, detail: body.detail, code });
    assert(body.detail.length > 0);
}

test('checked-in OpenAPI matches the generator and the docs escape contract text', async () => {
    assert.equal(await readFile('docs/openapi.json', 'utf8'), JSON.stringify(spec, null, 2) + '\n');
    assert.equal(spec.openapi, '3.1.0');
    assert.equal(spec.info.title, 'Tieba Post Backup Tool API');
    assert.equal(spec.info.version, pkg.version);
    assert.deepEqual(spec.servers, [{ url: '/api/v1' }]);
    const copy = structuredClone(spec);
    copy.info.title = '<script>"&\'</script>';
    copy.components.responses.NotFound.description = 'Missing <backup>';
    copy.components.parameters.backup_id.description = 'Select <backup>';
    const html = render_openapi_docs(copy);
    assert(html.includes('&lt;script&gt;&quot;&amp;&#39;&lt;/script&gt;'));
    const backup_docs = html.split('<code>GET / HEAD /backups/{backup_id}</code>')[1].split('</section>')[0];
    assert(backup_docs.includes('Missing &lt;backup&gt;'));
    assert(backup_docs.includes('Select &lt;backup&gt;'));
    assert.doesNotMatch(html, /<script\b/i);
});

async function fixture(t: TestContext) {
    const root = await temp_directory(t, 'tieba-contract-');
    await seed(root, 1, 'complete');
    await seed(root, 2, 'failed', 234);
    // Keep the worker occupied until shutdown so all four job variants can be inspected.
    return create_test_queue(root, async (_job, _dir, _progress, signal) => {
        await new Promise<void>(resolve => {
            if (signal.aborted) { resolve(); }
            else { signal.addEventListener('abort', () => resolve(), { once: true }); }
        });
        return test_backup;
    });
}

test('public v1 routes, HTTP methods, headers and bodies agree with their OpenAPI operations', async t => {
    const queue = await fixture(t);
    await with_server(queue, async origin => {
        const api = origin + api_path;
        const submit = async (n: number) => {
            const response = await fetch(api + '/posts/' + n + '/jobs', { method: 'POST', headers: { Origin: 'https://example.org', 'Content-Type': 'text/plain' } });
            cors(response);
            assert.equal(response.status, 202);
            const body = await response.json();
            validate('Job', body);
            assert.equal(response.headers.get('location'), api_path + '/jobs/' + body.id);
            return body;
        };
        const running = await submit(111);
        await wait_until(() => queue.get(running.id)?.status === 'running', 'worker to start');
        const queued = await submit(222);
        assert.equal((await submit(222)).id, queued.id);
        assert.equal(queued.status, 'queued');
        assert(!('phase' in queued));
        for (const path of Object.keys(spec.paths)) {
            const actual = path.replace('{post_id}', '111').replace('{backup_id}', id(1)).replace('{job_id}', running.id);
            const url = api + actual;
            const item = spec.paths[path];
            const preflight = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://example.org', 'Access-Control-Request-Method': item.post ? 'POST' : 'GET' } });
            cors(preflight);
            assert.equal(preflight.status, 204);
            assert.equal(await preflight.text(), '');
            const wrong = await fetch(url, { method: 'PUT' });
            assert.equal(wrong.headers.get('allow'), item.post ? 'POST' : 'GET, HEAD');
            await problem(wrong, 'method_not_allowed');
            if (!item.get) {
                assert.equal((await fetch(url, { method: 'HEAD' })).status, 405);
                continue;
            }
            const options = { headers: { 'Accept-Encoding': 'identity' } };
            const get = await fetch(url, options);
            const head = await fetch(url, { ...options, method: 'HEAD' });
            assert.equal(get.status, 200, actual);
            assert.equal(head.status, get.status);
            cors(get); cors(head);
            assert.equal(await head.text(), '');
            for (const key of ['content-length', 'content-type', 'content-encoding', 'content-disposition', 'cache-control', 'vary', 'location', 'content-security-policy']) {
                assert.equal(head.headers.get(key), get.headers.get(key), actual + ' HEAD ' + key);
            }
            const body = await get.text();
            assert.equal(Number(get.headers.get('content-length')), Buffer.byteLength(body));
            assert.equal(get.headers.get('cache-control'), ['/openapi.json', '/docs'].includes(path) ? 'no-cache' : 'no-store');
            const success = resolve_component(item.get.responses[200], spec.components.responses);
            for (const [media, representation] of Object.entries(success.content ?? {})) {
                assert.equal(get.headers.get('content-type')?.split(';')[0], media);
                const ref = representation.schema.$ref;
                if (typeof ref === 'string') { validate(ref.split('/').at(-1) as string, JSON.parse(body)); }
            }
            if (path === '/docs') {
                assert.equal(get.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
                for (const tag of ['<details>', '<summary>', 'href="./openapi.json"']) { assert(body.includes(tag)); }
                assert.doesNotMatch(body, /<script\b|<link\b|<iframe\b/i);
            }
            if (path === '/openapi.json') { assert.deepEqual(JSON.parse(body), JSON.parse(JSON.stringify(create_openapi_spec(prefix)))); }
            if (path === '/health') { assert.deepEqual(JSON.parse(body).queue, { running: true, queued: 1, max_pending: queue.health().max_pending }); }
            if (path.endsWith('/archive-url')) { assert.equal(JSON.parse(body).url, api_path + '/backups/' + id(1) + '/archive'); }
            if (path.endsWith('/archive')) { assert.equal(body, 'archive bytes'); }
        }
        for (const [job_id, status] of [[queued.id, 'queued'], [running.id, 'running'], [id(1), 'complete'], [id(2), 'failed']]) {
            const job = await (await fetch(api + '/jobs/' + job_id)).json();
            validate('Job', job);
            assert.equal(job.status, status);
            if (status === 'complete') { assert.equal(job.backup.id, job_id); }
            else {
                for (const suffix of ['', '/snapshot', '/post', '/archive', '/archive-url']) {
                    await problem(await fetch(api + '/backups/' + job_id + suffix), 'not_found');
                }
            }
            assert(!JSON.stringify(job).includes('private'));
        }
        const unknown = await fetch(api + '/unknown/path', { method: 'OPTIONS' });
        cors(unknown); assert.equal(unknown.status, 204);
        for (const path of ['/api/posts?url=1', '/api/jobs', '/api/jobs/' + id(1) + '/download', '/missing']) {
            await problem(await fetch(origin + prefix + path), 'not_found', false);
        }
        await queue.close();
        await problem(await fetch(api + '/health'), 'service_unavailable');
        await problem(await fetch(api + '/posts/' + queued.post_id + '/jobs', { method: 'POST' }), 'service_unavailable');
    });
});

test('validation precedes admission, method checks precede validation and body limits apply to streaming clients', async t => {
    const queue = await fixture(t);
    await with_server(queue, async origin => {
        const api = origin + api_path;
        for (const raw of ['0', '00', '01', '-1', '1.5', '1e3', 'bad', '9007199254740992']) {
            for (const path of ['/posts/' + raw, '/jobs?post_id=' + raw]) { await problem(await fetch(api + path), 'invalid_post_id'); }
        }
        for (const [name, code] of [['jobs', 'invalid_job_id'], ['backups', 'invalid_backup_id']] as const) {
            for (const invalid of [id(1).toUpperCase(), 'bad', id(1).replaceAll('-', '')]) {
                const url = api + '/' + name + '/' + invalid;
                await problem(await fetch(url), code);
                await problem(await fetch(url, { method: 'POST' }), 'method_not_allowed');
            }
            await problem(await fetch(api + '/' + name + '/' + id(999)), 'not_found');
        }
        for (const limit of ['', '0', '01', '-1', '101', '1.1', '1e2']) { await problem(await fetch(api + '/jobs?limit=' + limit), 'invalid_limit'); }
        for (const status of ['', 'queued,', ',queued', 'done', 'running,,queued', 'Queued']) { await problem(await fetch(api + '/jobs?status=' + status), 'invalid_status'); }
        const encode = (value: string) => Buffer.from(value).toString('base64url');
        for (const cursor of ['', '.', encode(test_backup.backup_date + '|' + id(1)) + '=', encode('2026-02-30T01:00:00.000Z|' + id(1)),
            encode('2026-02-28T01:00:00Z|' + id(1)), encode(test_backup.backup_date + '|' + id(1).toUpperCase())]) {
            await problem(await fetch(api + '/jobs?cursor=' + cursor), 'invalid_cursor');
        }
        const url = api + '/posts/1/jobs';
        for (const size of [1, 8192, 8193]) {
            for (const chunked of [true, false]) {
                const body = chunked ? new ReadableStream({ start(c) { c.enqueue(new Uint8Array(size)); c.close(); } }) : 'x'.repeat(size);
                await problem(await fetch(url, { method: 'POST', body, duplex: 'half' } as RequestInit), size > 8192 ? 'payload_too_large' : 'unexpected_body');
            }
        }
        assert.equal(queue.for_post(1).length, 0);
        for (const suffix of ['post', 'archive', 'archive-url']) {
            const url = api + '/backups/' + id(1) + '/' + suffix;
            const headers = { 'Accept-Encoding': '*;q=0' };
            const rejected = await fetch(url, { headers });
            assert.equal(rejected.headers.get('vary'), 'Accept-Encoding');
            await problem(rejected, 'not_acceptable');
            const head = await fetch(url, { method: 'HEAD', headers });
            assert.equal(head.status, 406);
            assert.equal(head.headers.get('vary'), 'Accept-Encoding');
            assert.equal(head.headers.get('content-length'), rejected.headers.get('content-length'));
            assert.equal(await head.text(), '');
        }
        assert.equal((await fetch(api + '/posts/9007199254740991')).status, 200);
    });
});

test('keyset pagination preserves order across timestamp ties and new submissions', async t => {
    const root = await temp_directory(t, 'tieba-pages-');
    for (let n = 1; n <= 52; n++) { await seed(root, n, 'failed', n % 2 + 1); }
    const queue = create_test_queue(root, async () => test_backup);
    await with_server(queue, async origin => {
        const api = origin + api_path;
        const list = async (params: string): Promise<JobList> => {
            const response = await fetch(api + '/jobs?' + params);
            assert.equal(response.status, 200);
            const page = await response.json();
            validate('JobList', page);
            return page;
        };
        const first = await list('unknown=ok');
        assert.equal(first.items.length, 50);
        assert.deepEqual(first.items.map(job => job.id), Array.from({ length: 50 }, (_, i) => id(52 - i)));
        assert(first.next_cursor);
        assert.equal(Buffer.from(first.next_cursor, 'base64url').toString(), test_backup.backup_date + '|' + id(3));
        assert.equal((await fetch(api + '/posts/3/jobs', { method: 'POST' })).status, 202);
        const tail = await list('cursor=' + first.next_cursor + '&limit=100');
        assert.deepEqual(tail.items.map(job => job.id), [id(2), id(1)]);
        assert.equal(tail.next_cursor, undefined);
        const filtered = await list('status=queued,failed,failed&post_id=2&limit=1');
        assert.deepEqual(filtered.items.map(job => job.id), [id(51)]);
        assert((await list('post_id=4')).items.length === 0);
    });
});

test('admission errors expose disk-space failures and keep internal diagnostics private', async t => {
    const queue = await fixture(t);
    await with_server(queue, async origin => {
        const url = origin + api_path + '/posts/111/jobs';
        const submission = t.mock.method(queue, 'submit', async () => { throw new DiskSpaceError(); });
        await problem(await fetch(url, { method: 'POST' }), 'disk_space');
        submission.mock.mockImplementation(async () => { throw new Error('private path or credential'); });
        const failed = await fetch(url, { method: 'POST' });
        await problem(failed.clone(), 'internal_error');
        assert(!(await failed.text()).includes('private'));
    });
});

test('traffic monitoring outages expose Retry-After only on gated resources', async t => {
    const root = await temp_directory(t, 'tieba-gates-');
    await seed(root, 1, 'complete', post.id, true);
    const storage: ArchiveStore = { traffic: {
        async check() { throw new TrafficUnavailableError(1001); }, async expires_seconds() { throw new Error(); },
    }, async publish() { throw new Error(); }, async url() { throw new Error(); }, async discard() {} };
    await with_server(create_test_queue(root, async () => test_backup, storage), async origin => {
        const api = origin + api_path;
        for (const [path, method] of [['/posts/1/jobs', 'POST'], ...['archive', 'archive-url', 'post'].map(s => ['/backups/' + id(1) + '/' + s, 'GET'])]) {
            const response = await fetch(api + path, { method });
            assert.equal(response.headers.get('retry-after'), '2');
            await problem(response, 'traffic_unavailable');
        }
        for (const path of ['/health', '/jobs', '/posts/' + post.id, '/backups/' + id(1), '/backups/' + id(1) + '/snapshot']) {
            assert.equal((await fetch(api + path)).status, 200);
        }
    });
    await with_server(create_test_queue(root, async () => test_backup), async origin => {
        for (const path of ['archive', 'archive-url']) { await problem(await fetch(origin + api_path + '/backups/' + id(1) + '/' + path), 'storage_unavailable'); }
    });
});
