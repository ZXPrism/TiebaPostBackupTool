import { create_test_queue, temp_directory, test_backup, wait_for_job, wait_until } from './helpers';
import { prepare_viewer_post, render_viewer_shell } from '../src/shared/viewer-core';
import { create_viewer_html } from '../src/shared/viewer';
import { write_tar } from '../src/service/archive';
import { open_tar_archive } from '../src/service/web/tar-reader';
import { changes_by_type, parse_changelog } from '../src/service/web/changelog';
import { save_image, save_images } from '../src/service/images';
import { config } from '../src/service/config';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { ExportedPost, Post } from '../src/shared/types';
import { compare_posts, live_regression_report, regression_report } from '../src/shared/regression';
import { finalize_post } from '../src/shared/post';
import { parse_post_url, type Job } from '../src/service/model';
import { parse_post_input } from '../src/shared/post-url';
import { format_remaining_time } from '../src/shared/progress';
import { running_progress, record_progress } from '../src/service/progress';
import { allowed_url } from '../src/shared/resource-url';
import { type JobQueue, QueueFullError } from '../src/service/queue';

const bytes = await readFile('tests/regression/post.json');
const baseline = JSON.parse(bytes.toString()) as ExportedPost;

test('changelog preserves individual typed changes, repeated types and post links in file order', () => {
    const text = [
        '// v3.1.0-dev.24 2026-12-20', '// [新增] 模板',
        'v3.1.0-dev.23 2026-12-19',
        '[修复] 修复了 #1412413122 和 https://tieba.baidu.com/p/2108604282?pn=3#123 的备份问题。',
        '  // 注释', '[新增] 图册。', '[修复] 头像。', '',
        'v3.1.0 2024-02-29', '[维护] 普通数字 1412413122、#0、#01、#9007199254740992 和 <b>文字</b>。',
    ].join('\r\n');
    assert.deepEqual(parse_changelog(text), [
        { version: '3.1.0-dev.23', date: '2026-12-19', changes: [
            { type: '修复', parts: [
                '修复了 ', { id: 1412413122, url: 'https://tieba.baidu.com/p/1412413122' },
                ' 和 ', { id: 2108604282, url: 'https://tieba.baidu.com/p/2108604282' }, ' 的备份问题。',
            ] },
            { type: '新增', parts: ['图册。'] },
            { type: '修复', parts: ['头像。'] },
        ] },
        { version: '3.1.0', date: '2024-02-29', changes: [
            { type: '维护', parts: ['普通数字 1412413122、#0、#01、#9007199254740992 和 <b>文字</b>。'] },
        ] },
    ]);
    const [release] = parse_changelog('v3.1.0 2026-12-19\n[修复] https://example.com/p/1#23、https://c.tieba.baidu.com/p/456/。');
    assert.deepEqual(release.changes[0].parts, ['https://example.com/p/1#23、', { id: 456, url: 'https://tieba.baidu.com/p/456' }, '。']);
});

test('changelog display follows template order and keeps changes of the same type in file order', () => {
    const [release] = parse_changelog([
        'v3.1.0 2026-12-19', '[安全] 防护', '[修复] #123', '[维护] 文档', '[优化] 排版',
        '[移除] 旧接口', '[新增] 图册', '[修复] #456', '[变更] 默认设置',
    ].join('\n'));
    const original = [...release.changes];
    const display = changes_by_type(release.changes);
    assert.deepEqual(display.map(change => change.type), ['新增', '优化', '修复', '修复', '变更', '移除', '维护', '安全']);
    assert.deepEqual(display.slice(2, 4), [original[1], original[6]]);
    assert.deepEqual(release.changes, original);
});

test('each changelog type can be used alone and invalid lines report their location', () => {
    const heading = 'v3.1.0 2026-12-19\n';
    for (const type of ['新增', '优化', '修复', '变更', '移除', '维护', '安全']) {
        assert.deepEqual(parse_changelog(heading + '[' + type + '] 内容')[0].changes, [{ type, parts: ['内容'] }]);
    }
    for (const bad of ['内容', '[] 内容', '[其他] 内容', '[新增]', '[维护]  ', '[修复]内容']) {
        assert.throws(() => parse_changelog(heading + '[优化] 有效内容\n// 注释\n' + bad), /CHANGELOG\.txt 第 4 行/, bad);
    }
});

test('changelog checks every version heading and requires at least one change per version', () => {
    assert.deepEqual(parse_changelog('// 模板\n// v3.1.0 2026-12-19\n// [维护] 更新内容\n'), []);
    const prefix = 'v3.1.0 2026-12-19\n[维护] 更新内容\n\n// 注释\n';
    for (const entry of ['[修复] 内容', '2026-12-18', 'v3.0.0', 'v3.0 2026-12-18',
        'v3.0.0 2026-1-1', 'v3.0.0 2026-02-29', 'v3.0.0 2026-13-01',
        'v3.0.0 2026-12-18', 'v3.0.0 2026-12-18\n// [维护] 内容\n  \n']) {
        assert.throws(() => parse_changelog(prefix + entry), /CHANGELOG\.txt 第 5 行/, entry);
    }
    assert.throws(() => parse_changelog('v3.1.0 2026-12-19\n[优化] 内容\nv3.0.0 2026-12-18\n[新增] 内容'), /第 3 行前应留空行/);
});

