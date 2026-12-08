import { create_snapshot } from '../src/service/snapshot';
import { create_test_queue, temp_directory, test_backup, wait_for_job, wait_until } from './helpers';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DailyTrafficGate, TrafficLimitError, TrafficUnavailableError, sum_traffic, traffic_day } from '../src/service/traffic';
import { config } from '../src/service/config';
import { create_app } from '../src/service/http';
import { CosArchiveStore, type ArchiveStore } from '../src/service/storage';

const no_log = async () => {};
const day = Date.parse('2026-10-24T00:00:00+08:00');

test('COS counts only this Beijing day using five-minute sums and validates monitoring data', () => {
    assert.equal(traffic_day(day + 86399999), day);
    assert.equal(traffic_day(day + 86400000), day + 86400000);
    assert.equal(traffic_day(day - 1), day - 86400000);
    const sample = { MetricName: 'InternetTraffic', Period: 300,
        DataPoints: [{ Dimensions: [{ Name: 'bucket', Value: 'test' }],
            Timestamps: [day / 1000 - 300, day / 1000, day / 1000 + 300], Values: [100, 10, 20] }] };
    assert.equal(sum_traffic(sample, 'test', day, day + 300000), 30);
    assert.equal(sum_traffic({ ...sample, DataPoints: [] }, 'test', day, day), 0);
    assert.throws(() => sum_traffic(sample, 'other', day, day));
    assert.throws(() => sum_traffic({ ...sample, Period: 60 }, 'test', day, day));
    assert.throws(() => sum_traffic({ ...sample, DataPoints: [{ ...sample.DataPoints[0], Values: [NaN] }] }, 'test', day, day));
    assert.throws(() => sum_traffic({ ...sample, DataPoints: [{ ...sample.DataPoints[0], Values: [1, -1, 1] }] }, 'test', day, day));
});

test('quota coalesces refreshes, rejects at equality, retains high-water mark and recovers next day', async () => {
    let now = day + 3600000;
    let bytes = 99, calls = 0;
    const gate = new DailyTrafficGate(100, 300000, async start => {
        assert.equal(start, traffic_day(now)); calls++; return bytes;
    }, no_log, () => now);
    await Promise.all(Array.from({ length: 10 }, () => gate.check()));
    assert.equal(calls, 1);
    assert.equal(await gate.expires_seconds(900), 300);
    now += 299000;
    assert.equal(await gate.expires_seconds(900), 1);
    now += 1000; bytes = 100;
    await assert.rejects(gate.check(), TrafficLimitError);
    await assert.rejects(gate.expires_seconds(900), TrafficLimitError);
    now += 300000; bytes = 0;
    await assert.rejects(gate.check(), TrafficLimitError);
    now = day + 86400000;
    await gate.check();
    assert.equal(calls, 4);
});

test('monitoring failures fail closed, are cached without leaking secrets, and can recover', async () => {
    let now = day + 1000, fail = true, calls = 0;
    const logs: unknown[] = [];
    const gate = new DailyTrafficGate(100, 300000, async () => {
        calls++;
        if (fail) { throw Object.assign(new Error('SECRET KEY'), { code: 'AuthFailure.UnauthorizedOperation', request: 'SECRET' }); }
        return 0;
    }, async (_level, _event, detail) => { logs.push(detail); }, () => now);
    await assert.rejects(gate.check(), TrafficUnavailableError);
    await assert.rejects(gate.check(), TrafficUnavailableError);
    assert.equal(calls, 1);
    assert(!JSON.stringify(logs).includes('SECRET'));
    assert(JSON.stringify(logs).includes('AuthFailure.UnauthorizedOperation'));
    now += 14999; fail = false;
    await assert.rejects(gate.expires_seconds(60), error => error instanceof TrafficUnavailableError && error.retry_after_ms === 1);
    assert.equal(calls, 1);
    now++;
    await Promise.all([gate.check(), gate.expires_seconds(60)]);
    assert.equal(calls, 2);
});