test('phase time estimates survive serialization and include stalls, retries and changing totals', () => {
    const job: Job = { id: 'timing', post_id: 123, url: 'https://tieba.baidu.com/p/123', status: 'running',
        created_at: new Date(0).toISOString(), updated_at: new Date(0).toISOString(), progress: { stage: '排队中' } };
    const pages = (current: number, total = 100) => ({ stage: '采集贴子',
        collection: { pages: { current, total, complete: false } } });
    // Time spent queued is not counted as processing time.
    record_progress(job, pages(0), 60000);
    record_progress(job, pages(5), 65000);
    assert.equal(running_progress(job, 65000).remaining_seconds, 95);
    record_progress(job, pages(10), 70000);
    assert.equal(running_progress(job, 70000).remaining_seconds, 90);
    assert.equal(running_progress(JSON.parse(JSON.stringify(job)), 70000).remaining_seconds, 90);
    assert.equal(running_progress(job, 80000).remaining_seconds, 180, 'Stalling increases the estimate instead of counting down');
    record_progress(job, pages(30), 90000);
    assert.equal(running_progress(job, 90000).remaining_seconds, 70);
    record_progress(job, pages(30, 200), 90000);
    assert.equal(running_progress(job, 90000).remaining_seconds, 170);
    record_progress(job, { stage: '采集楼中楼', collection: {
        pages: { current: 200, total: 200, complete: true }, replies: { current: 0, total: 1000, complete: false },
    } }, 90000);
    assert.equal(running_progress(job, 90000).remaining_seconds, undefined, 'Replies do not reuse the page processing rate');
    record_progress(job, { stage: '采集楼中楼', collection: {
        pages: { current: 200, total: 200, complete: true }, replies: { current: 500, total: 1000, complete: false },
    } }, 110000);
    assert.equal(running_progress(job, 110000).remaining_seconds, 20);
    record_progress(job, { stage: '下载图片', current: 0, total: 20 }, 120000);
    assert.equal(running_progress(job, 120000).remaining_seconds, undefined);
    record_progress(job, { stage: '下载图片', current: 10, total: 20 }, 150000);
    assert.equal(running_progress(job, 150000).remaining_seconds, 30);
    record_progress(job, { stage: '下载图片', current: 20, total: 20 }, 180000);
    assert.equal(running_progress(job, 180000).remaining_seconds, 0);
    assert.equal(running_progress(job, 180000).overall, 75, 'An image estimate is not a whole-job estimate');
    record_progress(job, { stage: '准备下载文件' }, 180000);
    assert.equal(running_progress(job, 190000).remaining_seconds, undefined);
});

test('phase estimates handle missing samples, unknown totals, empty work and counter or clock resets', () => {
    const job: Job = { id: 'timing', post_id: 123, url: 'https://tieba.baidu.com/p/123', status: 'queued',
        created_at: new Date(0).toISOString(), updated_at: new Date(0).toISOString(), progress: { stage: '排队中' } };
    assert.equal(running_progress(job, 60000).remaining_seconds, undefined);
    job.status = 'running';
    job.progress = { stage: '下载图片', current: 10, total: 20 };
    assert.equal(running_progress(job, 60000).remaining_seconds, undefined, 'Old jobs have no timing samples');
    record_progress(job, { stage: '下载图片', current: 0, total: 20 }, 0);
    assert.equal(running_progress(job, 60000).remaining_seconds, undefined, 'Zero throughput is not a finite estimate');
    record_progress(job, { stage: '下载图片', current: 5 }, 10000);
    assert.equal(running_progress(job, 10000).remaining_seconds, undefined, 'Unknown total');
    record_progress(job, { stage: '下载图片', current: 10, total: 20 }, 20000);
    assert.equal(running_progress(job, 20000).remaining_seconds, 20);
    record_progress(job, { stage: '下载图片', current: 5, total: 20 }, 30000);
    assert.equal(running_progress(job, 30000).remaining_seconds, undefined, 'Counter reset discards the old rate');
    record_progress(job, { stage: '下载图片', current: 6, total: 20 }, 10000);
    assert.equal(running_progress(job, 10000).remaining_seconds, undefined, 'Clock reset discards the old rate');
    record_progress(job, { stage: '下载图片', current: 0, total: 0 }, 40000);
    assert.equal(running_progress(job, 40000).remaining_seconds, 0);
});

test('saved backup date drives the viewer and is explicitly accounted for in regression', () => {
    const post = { ...baseline, backup_date: '2026-10-13T16:44:55.728Z' };
    const html = create_viewer_html(post);
    assert(html.includes('<time class="backup-date" datetime="2026-10-13T16:44:55.728Z">备份日期：2026/10/14 00:44:55（UTC+8）</time>'));
    const report = regression_report(baseline, post);
    assert.deepEqual(report.differences, []);
    assert.deepEqual(report.accepted_backup_date_differences, [{ path: '$.backup_date', expected: baseline.backup_date, actual: post.backup_date }]);
    assert.equal(report.strict_differences.length, 1);
    assert.equal(regression_report(baseline, post, { strict: true }).differences.length, 1);
    for (const backup_date of [undefined, '', 'invalid', '2026-02-30T00:00:00.000Z']) {
        const invalid = { ...post, backup_date };
        assert.equal(regression_report(baseline, invalid).differences.length, 1);
    }
    assert.equal(regression_report(baseline, { ...post, title: 'changed' }).differences.length, 1);
    assert.equal(baseline.backup_date, '2026-10-21T13:12:11.772Z');
});

test('offline viewer forum links accept HTTP and HTTPS and escape the destination', () => {
    for (const [url, expected] of [
        ['https://example.org/forum?a=1&b=2', 'https://example.org/forum?a=1&amp;b=2'],
        ['http://example.org/forum', 'http://example.org/forum'],
        ['mailto:forum@example.org', '#'], ['relative/forum', '#'],
    ]) {
        const html = create_viewer_html({ ...baseline, tieba_url: url, floor_list: [] });
        assert(html.includes(`贴吧: <a class="author-link" href="${expected}" target="_blank" rel="noopener noreferrer">`));
    }
});

test('offline viewer renders archive filenames, isolates new tabs and displays rendering errors', async t => {
    const directory = await temp_directory(t, 'tieba-viewer-');
    const dump = async (name: string, html: string) => {
        const file = join(directory, name + '.html');
        await writeFile(file, html);
        const { stdout } = await promisify(execFile)(process.env.CHROME_BIN || 'chromium', [
            '--headless', '--disable-gpu', '--disable-background-networking', '--user-data-dir=' + join(directory, 'profile'),
            '--dump-dom', pathToFileURL(file).href,
        ], { timeout: 15000 });
        return stdout.split('<script>')[0];
    };
    const profile = 'https://example.org/profile';
    const comment = { author: '作者', date: '', homepage_url: profile, avatar_url: 'album/avatar.png',
        content: '<a href="https://example.org/" target="_blank" rel="opener">正文</a><a href="https://example.org/">提及</a>'
            + '<img src="./images/frame-1_v2.png"><img src="./images/album/frame.png"><img src="./images/frame%20two.png"><img src="./images/..">' };
    const reply = { ...comment, content: '<img data-external-url="https://example.org/post.jpg"><img data-external-url="javascript:alert(1)">',
        reply_to_author: '作者', reply_to_homepage_url: profile, avatar_url: 'face.jpg' };
    const html = create_viewer_html({ ...baseline, floor_list: [
        { index: 1, comment, sub_comment_list: [reply] },
        { index: 2, comment: { ...comment, avatar_url: 'owner.png', content: '' }, sub_comment_list: [{ ...reply, avatar_url: '%20.jpg' }] },
    ] });
    let rendered: string;
    try { rendered = await dump('viewer', html); }
    catch (error) {
        if (!process.env.CHROME_BIN && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            t.skip('Set CHROME_BIN to run the offline viewer in Chromium'); return;
        }
        throw error;
    }
    assert.deepEqual(Array.from(rendered.matchAll(/<img\b[^>]*\bsrc="([^"]+)"/g), match => match[1]),
        ['./images/frame-1_v2.png', './images/face.jpg', './images/owner.png']);
    assert.equal(rendered.match(/<button\b[^>]*class="external-load"[^>]*>加载图片<\/button>/g)?.length, 2);
    assert.doesNotMatch(rendered, /javascript:alert/);
    assert.match(rendered, /<a href="https:\/\/example\.org\/" target="_blank" rel="noopener noreferrer">正文<\/a>/);
    assert.match(rendered, /<a href="https:\/\/example\.org\/">提及<\/a>/);
    for (const [tag] of rendered.matchAll(/<a\b[^>]*target="_blank"[^>]*>/g)) { assert.match(tag, /rel="noopener noreferrer"/); }

    // Force an initialization error under strict scoping by omitting the jump button.
    const broken = html.replace('data-jump>', 'data-missing>').replace('<script>', "<script>'use strict';");
    const fallback = await dump('missing-control', broken);
    assert.match(fallback, /<div id="content"><p[^>]*>Error rendering post: [^<]+<\/p><\/div>/);
});

test('live region changes, losses and additions are reported while other differences still fail', () => {
    const comment = { author: '作者', date: '', content: '正文' };
    const expected: Post = { ...baseline, floor_list: [
        { index: 1, comment: { ...comment, ip_location: '辽宁' } },
        { index: 2, comment: { ...comment, ip_location: '北京' } },
        { index: 3, comment },
    ] };
    const actual = structuredClone(expected);
    actual.floor_list[0].comment.ip_location = '广东';
    delete actual.floor_list[1].comment.ip_location;
    actual.floor_list[2].comment.ip_location = '上海';
    const changes = compare_posts(expected, actual);
    const report = live_regression_report(expected, actual);
    assert.equal(changes.length, 3);
    assert.deepEqual(report.ip_location_counts, { expected: 2, actual: 2 });
    assert.deepEqual(report.accepted_ip_location_differences, changes);
    assert.deepEqual(report.strict_differences, changes);
    assert.deepEqual(report.differences, []);
    assert.deepEqual(live_regression_report(expected, actual, { strict: true }).differences, changes);
    assert.deepEqual(regression_report(expected, actual).differences, changes);
    actual.floor_list[0].comment.author = '另一位作者';
    assert.deepEqual(live_regression_report(expected, actual).differences.map(diff => diff.path), ['$.floor_list[0].comment.author']);
});

test('live region coverage fails only on a drop from some labeled floors to none', () => {
    const expected = structuredClone(baseline);
    for (const floor of expected.floor_list) { delete floor.comment.ip_location; }
    const absent = structuredClone(expected);
    assert.equal(live_regression_report(expected, absent).all_ip_locations_lost, false);
    expected.floor_list[0].comment.ip_location = '北京';
    for (const value of [undefined, '', '  ']) {
        absent.floor_list[0].comment.ip_location = value;
        const report = live_regression_report(expected, absent);
        assert.deepEqual(report.ip_location_counts, { expected: 1, actual: 0 });
        assert.equal(report.all_ip_locations_lost, true);
        assert.deepEqual(report.differences.map(diff => diff.path), ['$.floor_list[0].comment.ip_location']);
        assert.deepEqual(report.accepted_ip_location_differences, []);
    }
    absent.floor_list[1].comment.ip_location = '广东';
    assert.deepEqual(live_regression_report(expected, absent).differences, []);
});

test('reference JSON stays unchanged; image mapping round trip preserves every field', () => {
    assert.equal(createHash('sha256').update(bytes).digest('hex'), '639594d7074e9ba8d107071356b2e50d31dfbb6e121e33597f14de0b62adfa2e');
    const raw = structuredClone(baseline);
    const reverse = new Map(Object.entries(raw.image_map || {}).map(([url, name]) => [name, url]));
    for (const floor of raw.floor_list) {
        for (const comment of [floor.comment, ...(floor.sub_comment_list || [])]) {
            comment.content = comment.content.replace(/\.\/images\/(image_\d+\.[a-z0-9]+)/g, (name, key) => reverse.get(key) || name);
            if (comment.avatar_url) { comment.avatar_url = reverse.get(comment.avatar_url) || comment.avatar_url; }
        }
    }
    const { floor_list, image_map: _map, ...metadata } = raw;
    const rebuilt = finalize_post(metadata, floor_list);
    // Finalization renumbers files; the downloaded baseline also retains deduplicated URL aliases.
    const names = new Map(Object.entries(rebuilt.image_map || {}).map(([url, name]) => [name, baseline.image_map?.[url]]));
    for (const floor of rebuilt.floor_list) {
        for (const comment of [floor.comment, ...(floor.sub_comment_list || [])]) {
            comment.content = comment.content.replace(/\.\/images\/(image_\d+\.[a-z0-9]+)/g, (_match, key) => './images/' + (names.get(key) || key));
            if (comment.avatar_url) { comment.avatar_url = names.get(comment.avatar_url) || comment.avatar_url; }
        }
    }
    assert.equal(new Set(Object.values(rebuilt.image_map || {})).size, new Set(Object.values(baseline.image_map || {})).size);
    rebuilt.image_map = baseline.image_map;
    assert.deepEqual(compare_posts(baseline, rebuilt), []);
});

test('regression catches omissions, content, ordering, and metadata changes', () => {
    const actual = structuredClone(baseline);
    actual.floor_list[0].comment.content += 'CHANGED';
    actual.floor_list[1].comment.author = 'CHANGED';
    actual.floor_list.pop();
    actual.comment_cnt++;
    const paths = compare_posts(baseline, actual).map(diff => diff.path);
    assert(paths.includes('$.floor_list[0].comment.content'));
    assert(paths.includes('$.floor_list[1].comment.author'));
    assert(paths.includes('$.floor_list.length'));
    assert(paths.includes('$.comment_cnt'));
    const reordered = structuredClone(baseline);
    reordered.floor_list.reverse();
    assert(compare_posts(baseline, reordered).length > 0);
});

test('image normalization is opt-in and never hides missing images or changed URLs', () => {
    const renamed = JSON.parse(JSON.stringify(baseline).replace(/image_(?=\d)/g, 'renamed_')) as Post;
    assert(compare_posts(baseline, renamed).length > 0);
    assert.deepEqual(compare_posts(baseline, renamed, true), []);
    const key = Object.keys(renamed.image_map || {})[0];
    if (!renamed.image_map) { throw new Error('No image map'); }
    renamed.image_map['https://tiebapic.baidu.com/changed.jpg'] = renamed.image_map[key];
    delete renamed.image_map[key];
    assert(compare_posts(baseline, renamed, true).length > 0);
});