test('midnight during refresh discards previous-day result and signed links do not cross midnight', async () => {
    let now = day + 86399000;
    let calls = 0;
    const gate = new DailyTrafficGate(100, 300000, async () => {
        calls++;
        if (calls === 1) { now += 1000; return 100; }
        return 0;
    }, no_log, () => now);
    await gate.check();
    assert.equal(calls, 2);
    now = day + 2 * 86400000 - 1000;
    await gate.check();
    assert.equal(await gate.expires_seconds(900), 1);
});

test('COS signs GET and HEAD links through the final fraction of a cache window after one shared refresh', async t => {
    const options = { bucket: 'test-1234567890', region: 'ap-guangzhou', secret_id: 'synthetic-id', secret_key: 'synthetic-key' };
    const start = day + 3600000;
    t.mock.timers.enable({ apis: ['Date'], now: start });
    let calls = 0, usage = 0;
    const gate = new DailyTrafficGate(100, 300000, async () => { calls++; return usage; }, no_log);
    const store = new CosArchiveStore(options, undefined, gate);
    const archive = { ...options, prefix: 'backups/test' };
    await gate.check();
    t.mock.timers.setTime(start + 299001);
    const urls = await Promise.all([store.url(archive, 'gzip', 'GET', 'test.tar'), store.url(archive, 'identity', 'HEAD', 'test.tar')]);
    assert.equal(calls, 2);
    for (const url of urls) {
        const sign_time = new URL(url).searchParams.get('q-sign-time');
        assert(sign_time);
        const [from, to] = sign_time.split(';').map(Number);
        assert(to * 1000 > Date.now());
        assert(to * 1000 <= Date.now() + 300000);
        assert(to - from <= config.cos.signed_url_expires_seconds);
    }
    t.mock.timers.setTime(Date.now() + 299999);
    usage = 100;
    await assert.rejects(store.url(archive, 'identity', 'GET', 'test.tar'), TrafficLimitError);
    assert.equal(calls, 3);
});

test('sub-second waits at Beijing midnight sign only against the new day’s quota', async () => {
    const midnight = day + 86400000;
    for (const outcome of ['allowed', 'limited', 'unavailable']) {
        let now = midnight - 60000;
        const reads: number[] = [], waits: number[] = [];
        const gate = new DailyTrafficGate(100, 300000, async start => {
            reads.push(start);
            if (start === day) { return 25; }
            if (outcome === 'unavailable') { throw new Error('monitor unavailable'); }
            return outcome === 'limited' ? 100 : 0;
        }, no_log, () => now, async ms => { waits.push(ms); now += ms; });
        await gate.check();
        now = midnight - 999;
        await gate.check();
        assert.deepEqual(waits, [], 'Admission can still use the current day');
        const expiry = gate.expires_seconds(60);
        if (outcome === 'allowed') { assert.equal(await expiry, 60); }
        else { await assert.rejects(expiry, outcome === 'limited' ? TrafficLimitError : TrafficUnavailableError); }
        assert.deepEqual(waits, [999]);
        assert.deepEqual(reads, [day, midnight]);
    }
});

test('the minimum one-second cache window can issue a link after an asynchronous refresh', async () => {
    let now = day, reads = 0;
    const gate = new DailyTrafficGate(100, 1000, async () => { reads++; return 0; },
        async () => { now += 5; }, () => now);
    assert.equal(await gate.expires_seconds(60), 1);
    now += 999;
    assert.equal(await gate.expires_seconds(60), 1);
    assert.equal(reads, 2);
});