test('search input accepts a single desktop or mobile post link inside share text', () => {
    const url = 'https://tieba.baidu.com/p/999999999';
    for (const input of [' 999999999 ', url, url + '/?pn=2#reply', 'http://tieba.baidu.com/p/999999999',
        '【标题】' + url + ' 来自@百度贴吧', '【标题】' + url + '来自@百度贴吧',
        '(' + url + ').', '[' + url + ']', '分享 HTTPS://C.TIEBA.BAIDU.COM/p/999999999']) {
        assert.deepEqual(parse_post_input(input), { id: 999999999, url });
    }
    for (const input of [undefined, 123, '', '  ', '-1', '贴子 999999999', '123 456']) {
        assert.throws(() => parse_post_input(input), /请输入贴吧贴子链接或贴子 ID/);
    }
    for (const input of ['0', '01', '9007199254740992', url + 'abc', 'https://example.org/p/999999999',
        'https://c.tieba.baidu.com:8000/p/1', 'https://c.tieba.baidu.com:443/p/1', 'https://a:b@c.tieba.baidu.com/p/1']) {
        assert.throws(() => parse_post_input(input));
    }
    for (const input of [url + ' ' + url, url + ',https://tieba.baidu.com/p/2', url + '\nhttps://example.org/',
        'https://evil.example/?u=' + url, url + '?next=HTTP://example.org/', url + ' https://']) {
        assert.throws(() => parse_post_input(input), /检测到多个链接，请只保留一个贴子链接/);
    }
});

test('user URL validation and downloaded resource allowlist', () => {
    for (const url of [
        'https://tieba.baidu.com/p/123',
        'https://tieba.baidu.com/p/123?pn=2&pid=456&see_lz=1#456',
        'https://tieba.baidu.com/p/123#reply',
        'https://tieba.baidu.com/p/123/?share=复制链接',
        'https://tieba.baidu.com/p/123/extra/path?pid=456#reply',
        '  http://tieba.baidu.com/p/123?redirect=https%3A%2F%2Fexample.com%2Fp%2F456  ',
        `https://tieba.baidu.com/p/123?share=${'x'.repeat(3000)}`,
    ]) { assert.deepEqual(parse_post_url(url), { id: 123, url: 'https://tieba.baidu.com/p/123' }); }
    assert.equal(parse_post_url('123').id, 123);
    for (const url of ['http://localhost/p/1', 'file:///etc/passwd', 'https://tieba.baidu.com.evil.test/p/1', 'https://user@tieba.baidu.com/p/1', 'https://tieba.baidu.com:9000/p/1', '0',
        'https://tieba.baidu.com/p/123abc?pn=2', 'https://tieba.baidu.com/p/?id=123',
        'https://example.com/?url=https://tieba.baidu.com/p/123', 'https://tieba.baidu.com/p/9007199254740992?pn=2']) {
        assert.throws(() => parse_post_url(url));
    }
    assert.throws(() => parse_post_url('not a URL'), /请输入贴吧贴子链接或贴子 ID/);
    assert(allowed_url('https://tiebapic.baidu.com/a.jpg'));
    for (const url of ['http://127.0.0.1/a', 'http://baidu.com.evil.test/a', 'https://baidu.com:3000/a', 'data:image/svg+xml,test']) {
        assert(!allowed_url(url));
    }
});

test('image content deduplication preserves references, source URLs and deterministic first filenames', async t => {
    const root = await temp_directory(t, 'tieba-image-dedup-');
    const post: Post = { ...baseline, image_map: {
        'https://tiebapic.baidu.com/first.png': 'image_1.png',
        'https://tiebapic.baidu.com/alias.jpg': 'image_2.jpg',
        'https://tiebapic.baidu.com/different.png': 'image_3.png',
        'https://tiebapic.baidu.com/body.png': 'image_4.png',
    }, floor_list: [{ index: 1, comment: {
        author: '甲', date: '2026-10-14', avatar_url: 'image_2.jpg',
        content: `image_2.jpg src="./images/image_2.jpg" <img alt="src='./images/image_2.jpg'" SRC = './images/image_2.jpg'><img src="./images/image_4.png">`,
    }, sub_comment_list: [{ author: '乙', date: '2026-10-14', avatar_url: 'image_3.png', content: '<img src="./images/image_2.jpg"><img src="./images/image_3.png">' }] }] };
    assert(post.image_map);
    const original_urls = Object.keys(post.image_map);
    const data: Record<string, string> = { 'image_4.png': 'body', 'image_3.png': 'different', 'image_2.jpg': 'identical', 'image_1.png': 'identical' };
    const signal = new AbortController().signal;
    const unique = await save_images(post, root, async (url, path) => {
        const name = post.image_map?.[url];
        assert(name);
        // A later alias finishes before the first source, but must not choose the filename.
        if (name === 'image_1.png') { await new Promise(resolve => setTimeout(resolve, 20)); }
        return save_image((async function* () { yield Buffer.from(data[name]); })(), path, signal);
    }, async () => undefined, signal);
    assert.deepEqual(Object.keys(unique), ['image_1.png', 'image_4.png', 'image_3.png']);
    const first = unique['image_1.png'];
    assert(typeof first === 'object');
    assert.equal(await readFile(first.path, 'utf8'), 'identical');
    assert.deepEqual((await readdir(root)).sort(), ['image_1.png', 'image_3.png', 'image_4.png']);
    assert.deepEqual(Object.keys(post.image_map), original_urls);
    assert.equal(post.image_map[original_urls[1]], 'image_1.png');
    assert.equal(post.floor_list[0].comment.avatar_url, 'image_1.png');
    assert.equal(post.floor_list[0].comment.content, `image_2.jpg src="./images/image_2.jpg" <img alt="src='./images/image_2.jpg'" SRC = './images/image_1.png'><img src="./images/image_4.png">`);
    assert.equal(post.floor_list[0].sub_comment_list?.[0].content, '<img src="./images/image_1.png"><img src="./images/image_3.png">');
    assert.equal(post.floor_list[0].sub_comment_list?.[0].avatar_url, 'image_3.png');
});

test('image streaming enforces the size limit, removes partial files and preserves references on failure', async t => {
    const root = await temp_directory(t, 'tieba-image-stream-');
    const signal = new AbortController().signal;
    const post: Post = { ...baseline, floor_list: [], image_map: { 'https://tiebapic.baidu.com/a': 'a.png' } };
    const original = structuredClone(post);
    await assert.rejects(save_images(post, root, async (_url, path) => save_image((async function* () {
        yield Buffer.from('partial');
        throw new Error('interrupted body');
    })(), path, signal), async () => undefined, signal), /interrupted body/);
    assert.deepEqual(post, original);
    assert.deepEqual(await readdir(root), []);
    const previous = config.max_image_bytes;
    config.max_image_bytes = 8;
    let stopped = false;
    try {
        await assert.rejects(save_image((async function* () {
            try { yield Buffer.alloc(5); yield Buffer.alloc(5); assert.fail('Must stop consuming an oversized image'); }
            finally { stopped = true; }
        })(), join(root, 'large.png'), signal), /超过 8 字节/);
        assert(stopped);
        assert.deepEqual(await readdir(root), []);
    } finally { config.max_image_bytes = previous; }
    const controller = new AbortController();
    await assert.rejects(save_images(post, root, async (_url, path) => save_image((async function* () {
        yield Buffer.from('partial');
        controller.abort(new Error('cancel saving'));
        yield Buffer.from('remaining');
    })(), path, controller.signal), async () => undefined, controller.signal), /abort|cancel saving/i);
    assert.deepEqual(post, original);
    assert.deepEqual(await readdir(root), []);
});

test('image normalization supports alias filenames without concealing changes to alias groups', () => {
    const post: Post = { ...baseline, image_map: { 'https://a.test/1': 'a.png', 'https://a.test/2': 'a.png' },
        floor_list: [{ index: 1, comment: { author: '甲', date: '2026-10-14', content: '<img src="./images/a.png">', avatar_url: 'a.png' } }] };
    const renamed = JSON.parse(JSON.stringify(post).replaceAll('a.png', 'renamed.png')) as Post;
    assert.deepEqual(compare_posts(post, renamed, true), []);
    assert(renamed.image_map);
    renamed.image_map['https://a.test/2'] = 'different.png';
    assert(compare_posts(post, renamed, true).length > 0, 'Splitting or merging alias groups remains visible');
});

test('streamed TAR preserves file bytes, padding and checksums', async t => {
    const root = await temp_directory(t, 'tieba-tar-stream-');
    const image = join(root, 'image.png');
    await writeFile(image, 'image');
    const target = join(root, 'backup.tar');
    await write_tar(target, { 'post.json': '测试内容', 'images/image_1.png': { path: image, size: 5 } });
    const tar = await readFile(target);
    const decoder = new TextDecoder();
    assert.equal(decoder.decode(tar.slice(0, 9)), 'post.json');
    const length = parseInt(decoder.decode(tar.slice(124, 135)), 8);
    assert.equal(decoder.decode(tar.slice(512, 512 + length)), '测试内容');
    const sum = tar.slice(0, 512).reduce((total, value, index) => total + (index >= 148 && index < 156 ? 32 : value), 0);
    assert.equal(parseInt(decoder.decode(tar.slice(148, 154)), 8), sum);
    assert(tar.slice(512 + length, 1024).every(value => value === 0));
    assert.equal(decoder.decode(tar.slice(1024, 1042)), 'images/image_1.png');
    assert.equal(parseInt(decoder.decode(tar.slice(1148, 1159)), 8), 5);
    assert.equal(decoder.decode(tar.slice(1536, 1541)), 'image');
    assert(tar.slice(1541, 2048).every(value => value === 0));
    assert(tar.slice(-1024).every(value => value === 0));
    assert.equal(tar.length, 3072);
    for (const size of [4, 6]) {
        await assert.rejects(write_tar(target, { 'image.png': { path: image, size } }), /文件大小发生变化: image.png/);
    }
    await assert.rejects(write_tar(target, { 'image.png': { path: image, size: 5 } }, AbortSignal.abort()), /abort/i);
});

test('queue serializes jobs, deduplicates pending posts, persists and recovers interruption', async t => {
    const root = await temp_directory(t, 'tieba-queue-');
    let active = 0;
    let peak = 0;
    const queue = create_test_queue(root, async (_job, _directory, progress) => {
        active++; peak = Math.max(peak, active);
        await progress({ stage: 'testing' });
        await new Promise(resolve => setTimeout(resolve, 30));
        active--;
        return test_backup;
    });
    await queue.initialize();
    const first = await queue.submit('123');
    assert.equal((await queue.submit('123')).id, first.id);
    const second = await queue.submit('124');
    await wait_for_job(second);
    assert.equal(queue.get(second.id)?.status, 'complete');
    assert.equal(peak, 1);
    await queue.close();
    await mkdir(join(root, first.id), { recursive: true });
    await writeFile(join(root, first.id, 'job.json'), JSON.stringify({ ...first, status: 'running' }));
    const restored = create_test_queue(root, async () => { throw new Error('Should not rerun interrupted job'); });
    await restored.initialize();
    assert.equal(restored.get(first.id)?.status, 'failed');
    assert.equal(restored.get(second.id)?.status, 'complete');
    await restored.close();
});

test('an initial save reserves capacity but an active drain cannot run or expose an unsaved job', async t => {
    const root = await temp_directory(t, 'tieba-queue-save-');
    let finish_first!: () => void, release_write!: () => void;
    const first_running = new Promise<void>(resolve => { finish_first = resolve; });
    const held_write = new Promise<void>(resolve => { release_write = resolve; });
    const runs: number[] = [];
    const queue = create_test_queue(root, async job => {
        runs.push(job.post_id);
        if (job.post_id === 123) { await first_running; }
        return test_backup;
    });
    const original = config.max_pending;
    config.max_pending = 2;
    try {
        await queue.initialize();
        const first = await queue.submit('123');
        await wait_until(() => runs.length === 1, 'first runner');
        const persistence = queue as unknown as { save(job: Job): Promise<void> };
        const save = persistence.save.bind(queue);
        let held_id = '';
        const mock = t.mock.method(persistence, 'save', async (job: Job) => {
            if (job.post_id === 124 && job.status === 'queued') {
                held_id = job.id; await held_write; throw new Error('initial write failed');
            }
            return save(job);
        });
        const submissions = Promise.allSettled([queue.submit('124'), queue.submit('124')]);
        await wait_until(() => !!held_id, 'initial write');
        await assert.rejects(queue.submit('125'), QueueFullError);
        finish_first();
        await wait_for_job(first);
        assert.equal(queue.get(held_id), undefined);
        assert.deepEqual(queue.for_post(124), []);
        assert.deepEqual(runs, [123]);
        release_write();
        for (const result of await submissions) {
            assert.equal(result.status, 'rejected');
            assert.match(String(result.reason), /initial write failed/);
        }
        mock.mock.restore();
        const retry = await queue.submit('124');
        await wait_for_job(retry);
        assert.deepEqual(runs, [123, 124]);
        assert.notEqual(retry.id, held_id);
    } finally {
        finish_first(); release_write();
        config.max_pending = original;
        await queue.close();
    }
});