test('quota blocks dispatch and every download route while current work and previews remain available', async t => {
    const root = await temp_directory(t, 'tieba-traffic-');
    let now = day + 3600000, usage = 0, calls = 0;
    const gate = new DailyTrafficGate(100, 1000, async () => usage, no_log, () => now);
    const storage: ArchiveStore = {
        traffic: gate,
        async publish() { return { bucket: 'test', region: 'test', prefix: 'backups/test' }; },
        async discard() {},
        async url() { return 'https://example.invalid/backup'; },
    };
    let release!: () => void, started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const hold = new Promise<void>(resolve => { release = resolve; });
    const queue = create_test_queue(root, async (_job, directory) => {
        calls++; started(); await hold;
        const post = await readFile('tests/regression/post.json', 'utf8');
        await writeFile(join(directory, 'post.json'), post);
        await writeFile(join(directory, 'snapshot.json'), JSON.stringify(create_snapshot(JSON.parse(post))));
        return test_backup;
    }, storage);
    await queue.initialize();
    const server = create_app(queue);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    try {
        const first = await queue.submit('123');
        await running;
        const second = await queue.submit('124');
        now += 1000; usage = 100;
        const rejected = await fetch(origin + '/api/jobs', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"url":"125"}' });
        assert.equal(rejected.status, 503);
        assert.deepEqual(await rejected.json(), { error: '服务器日流量已达限额' });
        assert.equal((await queue.submit('123')).id, first.id);
        release();
        await wait_for_job(second);
        assert.equal(second.status, 'failed');
        assert.equal(first.status, 'complete');
        assert.equal(second.failure_reason, 'traffic_limit');
        assert.equal(calls, 1);
        for (const path of ['download', 'download-url', 'post.json']) {
            for (const method of ['GET', 'HEAD']) {
                const response: Response = await fetch(`${origin}/api/jobs/${first.id}/${path}`, { method, redirect: 'manual' });
                assert.equal(response.status, 503);
                assert.equal(response.headers.get('location'), null);
                if (method === 'GET') { assert.deepEqual(await response.json(), { error: '服务器日流量已达限额' }); }
            }
        }
        assert.equal((await fetch(`${origin}/api/jobs/${first.id}/snapshot`)).status, 200);
        assert.equal((await fetch(origin + '/api/posts?url=123')).status, 200);
        now = day + 86400000; usage = 0;
        assert.equal((await fetch(`${origin}/api/jobs/${first.id}/download`, { redirect: 'manual' })).status, 302);
        const next = await queue.submit('126');
        await wait_for_job(next);
        assert.equal(next.status, 'complete');
    } finally {
        release(); await queue.close(); server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

test('awaiting the traffic check cannot bypass pending-job deduplication or queue capacity', async t => {
    const root = await temp_directory(t, 'tieba-admission-');
    const original = config.max_pending;
    config.max_pending = 1;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const queue = create_test_queue(root, async () => {
        await hold; return test_backup;
    }, { traffic: { async check() { await new Promise(resolve => setTimeout(resolve, 5)); }, expires_seconds: async value => value },
        async publish() { return { bucket: 'test', region: 'test', prefix: 'test' }; }, async discard() {}, async url() { return ''; } });
    try {
        await queue.initialize();
        const results = await Promise.allSettled([queue.submit('123'), queue.submit('123'), queue.submit('124')]);
        assert.equal(results[0].status, 'fulfilled');
        assert.equal(results[1].status, 'fulfilled');
        assert.equal(results[2].status, 'rejected');
        assert.equal(queue.list().length, 1);
    } finally { release(); await queue.close(); config.max_pending = original; }
});

test('an admitted job stays queued through a transient Monitor outage and runs once after recovery', async t => {
    const root = await temp_directory(t, 'tieba-monitor-outage-');
    let checks = 0, runs = 0;
    let recovered = false;
    const queue = create_test_queue(root, async () => {
        runs++;
        return test_backup;
    }, {
        traffic: { async check() {
            if (++checks > 1 && !recovered) { throw new TrafficUnavailableError(5); }
        }, expires_seconds: async value => value },
        async publish() { return { bucket: 'test', region: 'test', prefix: 'test' }; },
        async discard() {}, async url() { return ''; },
    });
    try {
        await queue.initialize();
        const job = await queue.submit('123');
        await wait_until(() => checks >= 3, 'dispatch to retry');
        assert.equal(job.status, 'queued');
        assert.equal(runs, 0);
        assert.equal(await queue.submit('123'), job);
        recovered = true;
        await wait_for_job(job);
        assert.equal(job.status, 'complete');
        assert.equal(runs, 1);
    } finally { await queue.close(); }
});