test('queue keeps progress live and checkpoints phase transitions and long phases', async t => {
    const root = await temp_directory(t, 'tieba-checkpoint-');
    let elapsed = 0;
    t.mock.method(performance, 'now', () => elapsed);
    const queue: JobQueue = create_test_queue(root, async (job, directory, progress) => {
        const persisted = async () => JSON.parse(await readFile(join(directory, 'job.json'), 'utf8')) as Job;
        await progress({ stage: '下载图片', current: 0, total: 100 });
        for (let current = 1; current <= 50; current++) {
            await progress({ stage: '下载图片', current, total: 100 });
        }
        assert.equal(queue.get(job.id)?.progress.current, 50);
        assert.equal((await persisted()).progress.current, 0);
        elapsed += 5000;
        await progress({ stage: '下载图片', current: 51, total: 100 });
        assert.equal((await persisted()).progress.current, 51);
        await progress({ stage: '打包文件' });
        assert.equal((await persisted()).progress.stage, '打包文件');
        return { ...test_backup, image_count: 100 };
    });
    await queue.initialize();
    const job = await queue.submit('123');
    try {
        await wait_for_job(job);
        assert.equal(job.status, 'complete', job.error ?? 'Expected the job to complete');
    } finally { await queue.close(); }
    const saved = JSON.parse(await readFile(join(root, job.id, 'job.json'), 'utf8'));
    assert.equal(saved.status, 'complete');
    const log = await readFile(join(root, job.id, 'job.log'), 'utf8');
    assert.equal(log.split('\n').filter(line => line.includes('"event":"progress"')).length, 3);
});

test('restart cancels persisted queued jobs without running them and records the interruption', async t => {
    const root = await temp_directory(t, 'tieba-restart-');
    const id = '00000000-0000-4000-8000-000000000001';
    await mkdir(join(root, id));
    await writeFile(join(root, id, 'job.json'), JSON.stringify({ id, post_id: 123, status: 'queued' }));
    let runs = 0;
    const queue = create_test_queue(root, async () => {
        runs++;
        return test_backup;
    });
    try {
        await queue.initialize();
        assert.equal(queue.get(id)?.status, 'failed');
        assert.equal(queue.get(id)?.error, '服务在任务完成前停止，请重新提交');
        assert.equal(JSON.parse(await readFile(join(root, id, 'job.json'), 'utf8')).status, 'failed');
        for (const path of [join(root, 'service.log'), join(root, id, 'job.log')]) {
            const rows = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
            assert(rows.some(row => row.event === 'interrupted' && row.job_id === id));
        }
    } finally { await queue.close(); }
    assert.equal(runs, 0);
});

test('URL time rule accepts only observed numeric avatar/profile timestamps and remains auditable', () => {
    const changed = JSON.parse(JSON.stringify(baseline).replace(/([?&]t=)\d+/g, '$19999999999')) as Post;
    for (const normalize_images of [false, true]) {
        const report = regression_report(baseline, changed, { normalize_images });
        assert.deepEqual(report.differences, []);
        assert(report.accepted_url_time_differences.length > 0);
        assert(regression_report(baseline, changed, { normalize_images, strict: true }).differences.length > 0);
    }
    const original = baseline.floor_list[0].comment.homepage_url;
    assert(original);
    for (const url of [original.replace('fr=pb', 'fr=other'), original.replace('tb.1.', 'tb.2.'),
        original.replace(/t=\d+/, 't=invalid'), original.replace(/\?t=\d+/, ''), original + '#changed']) {
        const actual = structuredClone(baseline);
        actual.floor_list[0].comment.homepage_url = url;
        assert.equal(regression_report(baseline, actual).differences.length, 1);
    }
    for (const url of ['https://example.com/avatar?t=1', 'https://tieba.baidu.com/p/123?t=1']) {
        const expected = structuredClone(baseline), actual = structuredClone(baseline);
        expected.floor_list[0].comment.homepage_url = url;
        actual.floor_list[0].comment.homepage_url = url.replace('t=1', 't=2');
        assert.equal(regression_report(expected, actual).differences.length, 1);
    }
    const actual = structuredClone(changed);
    const key = Object.keys(actual.image_map || {}).find(url => url.includes('?t='));
    assert(key && actual.image_map);
    actual.image_map[key] = 'different.jpg';
    assert(regression_report(baseline, actual).differences.length > 0);
    actual.floor_list[0].comment.content += ' t=9999999999';
    assert(regression_report(baseline, actual).differences.some(diff => diff.path.endsWith('.content')));
});

test('disk threshold rejects new submissions and queued work without interrupting the running job', async t => {
    const { config } = await import('../src/service/config');
    const { DiskSpaceError } = await import('../src/service/queue');
    const root = await temp_directory(t, 'tieba-disk-');
    const original = config.min_free_disk_bytes;
    let release!: () => void;
    let started!: () => void;
    const running = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    let calls = 0;
    const queue = create_test_queue(root, async () => {
        calls++; started(); await gate;
        return test_backup;
    });
    try {
        await queue.initialize();
        const first = await queue.submit('123');
        await running;
        const second = await queue.submit('124');
        config.min_free_disk_bytes = Number.MAX_SAFE_INTEGER;
        await assert.rejects(queue.submit('125'), DiskSpaceError);
        assert.equal(queue.list().length, 2);
        assert.equal((await queue.submit('123')).id, first.id);
        release();
        await wait_for_job(second);
        assert.equal(first.status, 'complete');
        assert.equal(second.status, 'failed');
        assert.equal(second.failure_reason, 'disk_space');
        assert.equal(calls, 1);
        config.min_free_disk_bytes = original;
        await queue.submit('126');
    } finally {
        release();
        await queue.close();
        config.min_free_disk_bytes = original;
    }
});


test('short phases estimate after the first measured progress and show seconds', () => {
    const job: Job = { id: 'short', post_id: 123, url: 'https://tieba.baidu.com/p/123', status: 'running',
        created_at: new Date(0).toISOString(), updated_at: new Date(0).toISOString(), progress: { stage: '排队中' } };
    record_progress(job, { stage: '下载图片', current: 0, total: 5 }, 1000);
    assert.equal(running_progress(job, 1000).remaining_seconds, undefined);
    record_progress(job, { stage: '下载图片', current: 1, total: 5 }, 1000);
    assert.equal(running_progress(job, 1000).remaining_seconds, undefined, 'No estimate with zero elapsed time');
    record_progress(job, { stage: '下载图片', current: 2, total: 5 }, 2000);
    assert.equal(running_progress(job, 2000).remaining_seconds, 2);
    assert.equal(format_remaining_time(running_progress(job, 2000).remaining_seconds ?? 0), '约 2 秒');
    record_progress(job, { stage: '上传备份', current: 0, total: 1000 }, 3000);
    assert.equal(running_progress(job, 3000).remaining_seconds, undefined, 'New phase needs its own sample');
    record_progress(job, { stage: '上传备份', current: 100, total: 1000 }, 3500);
    assert.equal(running_progress(job, 3500).remaining_seconds, 5);
    assert.equal(format_remaining_time(59), '约 59 秒');
    assert.equal(format_remaining_time(60), '约 1 分钟');
    assert.equal(format_remaining_time(3600), '约 1 小时');
});

test('viewer owner filter identifies accounts across display names and URL timestamps without filtering replies', () => {
    const comment = (author: string, homepage_url?: string) => ({ author, homepage_url, date: '', content: 'body' });
    const floor_list = [
        { index: 1, comment: comment('楼主原名', 'https://tieba.baidu.com/home/main?id=owner?t=123&fr=pb') },
        { index: 2, comment: comment('楼主改名', 'https://tieba.baidu.com/home/main?id=owner%3Ft%3D456&fr=pb'),
            sub_comment_list: [comment('其他人', 'https://tieba.baidu.com/home/main?id=other')] },
        { index: 3, comment: comment('楼主原名', 'https://tieba.baidu.com/home/main?id=other') },
    ];
    const data = (post: ExportedPost) => {
        const match = create_viewer_html(post).match(/const post = (.+);/);
        assert(match);
        return JSON.parse(match[1]);
    };
    const post = { ...baseline, floor_list };
    const embedded = data(post);
    assert.deepEqual(embedded.owner_floor_indexes, [1, 2]);
    assert.deepEqual(embedded.floor_list, floor_list);
    assert.equal(embedded.floor_list[1].sub_comment_list[0].author, '其他人');
    const guest = { ...comment('192.0.2.*'), is_guest: true };
    assert.deepEqual(data({ ...post, floor_list: [
        { index: 1, comment: guest }, { index: 2, comment: guest }, { index: 3, comment: comment(guest.author) },
    ] }).owner_floor_indexes, [1]);
    assert.deepEqual(data({ ...post, floor_list: [] }).owner_floor_indexes, []);
});

test('local TAR preview returns the post before indexing images, batches nearby headers and releases exact image slices', async t => {
    const root = await temp_directory(t, 'tieba-reader-');
    const image = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
    await writeFile(join(root, 'pic.png'), image);
    const path = join(root, 'backup.tar');
    const post = { title: '旧备份', id: 42, floor_list: [{ comment: {} }] };
    await write_tar(path, { './post.json': JSON.stringify(post), 'viewer.html': 'unused'.repeat(512),
        'images/pic.png': { path: join(root, 'pic.png'), size: image.length }, 'images/../x.png': 'unsafe' });
    const slices: [number | undefined, number | undefined][] = [];
    class RecordingFile extends File {
        override slice(start?: number, end?: number, type?: string) {
            slices.push([start, end]);
            return super.slice(start, end, type);
        }
        override arrayBuffer(): Promise<ArrayBuffer> { throw new Error('Reading the entire archive'); }
    }
    const file = new RecordingFile([await readFile(path)], 'backup.tar');
    const archive = await open_tar_archive(file);
    assert.deepEqual(archive.post, post);
    assert.deepEqual(slices, [[0, 512], [512, 512 + Buffer.byteLength(JSON.stringify(post))]]);
    assert.equal(archive.resolve_image('pic.png'), undefined);
    const found: string[] = [];
    await archive.index_images(name => {
        found.push(name);
        assert(archive.resolve_image(name), 'an image is usable as soon as its header is found');
    });
    assert.deepEqual(found, ['pic.png']);
    assert.equal(slices.length, 4, 'one background read for the remaining headers and one slice for the image');
    assert.equal(archive.resolve_image('../x.png'), undefined);
    assert.equal(archive.resolve_image('missing.png'), undefined);
    const url = archive.resolve_image('pic.png');
    assert(url);
    const response = await fetch(url);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), image);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(archive.resolve_image('pic.png'), url);
    archive.on_page_cleanup(new Set([url]));
    assert.equal(archive.resolve_image('pic.png'), url);
    archive.on_page_cleanup();
    await assert.rejects(fetch(url));
    assert.notEqual(archive.resolve_image('pic.png'), url);
    archive.on_page_cleanup();
});

test('local TAR preview resolves the same body image and shared white avatar in both archive orders', async t => {
    const root = await temp_directory(t, 'tieba-reader-avatar-');
    const path = join(root, 'backup.tar');
    const name = 'empty-avatar.svg';
    const comment = { avatar_url: name, content: '<img src="./images/body.png">' };
    const post = { title: 'test', id: 1, floor_list: [{ comment, sub_comment_list: [comment] }] };
    const body = { 'images/body.png': 'body bytes' };
    const avatar = { ['images/' + name]: '<svg/>' };
    for (const images of [{ ...body, ...avatar }, { ...avatar, ...body }]) {
        await write_tar(path, { 'post.json': JSON.stringify(post), ...images });
        const archive = await open_tar_archive(new File([await readFile(path)], 'backup.tar'));
        assert.deepEqual(archive.post, post);
        assert.equal(archive.resolve_image(name), undefined);
        await archive.index_images(() => undefined);
        const url = archive.resolve_image(name);
        assert(url);
        const response = await fetch(url);
        assert.equal(response.headers.get('content-type'), 'image/svg+xml');
        assert.match(await response.text(), /<rect width="1" height="1" fill="white"/);
        const body_url = archive.resolve_image('body.png');
        assert(body_url);
        assert.equal(await (await fetch(body_url)).text(), 'body bytes');
        archive.on_page_cleanup();
    }
});

test('local TAR preview validates sizes, checksums, regular-file headers, and post data', async t => {
    const root = await temp_directory(t, 'tieba-reader-invalid-');
    const path = join(root, 'archive');
    async function tar(files: Record<string, string>) {
        await write_tar(path, files);
        return readFile(path);
    }
    const post = { title: 'x', id: 1, floor_list: [] };
    const bytes = await tar({ 'post.json': JSON.stringify(post) });
    const file = (bytes: Uint8Array<ArrayBuffer> | string) => new File([bytes], 'backup.tar');
    for (const input of ['PK', '\u001f\u008b', '{}', bytes.subarray(0, 513), bytes.subarray(0, 512)]) {
        await assert.rejects(open_tar_archive(file(input)), /未压缩/);
    }
    async function validate(file: File) {
        const archive = await open_tar_archive(file);
        await archive.index_images(() => undefined);
    }
    const bad_checksum = Buffer.from(bytes);
    bad_checksum[0]++;
    await assert.rejects(validate(file(bad_checksum)), /校验失败/);
    const bad_digits = Buffer.from(bytes);
    bad_digits[153] = 56;
    await assert.rejects(validate(file(bad_digits)), /八进制/);
    function header(edit: (b: Buffer) => void) {
        const copy = Buffer.from(bytes);
        edit(copy);
        copy.fill(32, 148, 156);
        const sum = copy.subarray(0, 512).reduce((a, b) => a + b, 0);
        copy.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
        return file(copy);
    }
    await assert.rejects(validate(header(b => b.write('00000000900\0', 124))), /八进制/);
    await assert.rejects(validate(header(b => b.write('00000777777\0', 124))), /不完整/);
    await assert.rejects(validate(file(bytes.subarray(0, 1024))), /结束标记/);
    await assert.rejects(open_tar_archive(header(b => { b[156] = 50; })), /缺少 post.json/);
    await assert.rejects(open_tar_archive(header(b => { b.write('images\0', 345); })), /缺少 post.json/);
    await assert.rejects(open_tar_archive(file(await tar({ 'viewer.html': '' }))), /缺少 post.json/);
    await assert.rejects(open_tar_archive(file(await tar({ 'post.json': '[' }))), /JSON/);
    for (const invalid of [{ ...post, id: 0 }, { ...post, id: 1.5 }, { ...post, title: 1 }, { ...post, floor_list: null },
        { ...post, floor_list: [{ comment: [] }] }, { ...post, floor_list: [{ comment: {}, sub_comment_list: [null] }] }]) {
        await assert.rejects(open_tar_archive(file(await tar({ 'post.json': JSON.stringify(invalid) }))), /数据格式/);
    }
});

test('TAR indexing can resume after an out-of-order post, report late corruption, or abort between images', async t => {
    const root = await temp_directory(t, 'tieba-reader-progressive-');
    const path = join(root, 'backup.tar');
    const post = JSON.stringify({ id: 1, title: 'post', floor_list: [] });
    await write_tar(path, { 'images/first.png': 'first', 'post.json': post, 'images/second.png': 'second', './post.json': post });
    const file = new File([await readFile(path)], 'backup.tar');
    const archive = await open_tar_archive(file);
    assert(archive.resolve_image('first.png'));
    const found: string[] = [];
    await assert.rejects(archive.index_images(name => found.push(name)), /重复/);
    assert.deepEqual(found, ['second.png']);
    archive.on_page_cleanup();

    const controller = new AbortController();
    const interrupted = await open_tar_archive(file, controller.signal);
    await assert.rejects(interrupted.index_images(() => controller.abort()), { name: 'AbortError' });
});

test('gallery data and controls are optional and filenames normalize without masking visibility or ordering changes', () => {
    const legacy: Post = { ...baseline, floor_list: [] };
    for (const post of [legacy, { ...legacy, gallery: [] }]) {
        assert(!Object.hasOwn(prepare_viewer_post(post), 'gallery'));
        assert.doesNotMatch(render_viewer_shell(post), /header-gallery-btn|rail-gallery|gallery-dialog/);
    }
    const post = { ...legacy, image_map: { 'https://example.org/a.jpg': 'a.jpg', 'https://example.org/b.jpg': 'b.jpg' },
        gallery: [{ image: 'a.jpg', visible: true, floor: 7 }, { image: 'b.jpg', visible: false }] };
    assert.deepEqual(prepare_viewer_post(post).gallery, post.gallery);
    const html = render_viewer_shell(post);
    assert.match(html, /class="header-gallery-btn">图册: 2/);
    assert.match(html, /class="rail-gallery".*aria-pressed="false"/);
    assert.match(html, /<dialog class="gallery-dialog"/);
    assert.doesNotMatch(html, /\sstyle=/);
    const renamed = structuredClone(post);
    renamed.image_map['https://example.org/b.jpg'] = renamed.gallery[1].image = 'other.jpg';
    assert.deepEqual(compare_posts(post, renamed, true), []);
    assert(compare_posts(post, renamed).length);
    renamed.gallery.reverse();
    assert(compare_posts(post, renamed, true).length);
    renamed.gallery.reverse();
    renamed.gallery[1].visible = true;
    assert(compare_posts(post, renamed, true).length);
    assert(compare_posts(legacy, post, true).length);
});

test('TAR gallery metadata validates filenames, visibility, floor numbers and dimensions before mounting', async t => {
    const root = await temp_directory(t, 'tieba-gallery-reader-');
    const path = join(root, 'archive.tar');
    const post = { title: '图册', id: 123, floor_list: [] };
    async function open(gallery: unknown) {
        await write_tar(path, { 'post.json': JSON.stringify({ ...post, gallery }) });
        return open_tar_archive(new File([await readFile(path)], 'backup.tar'));
    }
    const item = { image: 'first.jpg', visible: true, floor: 7, width: 25, height: 80 };
    const fixture = JSON.parse(await readFile('tests/regression/api-external-image.json', 'utf8'));
    const external = { external_url: fixture.content[0].origin_src, visible: true, floor: fixture.floor };
    for (const gallery of [undefined, [], [item], [item, external], [{ image: 'hidden.jpg', visible: false }]]) {
        assert.deepEqual((await open(gallery)).post.gallery, gallery);
    }
    for (const gallery of [null, {}, [null], [{ ...item, image: '../bad.svg' }], [{ ...item, visible: 0 }],
        [{ ...item, floor: '7' }], [{ ...item, width: -1 }], [{ ...item, height: 2.5 }],
        [{ ...item, ...external }], [{ ...external, visible: false }], [{ ...external, floor: undefined }],
        [{ ...external, external_url: 'javascript:alert(1)' }], [{ ...external, external_url: 'https://user:pw@example.org/' }]]) {
        await assert.rejects(open(gallery), /数据格式/);
    }
});
