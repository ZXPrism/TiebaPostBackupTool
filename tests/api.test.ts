import { create_test_queue, read_tar_entries, temp_directory, wait_for_job, wait_until } from './helpers';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { collect_api, collect_gallery, render_api_content, type ApiRequest } from '../src/shared/api-collector';
import { finalize_post } from '../src/shared/post';
import { create_viewer_html } from '../src/shared/viewer';
import { compare_posts, normalize_content_spaces, regression_report } from '../src/shared/regression';
import { create_api_request, create_gallery_request, RequestPacer, sign_form } from '../src/service/api';
import type { HttpClient, HttpResponse, HttpSession } from '../src/service/transport';
import { create_runner } from '../src/service/worker';
import { config, load_config } from '../src/service/config';
import type { ExportedPost, Post } from '../src/shared/types';
import type { Progress } from '../src/shared/progress';
import type { PostBackups } from '../src/shared/service-contract';

// Fixture workers keep their concurrency and pacers; batch cooldown is a production setting.
const batch_delay = config.image_batch_delay_ms;
before(() => { config.image_batch_delay_ms = 0; });
after(() => { config.image_batch_delay_ms = batch_delay; });

const fixtures = JSON.parse(await readFile('tests/regression/api-responses.json', 'utf8')) as {
    path: string; parameters: Record<string, string>; response: Record<string, unknown>;
}[];
const baseline = JSON.parse(await readFile('tests/regression/post.json', 'utf8')) as ExportedPost;
const signal = new AbortController().signal;
const progress = async () => undefined;

const empty_guide = { no: 0, data: { pic_amount: 0, pic_list: {} } };

async function empty_gallery_get(url: string) {
    assert.equal(new URL(url).pathname, '/photo/bw/picture/guide');
    return { status: () => 200, headers: () => ({}), bytes: async () => new TextEncoder().encode(JSON.stringify(empty_guide)),
        dispose: async () => undefined };
}

function replay(records = structuredClone(fixtures)): { request: ApiRequest; calls: string[] } {
    const calls: string[] = [];
    const request: ApiRequest = async (path, parameters) => {
        const record = records.find(f => f.path === path && Object.entries(f.parameters).every(([key, value]) => parameters[key] === value));
        assert(record, `Unexpected request: ${path} ${JSON.stringify(parameters)}`);
        const key = JSON.stringify([path, record.parameters]);
        assert(!calls.includes(key), 'No duplicate request/retry');
        calls.push(key);
        return record.response.data || record.response;
    };
    return { request, calls };
}

test('recorded API responses: cursor pages, nested pages, complete content and strict regression evidence', async () => {
    const { request, calls } = replay();
    const result = await collect_api(baseline.id, request, progress, signal);
    assert.equal(calls.length, 5);
    assert.deepEqual(result.floors.map(f => f.index), baseline.floor_list.map(f => f.index));
    assert.deepEqual(result.floors.map(f => f.sub_comment_list?.length || 0), baseline.floor_list.map(f => f.sub_comment_list?.length || 0));
    assert.equal(result.floors.find(f => f.index === 21)?.sub_comment_list?.length, 18);
    const actual = finalize_post(result.metadata, result.floors);
    // The two recordings have different portrait timestamps. The plugin export also
    // merged four pairs of identical avatars after downloading the image bytes.
    const recorded_time = (url: string) => url.replace('?t=1792588318', '?t=1791894740')
        .replace('?t=1792588319', '?t=1791894994');
    const before_deduplication = new Map([
        ['image_12.jpg', 'image_13.jpg'], ['image_14.jpg', 'image_15.jpg'],
        ['image_16.jpg', 'image_17.jpg'], ['image_20.jpg', 'image_21.jpg'],
    ]);
    const { backup_date: _backup_date, ...recorded } = structuredClone(baseline);
    recorded.image_map = Object.fromEntries(Object.entries(baseline.image_map ?? {}).map(([url, name]) => [recorded_time(url), name]));
    for (const floor of recorded.floor_list) {
        if (floor.comment.homepage_url) { floor.comment.homepage_url = recorded_time(floor.comment.homepage_url); }
    }
    const expected = structuredClone(recorded);
    assert(expected.image_map);
    for (const [url, name] of Object.entries(expected.image_map)) {
        if (url.includes('/portrait/item/') && !url.includes('?')) {
            expected.image_map[url] = before_deduplication.get(name) ?? name;
        }
    }
    for (const floor of expected.floor_list) {
        for (const reply of floor.sub_comment_list ?? []) {
            if (reply.avatar_url) { reply.avatar_url = before_deduplication.get(reply.avatar_url) ?? reply.avatar_url; }
        }
    }
    assert.deepEqual(actual, expected);
    const exported = { ...actual, backup_date: baseline.backup_date };
    assert.deepEqual(regression_report(baseline, exported).differences, compare_posts(recorded, expected));
    assert.equal(actual.comment_cnt, baseline.comment_cnt);
});

test('zero-ID guests retain the display name supplied for their floor or reply', async () => {
    const records = structuredClone(fixtures);
    const first_page = records[0].response, second_page = records[1].response;
    const first = first_page.first_floor as Record<string, unknown>;
    const second = (second_page.post_list as Record<string, unknown>[])[0];
    const { first_floor, user } = JSON.parse(await readFile('tests/regression/api-guest.json', 'utf8'));
    const guest = { ...user, portrait: 'unused-guest-token', ip_address: 'unused' };
    const other = { id: '0', name: '198.51.100.*' };
    (first_page.user_list as unknown[]).push(guest);
    (second_page.user_list as unknown[]).push(other);
    Object.assign(first, first_floor);
    second.author_id = '0';
    first.sub_post_number = 1;
    first.sub_post_list = { sub_post_list: [{ id: 12345, author_id: 0, author: other, time: first.time, content: [] }] };
    const nested = records[2].response.data as Record<string, unknown>;
    nested.user_list = [guest];
    const reply = (nested.post_list as Record<string, unknown>[])[0];
    reply.author_id = 0;
    delete reply.author;

    const { request, calls } = replay(records);
    const { floors } = await collect_api(baseline.id, request, progress, signal);
    assert.equal(calls.length, 5);
    const guests = [floors[0].comment, floors[0].sub_comment_list?.[0],
        floors.find(f => f.index === Number(second.floor))?.comment, floors.find(f => f.index === 21)?.sub_comment_list?.[0]];
    assert.deepEqual(guests.map(c => c?.author), [guest.name_show, other.name, other.name, guest.name_show]);
    for (const comment of guests) {
        assert(comment?.is_guest);
        assert.equal(comment.homepage_url, undefined);
        assert.equal(comment.avatar_url, undefined);
        assert.equal(comment.ip_location, undefined);
    }
    assert(floors[1].comment.homepage_url);
});

test('a zero ID shared by different guest names requires an author on the floor itself', async () => {
    const records = structuredClone(fixtures);
    const page = records[0].response;
    const guests = [{ id: 0, name_show: '192.0.2.*' }, { id: 0, name_show: '198.51.100.*' }];
    (page.user_list as unknown[]).push(...guests);
    const floor = page.first_floor as Record<string, unknown>;
    floor.author_id = 0;
    await assert.rejects(collect_api(baseline.id, replay(records).request, progress, signal), /第 1 楼.*缺少作者信息/);
    floor.author = guests[1];
    const { floors } = await collect_api(baseline.id, replay(records).request, progress, signal);
    assert.equal(floors[0].comment.author, guests[1].name_show);
});

test('collection progress counts completed pages and all nested replies across floors', async () => {
    const updates: Progress[] = [];
    const { request, calls } = replay();
    await collect_api(baseline.id, request, async value => { updates.push(value); }, signal);
    assert.equal(calls.length, 5, 'Progress does not add content requests');
    assert.deepEqual(updates[0].collection, { pages: { current: 0, complete: false } });
    assert.deepEqual(updates[1].collection?.pages, { current: 1, total: 2, complete: false });
    const start21 = updates.find(p => p.stage === '采集第 21 楼的楼中楼' && p.current === 0);
    assert.deepEqual(start21?.collection, { pages: { current: 2, total: 2, complete: true }, replies: { current: 7, total: 36, complete: false } });
    const page21 = updates.find(p => p.stage === '采集第 21 楼的楼中楼' && p.current === 10);
    assert.equal(page21?.collection?.replies?.current, 17);
    const start26 = updates.find(p => p.stage === '采集第 26 楼的楼中楼' && p.current === 0);
    assert.deepEqual(start26?.collection?.replies, { current: 30, total: 36, complete: false });
    assert.deepEqual(updates.at(-1)?.collection?.replies, { current: 36, total: 36, complete: true });
});

test('reply progress adjusts estimates for live additions and deletions without counting overlaps twice', async () => {
    for (const scenario of ['added', 'deleted', 'overlap', 'none']) {
        const records = structuredClone(fixtures);
        const last = records[3].response.data as Record<string, unknown>;
        const replies = last.post_list as Record<string, unknown>[];
        if (scenario === 'added') { replies.push({ ...replies[0], id: 999999999999 }); }
        if (scenario === 'deleted') { last.post_list = []; }
        if (scenario === 'overlap') {
            const first = (records[2].response.data as Record<string, unknown>).post_list as Record<string, unknown>[];
            replies.unshift(first[first.length - 1]);
        }
        if (scenario === 'none') {
            for (const record of records.slice(0, 2)) {
                for (const post of [record.response.first_floor, ...(record.response.post_list as unknown[])]) {
                    if (!post) { continue; }
                    Object.assign(post, { sub_post_number: 0, sub_post_list: undefined });
                }
            }
        }
        const updates: Progress[] = [];
        const result = await collect_api(baseline.id, replay(records).request, async value => { updates.push(value); }, signal);
        const total = result.floors.flatMap(f => f.sub_comment_list || []).length;
        assert.deepEqual(updates.at(-1)?.collection?.replies, { current: total, total, complete: true });
        let previous = 0;
        for (const update of updates) {
            const count = update.collection?.replies;
            if (!count) { continue; }
            assert(count.current >= previous);
            assert(count.total !== undefined && count.current <= count.total);
            previous = count.current;
        }
    }
});

test('space rule is narrow, auditable and reversible with strict mode', () => {
    const actual = structuredClone(baseline);
    const comment = actual.floor_list[18].sub_comment_list?.[16];
    assert(comment);
    comment.content = comment.content.replace('嗯 数据', '嗯   数据');
    assert.equal(regression_report(baseline, actual).differences.length, 0);
    assert.equal(regression_report(baseline, actual).strict_differences.length, 1);
    assert.equal(regression_report(baseline, actual, { strict: true }).differences.length, 1);
    for (const value of ['<img alt="a   b" src="x">', '<pre>a   b</pre>', '<code>a   b</code>', 'a\t\tb', 'a\n\nb', 'a　　b']) {
        assert.equal(normalize_content_spaces(value), value);
    }
    assert.equal(normalize_content_spaces('<a title="x >   y">a   b</a>'), '<a title="x >   y">a b</a>');
    comment.content += '!';
    assert.equal(regression_report(baseline, actual).differences.length, 1);
    actual.floor_list.reverse();
    assert(regression_report(baseline, actual).differences.length > 1);
});

test('empty and unnumbered emoticon keys share Tieba’s default smiley in offline backups', async () => {
    // Content item from thread 11052619456, floor 85, nested offset 10.
    const { content } = JSON.parse(await readFile('tests/regression/api-unnumbered-emoticon.json', 'utf8'));
    const url = 'https://tb3.bdstatic.com/emoji/image_emoticon@2x.png';
    const html = `<img class="BDE_Smiley" width="30" height="30" changedsize="false" src="${url}">`;
    assert.equal(render_api_content(content), html);
    const { standalone, inline } = JSON.parse(await readFile('tests/regression/api-empty-emoticons.json', 'utf8'));
    assert.equal(render_api_content(inline.content), '把裙子去掉' + html);
    assert.throws(() => render_api_content([{ type: 2, c: '' }]), /content\.text/);
    const records = structuredClone(fixtures);
    (records[0].response.first_floor as Record<string, unknown>).content = standalone.content;
    const nested = records[2].response.data as Record<string, unknown>;
    (nested.post_list as Record<string, unknown>[])[0].content = content;
    const result = await collect_api(baseline.id, replay(records).request, progress, signal);
    const reply = result.floors.find(f => f.index === 21)?.sub_comment_list?.[0];
    assert(reply);
    assert.equal(result.floors[0].comment.content, html);
    assert.equal(reply.content, html);
    const post = finalize_post(result.metadata, result.floors);
    const filename = post.image_map?.[url];
    assert.equal(filename, 'image_1.png');
    assert.equal(post.floor_list[0].comment.content, html.replace(url, `./images/${filename}`));
    assert.equal(reply.content, post.floor_list[0].comment.content);
    for (const name of ['image_emoticon.png', 'image_emoticon/../x', 'image_emoticon" onerror="x']) {
        assert.throws(() => render_api_content([{ type: 2, text: name }]), /尚未支持/);
    }
});

for (const pack of [
    { name: 'bubble bear', fixture: 'qpx', folder: 'qpx_n', prefix: 'b', example: 'b32', count: 62, occurrences: 3, text: '',
        invalid: ['b00', 'b63', 'b1', 'b032', 'B32', 'b32.gif', 'b32/../x'] },
    { name: 'green bean frog', fixture: 'ldw', folder: 'ldw', prefix: 'w_00', example: 'w_0019', count: 53, occurrences: 1, text: '',
        invalid: ['w_0000', 'w_0054', 'w_019', 'W_0019', 'w_0019.gif', 'w_0019/../x'] },
    { name: 'shadow', fixture: 'shadow', folder: 'shadow', prefix: 'yz_0', example: 'yz_006', count: 46, occurrences: 1,
        text: '回复<a href="https://tieba.baidu.com/home/main?id=0000e5b9bbe79089e5bdb10000" class="at">@幻琉影</a> :',
        invalid: ['yz_000', 'yz_047', 'yz_06', 'yz_0006', 'YZ_006', 'yz_006.gif', 'yz_006/../x'] },
]) {
    test(`${pack.name} emoticons survive nested collection and offline GIF mapping`, async () => {
        const { content } = JSON.parse(await readFile(`tests/regression/api-${pack.fixture}-emoticon.json`, 'utf8'));
        const url = `https://tb2.bdstatic.com/tb/editor/images/${pack.folder}/${pack.example}.gif`;
        const image = `<img class="BDE_Smiley" width="30" height="30" changedsize="false" src="${url}">`;
        const expected = pack.text + image.repeat(pack.occurrences);
        assert.equal(render_api_content(content), expected);
        const records = structuredClone(fixtures);
        const nested = records[2].response.data as Record<string, unknown>;
        (nested.post_list as Record<string, unknown>[])[0].content = content;
        const result = await collect_api(baseline.id, replay(records).request, progress, signal);
        const post = finalize_post(result.metadata, result.floors);
        const filename = post.image_map?.[url];
        assert(filename?.endsWith('.gif'));
        const reply = post.floor_list.find(f => f.index === 21)?.sub_comment_list?.[0];
        assert.equal(reply?.content, expected.replaceAll(url, `./images/${filename}`));
        for (let id = 1; id <= pack.count; id++) {
            const name = pack.prefix + String(id).padStart(2, '0');
            assert(render_api_content([{ type: 2, text: name }]).includes(`/${pack.folder}/${name}.gif`));
        }
        for (const name of pack.invalid) {
            assert.throws(() => render_api_content([{ type: 2, text: name }]), /尚未支持/);
        }
    });
}

test('only a leading nested reply target is separated from the archived body for offline display', async () => {
    const shadow = JSON.parse(await readFile('tests/regression/api-shadow-emoticon.json', 'utf8'));
    const label = `@A&B<>"' &amp;`;
    const href = 'https://tieba.baidu.com/home/main?id=1&from=pb';
    const anchor = { type: 1, link: href, text: label };
    const spaced = [{ type: 0, text: '回复 ' }, anchor, { type: 0, text: ' : 正文' }];
    const ordinary = [{ type: 0, text: '我的回复 ' }, anchor, { type: 0, text: ':正文' }];
    const records = structuredClone(fixtures);
    (records[0].response.first_floor as Record<string, unknown>).content = spaced;
    const nested = (records[2].response.data as Record<string, unknown>).post_list as Record<string, unknown>[];
    [shadow.content, spaced, ordinary].forEach((content, index) => { nested[index].content = content; });
    const { metadata, floors } = await collect_api(baseline.id, replay(records).request, progress, signal);
    const floor = floors.find(f => f.index === 21);
    assert(floor?.sub_comment_list);
    const [recorded, special, sentence] = floor.sub_comment_list;
    assert.equal(floors[0].comment.reply_to_author, undefined);
    assert.equal(sentence.reply_to_author, undefined);
    assert.equal(recorded.reply_to_author, '@幻琉影');
    assert.equal(recorded.reply_to_homepage_url, 'https://tieba.baidu.com/home/main?id=0000e5b9bbe79089e5bdb10000');
    assert.equal(special.reply_to_author, label);
    assert.equal(special.reply_to_homepage_url, href);

    const post = { ...metadata, backup_date: baseline.backup_date, floor_list: [{ ...floors[0], sub_comment_list: [recorded, special, sentence] }] };
    const html = create_viewer_html(post);
    const embedded = html.match(/const post = (.+);/);
    assert(embedded);
    const displayed = (JSON.parse(embedded[1]) as Post).floor_list[0];
    assert.equal(displayed.comment.content, render_api_content(spaced));
    assert(displayed.sub_comment_list);
    assert.deepEqual(displayed.sub_comment_list.map(reply => reply.content), [
        render_api_content(shadow.content.slice(3)), ' 正文', render_api_content(ordinary),
    ]);
    assert.equal(displayed.sub_comment_list[1].reply_to_author, label);
    assert.equal(displayed.sub_comment_list[1].reply_to_homepage_url, href);
    assert.equal(special.content, render_api_content(spaced), 'The archived post retains the entire reply');
});

test('default face emoticons preserve floor/reply text and use official PNG/GIF filenames', async () => {
    const { floor, reply } = JSON.parse(await readFile('tests/regression/api-face-emoticons.json', 'utf8'));
    const base = 'https://tb2.bdstatic.com/tb/editor/images/face/';
    const image = (filename: string) => `<img class="BDE_Smiley" width="30" height="30" changedsize="false" src="${base}${filename}">`;
    const expected_floor = `${image('i_f03.png')}马`;
    const expected_reply = `彻夜流香的文笔我喜欢${image('i_f13.png')}，是个很久之前就在看的作者了`;
    assert.equal(render_api_content(floor.content), expected_floor);
    assert.equal(render_api_content(reply.content), expected_reply);
    const records = structuredClone(fixtures);
    (records[0].response.first_floor as Record<string, unknown>).content = floor.content;
    const nested = records[2].response.data as Record<string, unknown>;
    (nested.post_list as Record<string, unknown>[])[0].content = reply.content;
    const result = await collect_api(baseline.id, replay(records).request, progress, signal);
    const post = finalize_post(result.metadata, result.floors);
    for (const [filename, actual, expected] of [
        ['i_f03.png', post.floor_list[0].comment.content, expected_floor],
        ['i_f13.png', post.floor_list.find(f => f.index === 21)?.sub_comment_list?.[0].content, expected_reply],
    ] as const) {
        const local = post.image_map?.[base + filename];
        assert(local?.endsWith('.png'));
        assert.equal(actual, expected.replace(base + filename, `./images/${local}`));
    }
    for (let id = 1; id <= 70; id++) {
        const name = `i_f${String(id).padStart(2, '0')}`;
        // Official getEmotionFileName switches to animated GIF at 51, even
        // though static PNG alternatives also exist for some of these IDs.
        const filename = `${name}.${id >= 51 ? 'gif' : 'png'}`;
        assert.equal(render_api_content([{ type: 2, text: name }]), image(filename));
    }
    for (const name of ['i_f00', 'i_f71', 'i_f3', 'i_f003', 'I_f03', 'i_f03.png', 'i_f03/../x', 'i_f03" onerror="x']) {
        assert.throws(() => render_api_content([{ type: 2, text: name }]), /尚未支持/);
    }
});

test('legacy mobile editor icons preserve original GIFs and adjacent text without a label or page fallback', async () => {
    const { content, image_url } = JSON.parse(await readFile('tests/regression/api-editoricon-emoticon.json', 'utf8'));
    const expected = `fox的重返人间我还在等第三部呢<img class="BDE_Smiley" width="30" height="30" changedsize="false" src="${image_url}">`;
    assert.equal(render_api_content(content), expected, 'The API omits the emoji label but supplies its identifier');
    const records = structuredClone(fixtures);
    (records[0].response.first_floor as Record<string, unknown>).content = content;
    const nested = records[2].response.data as Record<string, unknown>;
    (nested.post_list as Record<string, unknown>[])[0].content = content;
    const { request, calls } = replay(records);
    const result = await collect_api(baseline.id, request, progress, signal);
    assert.equal(calls.length, 5, 'No additional content request is needed for the image mapping');
    const post = finalize_post(result.metadata, result.floors);
    const filename = post.image_map?.[image_url];
    assert(filename?.endsWith('.gif'));
    const local = expected.replace(image_url, `./images/${filename}`);
    assert.equal(post.floor_list[0].comment.content, local);
    assert.equal(post.floor_list.find(f => f.index === 21)?.sub_comment_list?.[0].content, local);
    for (let id = 1; id <= 50; id++) {
        const name = `image_editoricon${id}`;
        assert(render_api_content([{ type: 2, text: name }]).includes(`/wise/smart/${name}.gif`));
    }
    for (const name of ['image_editoricon', 'image_editoricon0', 'image_editoricon51', 'image_editoricon66', 'image_editoricon129',
        'image_editoricon01', 'image_editoricon030', 'Image_editoricon30', 'image_editoricon30.gif', 'image_editoricon30/../x', 'image_editoricon30" onerror="x']) {
        assert.throws(() => render_api_content([{ type: 2, text: name }]), /尚未支持/);
    }
});

test('legacy proxied images recover the supplied original when origin_src is missing and keep GIF filenames', async () => {
    const { content, image_url } = JSON.parse(await readFile('tests/regression/api-proxied-image.json', 'utf8'));
    const item = content[0];
    const expected = `<img class="BDE_Image" src="${image_url}" width="200" height="200">`;
    assert.equal(render_api_content(content), expected);
    for (const origin_src of [undefined, null, '']) {
        assert.equal(render_api_content([{ ...item, origin_src }]), expected);
    }
    assert.equal(render_api_content([{ ...item, big_cdn_src: `https://c.tieba.baidu.com/c/p/img?src=${encodeURIComponent(image_url)}&first_gif=0` }]), expected);
    assert.equal(render_api_content([{ ...item, origin_src: 'https://imgsrc.baidu.com/original.jpg' }]), expected.replace(image_url, 'https://imgsrc.baidu.com/original.jpg'));
    assert.throws(() => render_api_content([{ ...item, origin_src: 'javascript:alert(1)' }]), /不是 HTTP/);
    for (const big_cdn_src of [undefined, '', 'https://example.com/c/p/img?src=' + image_url,
        'https://c.tieba.baidu.com/wrong?src=' + image_url, 'https://user@c.tieba.baidu.com/c/p/img?src=' + image_url,
        'https://c.tieba.baidu.com:8080/c/p/img?src=' + image_url, 'https://c.tieba.baidu.com/c/p/img',
        'https://c.tieba.baidu.com/c/p/img?src=javascript:alert(1)']) {
        assert.throws(() => render_api_content([{ ...item, big_cdn_src }]));
    }
    const records = structuredClone(fixtures);
    (records[0].response.first_floor as Record<string, unknown>).content = content;
    const nested = records[2].response.data as Record<string, unknown>;
    (nested.post_list as Record<string, unknown>[])[0].content = content;
    const result = await collect_api(baseline.id, replay(records).request, progress, signal);
    const post = finalize_post(result.metadata, result.floors);
    const filename = post.image_map?.[image_url];
    assert(filename?.endsWith('.gif'), 'The static.tieba.baidu.com hostname must not force a GIF to use .png');
    const local = expected.replace(image_url, `./images/${filename}`);
    assert.equal(post.floor_list[0].comment.content, local);
    assert.equal(post.floor_list.find(f => f.index === 21)?.sub_comment_list?.[0].content, local);
    assert(!Object.keys(post.image_map || {}).some(url => url.includes('/c/p/img?')));
    // Official pack: https://tb1.bdstatic.com/tb/_/interest_smiley_863907f.js
    // Its 15 GIFs are available under cms; the older resource root has IDs 1–9.
    for (const [root, count] of [
        ['http://static.tieba.baidu.com/tb/editor/images/', 9],
        ['http://tb2.bdstatic.com/tb/cms/commonsub/editor/images/', 15],
    ] as const) {
        for (let id = 1; id <= count; id++) {
            const original = `${root}qw_cat_small/qw_cat_${String(id).padStart(4, '0')}.gif`;
            const big_cdn_src = `http://c.tieba.baidu.com/c/p/img?src=${encodeURIComponent(original)}&first_gif=0`;
            const html = expected.replace(image_url, original);
            assert.equal(render_api_content([{ ...item, origin_src: original, big_cdn_src }]), html);
            assert.equal(render_api_content([{ ...item, big_cdn_src }]), html);
        }
    }
});

test('image downloads use the original URL and each escaped image src resolves to the same local file', () => {
    const url = "https://tiebapic.baidu.com/it's.png?a=1&b=x%26y&amp;literal=2";
    const escaped = 'https://tiebapic.baidu.com/it&#39;s.png?a=1&amp;b=x%26y&amp;amp;literal=2';
    const html = render_api_content([
        { type: 3, bsize: '12,12', origin_src: url },
        { type: 3, bsize: '12,12', big_cdn_src: 'https://c.tieba.baidu.com/c/p/img?src=' + encodeURIComponent(url) },
        { type: 20, bsize: '12,12', src: url },
        { type: 11, width: 12, height: 12, static: url },
        { type: 1, link: url, text: 'Original' },
    ]);
    const src = `src="${escaped}"`;
    assert.equal(html.split(src).length - 1, 4);
    const comment = { author: 'fixture', date: '', content: html, avatar_url: url };
    const post = finalize_post(baseline, [{ index: 1, comment }]);
    assert.deepEqual(post.image_map, { [url]: 'image_1.png' });
    assert.equal(comment.avatar_url, 'image_1.png');
    assert.equal(comment.content, html.replaceAll(src, 'src="./images/image_1.png"'));
});

test('legacy scheme-relative original images resolve to HTTPS directly and through the Tieba proxy', async () => {
    const { content } = JSON.parse(await readFile('tests/regression/api-scheme-relative-image.json', 'utf8'));
    const image = content[0];
    const expected = '<img class="BDE_Image" src="https://tb2.bdstatic.com/tb/editor/images/face/i_f25.png?t=20140803" width="30" height="30">';
    assert.equal(render_api_content(content), expected);
    const proxy = { ...image, origin_src: undefined, big_cdn_src: image.big_cdn_src.replace('http:', '') };
    assert.equal(render_api_content([proxy]), expected);
    assert.throws(() => render_api_content([{ ...image, origin_src: '/images/unknown.png' }]));
    assert.throws(() => render_api_content([{ ...proxy, big_cdn_src: `//example.com/c/p/img?src=${image.origin_src}` }]));
});

test('recorded meme image preserves the body source and dimensions in floors and nested replies', async () => {
    const { content } = JSON.parse(await readFile('tests/regression/api-meme-content.json', 'utf8'));
    const item = content[0];
    const html = `<img class="BDE_Smiley" src="${item.src}" width="320" height="320">`;
    assert.equal(render_api_content(content), html);
    assert(!html.includes(item.meme_info.detail_link));
    for (const bad of [{ ...item, src: 'javascript:alert(1)' }, { ...item, bsize: 'invalid' }, { ...item, src: undefined }]) {
        assert.throws(() => render_api_content([bad]));
    }
    const records = structuredClone(fixtures);
    (records[0].response.first_floor as Record<string, unknown>).content = content;
    const nested = records[2].response.data as Record<string, unknown>;
    (nested.post_list as Record<string, unknown>[])[0].content = content;
    const result = await collect_api(baseline.id, replay(records).request, progress, signal);
    const post = finalize_post(result.metadata, result.floors);
    const filename = post.image_map?.[item.src];
    assert(filename?.endsWith('.jpg'));
    const expected = html.replace(item.src, `./images/${filename}`);
    assert.equal(post.floor_list[0].comment.content, expected);
    assert.equal(post.floor_list.find(f => f.index === 21)?.sub_comment_list?.[0].content, expected);
});

test('recorded floor and nested emoticons use the correct GIF or PNG in the offline backup', async () => {
    const cases = JSON.parse(await readFile('tests/regression/api-reply-emoticons.json', 'utf8'));
    for (const { floor, content, image_url, post_id, reply_id } of cases) {
        const location = String(reply_id ?? post_id);
        const html = `<img class="BDE_Smiley" width="30" height="30" changedsize="false" src="${image_url}">`;
        const comment = { author: 'fixture', date: '', content: render_api_content(content) };
        assert.equal(comment.content, html, location);
        const entry = reply_id
            ? { index: floor, comment: { ...comment, content: '正文' }, sub_comment_list: [comment] }
            : { index: floor, comment };
        const post = finalize_post(baseline, [entry]);
        const file = image_url.endsWith('.gif') ? 'image_1.gif' : 'image_1.png';
        assert.deepEqual(post.image_map, { [image_url]: file }, location);
        assert.equal(comment.content, html.replace(image_url, './images/' + file), location);
    }
});

test('legacy she emoticons map three-digit API keys to four-digit sn GIF filenames', () => {
    for (let i = 1; i <= 14; i++) {
        const key = `she_${String(i).padStart(3, '0')}`;
        const file = `sn_${String(i).padStart(4, '0')}.gif`;
        const html = render_api_content([{ type: 2, text: key }]);
        assert(html.includes(`src="https://tb2.bdstatic.com/tb/editor/images/jd/${file}"`), key);
    }
    for (const name of ['she_000', 'she_015', 'she_08', 'she_0008', 'she_008.gif']) {
        assert.throws(() => render_api_content([{ type: 2, text: name }]), /尚未支持/);
    }
});

test('legacy emoticon packs enforce their bounds and client aliases require matching labels', () => {
    for (const [name, folder] of [['zxh_050', 'pczxh'], ['xyj_050', 'xyj'], ['10th_012', '10th']]) {
        const html = render_api_content([{ type: 2, text: name }]);
        assert(html.includes(`src="https://tb2.bdstatic.com/tb/editor/images/${folder}/${name}.gif"`));
    }
    for (const name of ['zxh_000', 'zxh_051', 'xyj_00', 'xyj_051', '10th_013']) {
        assert.throws(() => render_api_content([{ type: 2, text: name }]), /尚未支持/);
    }
    assert.match(render_api_content([{ type: 2, text: 'image_emoticon100' }]), /client\/image_emoticon100\.png/);
    assert.match(render_api_content([{ type: 2, text: 'image_emoticon53', c: '其他' }]), /client\/image_emoticon53\.png/);
});

test('recorded Baidu player links retain the displayed text', async () => {
    const { content } = JSON.parse(await readFile('tests/regression/api-bdhd-link.json', 'utf8'));
    assert.equal(render_api_content(content), 'bdhd://莫背后说闲话，死人会笑，棺材会跳。');
    assert.equal(render_api_content([{ type: 8, link: 'bdhd://<a>' }]), 'bdhd://&lt;a&gt;');
    assert.throws(() => render_api_content([{ type: 8, link: 'javascript:test' }]), /type=8/);
});

test('other recorded legacy emoji packs retain their original resources', async () => {
    const { content } = JSON.parse(await readFile('tests/regression/api-legacy-emoticons.json', 'utf8'));
    const html = render_api_content(content);
    for (const [name, path] of [
        ['t_0001', 'tsj/t_0001.gif'], ['ali_047', 'ali/ali_047.gif'],
        ['llb_009', 'luoluobu/llb_009.gif'], ['bearchildren_20', 'bearchildren/bearchildren_20.gif'],
        ['B_0037', 'bobo/B_0037.gif'],
    ]) {
        assert(html.includes(path), name);
    }
    const sticker = content.find((item: { type: number }) => item.type === 11);
    assert(html.includes(`src="${sticker.static}" width="240" height="240"`));
    const relative = sticker.static.replace(/^https?:/, '') + '?a=1&b=2';
    assert.equal(render_api_content([{ ...sticker, static: relative }]),
        `<img class="BDE_Smiley" src="https:${relative.replace('&', '&amp;')}" width="240" height="240">`);
    assert.throws(() => render_api_content([{ ...sticker, static: relative, dynamic: 'different.gif' }]), /动静态资源不同/);
    assert.equal((html.match(/<img /g) ?? []).length, content.length);
    for (const name of ['t_0000', 't_0041', 'ali_071', 'llb_061', 'bearchildren_61', 'B_0064']) {
        assert.throws(() => render_api_content([{ type: 2, text: name }]), /尚未支持/);
    }
    assert.throws(() => render_api_content([{ ...sticker, static: 'javascript:alert(1)' }]), /不是 HTTP/);
    assert.throws(() => render_api_content([{ ...sticker, width: 0 }]), /content.width/);
    assert.throws(() => render_api_content([{ ...sticker, dynamic: 'different.gif' }]), /动静态资源不同/);
});

test('recorded Shoubai emoticon is preserved as an offline WebP image', async () => {
    const { content } = JSON.parse(await readFile('tests/regression/api-shoubai-emoticon.json', 'utf8'));
    const url = 'https://tb3.bdstatic.com/shoubai_emoji/shoubai_emoji_face_04.webp';
    const html = `<img class="BDE_Smiley" width="30" height="30" changedsize="false" src="${url}">`;
    assert.equal(render_api_content(content), html);
    const records = structuredClone(fixtures);
    (records[0].response.first_floor as Record<string, unknown>).content = content;
    const nested = records[2].response.data as Record<string, unknown>;
    (nested.post_list as Record<string, unknown>[])[0].content = content;
    const result = await collect_api(baseline.id, replay(records).request, progress, signal);
    const post = finalize_post(result.metadata, result.floors);
    assert.equal(post.image_map?.[url], 'image_1.webp');
    assert.equal(post.floor_list[0].comment.content, html.replace(url, './images/image_1.webp'));
    assert.equal(post.floor_list.find(f => f.index === 21)?.sub_comment_list?.[0].content, post.floor_list[0].comment.content);
});

test('unavailable original emoticon preserves text and reports its source once per saved comment', async () => {
    const { content, source } = JSON.parse(await readFile('tests/regression/api-unavailable-emoticon.json', 'utf8'));
    const records = structuredClone(fixtures);
    (records[0].response.first_floor as Record<string, unknown>).content = content;
    const nested = records[2].response.data as Record<string, unknown>;
    (nested.post_list as Record<string, unknown>[])[0].content = content;
    const replayed = replay(records);
    const result = await collect_api(baseline.id, replayed.request, progress, signal);
    const post = finalize_post(result.metadata, result.floors);
    assert.equal(post.floor_list[0].comment.content, '哦，长知识了[好运]');
    assert.equal(post.floor_list.find(f => f.index === 21)?.sub_comment_list?.[0].content, '哦，长知识了[好运]');
    assert.equal(result.notes.length, 2, 'Early validation must not duplicate notes');
    assert.match(result.notes[0], /^第 1 楼:/);
    assert.match(result.notes[1], /^第 21 楼: 楼中楼回复 \d+:/);
    for (const note of result.notes) {
        assert(note.includes(source.web_image_url));
        assert.match(note, /\[好运\].*HTTP 404/);
    }
    assert(!Object.keys(post.image_map || {}).some(url => url.includes('shoubai_emoji_face_365')));
    assert.equal(replayed.calls.length, 5, 'Missing image does not prevent completing collection');
});

test('Shoubai family uses official number formatting, supported ranges and exclusions', () => {
    for (const [name, filename] of [['4', '04'], ['04', '04'], ['1', '01'], ['229', '229'], ['367', '367'], ['370', '370']]) {
        const html = render_api_content([{ type: 2, text: `shoubai_emoji_face_${name}` }]);
        assert(html.includes(`/shoubai_emoji_face_${filename}.webp"`));
    }
    for (const name of ['0', '107', '109', '204', '230', '366', '371', 'NaN', '../04', '04" onerror="x']) {
        assert.throws(() => render_api_content([{ type: 2, text: `shoubai_emoji_face_${name}` }]), /尚未支持/);
    }
});

test('unsupported content stops collection on the response containing it, before further requests', async () => {
    for (const location of ['floor', 'embedded', 'nested']) {
        const records = structuredClone(fixtures);
        const content = [{ type: 2, text: 'unknown_smiley' }];
        const first = records[0].response.first_floor as Record<string, unknown>;
        if (location === 'floor') { first.content = content; }
        if (location === 'embedded') { first.sub_post_list = { sub_post_list: [{ content }] }; }
        if (location === 'nested') {
            const data = records[2].response.data as Record<string, unknown>;
            (data.post_list as Record<string, unknown>[])[0].content = content;
        }
        const { request, calls } = replay(records);
        await assert.rejects(collect_api(baseline.id, request, progress, signal), location === 'nested' ? /第 21 楼.*unknown_smiley/ : /第 1 楼.*unknown_smiley/);
        assert.equal(calls.length, location === 'nested' ? 3 : 1);
    }
});

test('recorded search keywords retain only text and order in floors and nested replies', async () => {
    const { content } = JSON.parse(await readFile('tests/regression/api-search-link.json', 'utf8'));
    const html = '网球风云吧好像除了网球都聊';
    assert.equal(render_api_content(content), html);
    const records = structuredClone(fixtures);
    (records[0].response.first_floor as Record<string, unknown>).content = content;
    const nested = records[2].response.data as Record<string, unknown>;
    (nested.post_list as Record<string, unknown>[])[0].content = content;
    const result = await collect_api(baseline.id, replay(records).request, progress, signal);
    const post = finalize_post(result.metadata, result.floors);
    assert.equal(post.floor_list[0].comment.content, html);
    assert.equal(post.floor_list.find(f => f.index === 21)?.sub_comment_list?.[0].content, html);
    assert(!Object.keys(post.image_map || {}).includes(content[0].src), 'Search decoration is not a content image');
    assert.equal(render_api_content([{ type: 40, text: '<b>&', link: 'https://tieba.baidu.com/?a=1&b=2' }]),
        '&lt;b&gt;&amp;');
    assert.equal(render_api_content([{ type: 40, text: '关键词', link: 'javascript:alert(1)' }]), '关键词');
    assert.equal(render_api_content([{ type: 40, text: '第一行\n第二行' }]), '第一行<br>第二行');
    assert.throws(() => render_api_content([{ type: 40, link: 'https://tieba.baidu.com/' }]), /content.text/);
    assert.equal(render_api_content([{ type: 1, text: '原有链接', link: 'https://tieba.baidu.com/' }]),
        '<a href="https://tieba.baidu.com/" target="_blank">原有链接</a>');
});

test('type 27 reader items keep their inline text as displayed by legacy Tieba', async () => {
    const { content } = JSON.parse(await readFile('tests/regression/api-reader-link.json', 'utf8'));
    const item = content[1];
    assert.equal(render_api_content(content), '基于无名杀提供的平台，我打算以三国杀的方式，推出河坝部分主要人物的武将卡牌，欢迎各位提出建议，或者毛遂自荐。');
    assert.equal(render_api_content([{ ...item, text: '<甲>&乙\n丙' }]), '&lt;甲&gt;&amp;乙<br>丙');
    assert.throws(() => render_api_content([{ ...item, text: null }]), /content.text/);
});

test('recorded topic links retain hashtag text and the original destination', async () => {
    const { content } = JSON.parse(await readFile('tests/regression/api-topic-link.json', 'utf8'));
    const html = render_api_content(content);
    assert(html.startsWith('<a href="https://tieba.baidu.com/mo/q/hotMessage?'));
    assert(html.endsWith('" target="_blank"># 王一涵六六 #</a>'));
    const href = html.match(/href="([^"]+)"/)?.[1].replaceAll('&amp;', '&');
    assert(href);
    assert.equal(new URL(href).searchParams.get('topic_name'), ' 王一涵六六 ');
    assert.equal(new URL(href).searchParams.get('fid'), '3048214');
    assert.throws(() => render_api_content([{ type: 18, text: '#x#', link: 'javascript:alert(1)' }]), /HTTP/);
});

test('empty successful cursor response resumes on a numbered page with a verified overlap', async () => {
    const records = structuredClone(fixtures);
    const first = records[0].response;
    const second = records[1].response;
    const posts = first.post_list as Record<string, unknown>[];
    const cursor = JSON.parse(await readFile('tests/regression/api-empty-cursor.json', 'utf8'));
    Object.assign(first.page as object, { current_page: cursor.page });
    Object.assign(second.page as object, { current_page: cursor.page + 1 });
    posts[posts.length - 1].id = cursor.last_pid;
    const { request } = replay(records.slice(2));
    for (const missing_anchor of [false, true]) {
        const positions: string[] = [];
        const collect = collect_api(baseline.id, async (path, params) => {
            if (path !== records[0].path) { return request(path, params); }
            positions.push(params.last_pid ?? params.pn);
            if (params.last_pid) { return cursor.response; }
            if (positions.length === 1) { return first; }
            if (params.pn === String(cursor.page)) { return { ...first, post_list: missing_anchor ? posts.slice(0, -1) : posts }; }
            return second;
        }, progress, signal);
        if (missing_anchor) { await assert.rejects(collect, /未找到衔接回复/); }
        else {
            assert.deepEqual((await collect).floors.map(f => f.index), baseline.floor_list.map(f => f.index));
            assert.deepEqual(positions, ['1', String(cursor.last_pid), String(cursor.page), String(cursor.page + 1)]);
        }
    }
});

test('a zero-reply thread can omit post_list and still preserve its opening floor', async () => {
    const record = JSON.parse(await readFile('tests/regression/api-zero-reply.json', 'utf8'));
    const { response } = record;
    assert(!Object.hasOwn(response, 'post_list'));
    // Reuse the baseline author so the recording can omit the unrelated profile.
    response.user_list = fixtures[0].response.user_list;
    response.first_floor.author_id = (fixtures[0].response.first_floor as Record<string, unknown>).author_id;
    const collect = () => collect_api(response.thread.id, replay([record]).request, progress, signal);
    const result = await collect();
    assert.equal(result.metadata.comment_cnt, 0);
    assert.equal(result.metadata.page_cnt, 1);
    assert.equal(result.floors.length, 1);
    assert.equal(result.floors[0].index, 1);
    assert.equal(result.floors[0].comment.content, render_api_content(response.first_floor.content));
    assert.equal(result.floors[0].comment.author, baseline.floor_list[0].comment.author);
    assert.equal(result.floors[0].sub_comment_list, undefined);

    response.post_list = null;
    await assert.rejects(collect(), /post_list/);
    delete response.post_list;
    Object.assign(response.thread as object, { valid_post_num: 2, reply_num: 2 });
    await assert.rejects(collect(), /post_list/);
});

test('default page limit accepts the recorded 2449 pages and stops above 3000', async () => {
    const { response: { page } } = JSON.parse(await readFile('tests/regression/api-page-limit.json', 'utf8'));
    const limit = load_config('config.json').max_api_pages;
    const collect = (max_pages: number, total_page: number = page.total_page) => {
        // The rejection happens on the first response. Reuse the short replay for unrelated content.
        const records = structuredClone(fixtures);
        records[0].response.page = { ...page, total_page };
        return collect_api(baseline.id, replay(records).request, progress, signal, max_pages);
    };
    await assert.rejects(collect(2000), /接口页数 2449 超过 2000 页限制/);
    assert.equal((await collect(limit)).metadata.page_cnt, 2449);
    assert.equal((await collect(limit, 3000)).metadata.page_cnt, 3000);
    await assert.rejects(collect(limit, 3001), /接口页数 3001 超过 3000 页限制/);
});

test('API accepts changing page and reply totals while keeping the initial thread metadata', async () => {
    for (const delta of [-1, 1]) {
        for (const field of ['total_page', 'valid_post_num', 'reply_num']) {
            const records = structuredClone(fixtures);
            const data = records[1].response;
            const summary = (field === 'total_page' ? data.page : data.thread) as Record<string, number>;
            summary[field] = Number(summary[field]) + delta;
            const { request, calls } = replay(records);
            const result = await collect_api(baseline.id, request, progress, signal);
            assert.equal(calls.length, 5);
            assert.equal(result.floors.length, 28);
            assert.equal(result.floors.flatMap(f => f.sub_comment_list || []).length, 36);
            assert.equal(result.metadata.page_cnt, 2);
        }
    }
});

test('API accepts edits, overlapping pages and new floors without replacing collected content', async () => {
    const records = structuredClone(fixtures);
    const first = records[0].response.post_list as Record<string, unknown>[];
    const second = records[1].response.post_list as Record<string, unknown>[];
    const overlap = structuredClone(first[first.length - 1]);
    const original_content = render_api_content(overlap.content);
    overlap.content = [{ type: 0, text: 'edited after collection' }];
    second[0].content = [{ type: 0, text: 'edited before collection' }];
    const added = { ...structuredClone(second[second.length - 1]), id: 999999999999, floor: 31, content: [{ type: 0, text: 'new floor' }], sub_post_number: 0, sub_post_list: undefined };
    second.unshift(overlap);
    second.push(added);
    const { request, calls } = replay(records);
    const result = await collect_api(baseline.id, request, progress, signal);
    assert.equal(calls.length, 5);
    assert.equal(result.floors.length, 29);
    assert.equal(result.floors.find(f => f.index === Number(overlap.floor))?.comment.content, original_content);
    assert.equal(result.floors.find(f => f.index === Number(second[1].floor))?.comment.content, 'edited before collection');
    assert.equal(result.floors.at(-1)?.comment.content, 'new floor');
});

test('API accepts a final page emptied by deletions', async () => {
    const records = structuredClone(fixtures);
    records[1].response.post_list = [];
    const { request, calls } = replay(records);
    const result = await collect_api(baseline.id, request, progress, signal);
    assert.equal(calls.length, 2);
    assert.equal(result.floors.length, 15);
});

test('API follows nested pagination despite additions, deletions and overlapping replies', async () => {
    for (const scenario of ['added', 'deleted', 'omitted', 'empty', 'overlap']) {
        const records = structuredClone(fixtures);
        const pages = records.filter(f => f.parameters.post_id === '54651409834');
        const first = pages[0].response.data as Record<string, unknown>;
        const second = pages[1].response.data as Record<string, unknown>;
        const first_replies = first.post_list as Record<string, unknown>[];
        const second_replies = second.post_list as Record<string, unknown>[];
        const last_reply = first_replies[first_replies.length - 1];
        const original_content = render_api_content(last_reply.content);
        if (scenario === 'added') {
            second_replies.push({ ...structuredClone(second_replies[second_replies.length - 1]), id: 999999999999, content: [{ type: 0, text: 'new reply' }] });
        } else if (scenario === 'deleted') {
            second.post_list = [];
        } else if (scenario === 'omitted') {
            delete second.post_list;
        } else if (scenario === 'empty') {
            first.post_list = [];
            first.page = { has_more: 0, offset: 0 };
        } else {
            second_replies.unshift({ ...structuredClone(last_reply), content: [{ type: 0, text: 'edited reply' }] });
        }
        const { request, calls } = replay(records);
        const result = await collect_api(baseline.id, request, progress, signal);
        const replies = result.floors.find(f => f.index === 21)?.sub_comment_list || [];
        assert.equal(replies.length, { added: 19, deleted: 10, omitted: 10, empty: 0, overlap: 18 }[scenario]);
        assert.equal(calls.length, scenario === 'empty' ? 4 : 5);
        if (scenario === 'added') { assert.equal(replies.at(-1)?.content, 'new reply'); }
        if (scenario === 'overlap') { assert.equal(replies[9].content, original_content); }
    }
});

test('API refuses stalled pagination, inconsistent individual responses, hidden or unknown data', async () => {
    for (const [change, pattern] of [
        [(r: typeof fixtures) => { r[0].response.post_list = []; }, /还有下一页.*列表为空/],
        [(r: typeof fixtures) => {
            const data = r[2].response.data as Record<string, unknown>;
            delete data.post_list;
        }, /nestedFloor.post_list/],
        [(r: typeof fixtures) => {
            r[1].response.post_list = r[0].response.post_list;
            (r[1].response.page as Record<string, unknown>).has_more = 1;
        }, /楼层分页游标未前进/],
        [(r: typeof fixtures) => {
            const posts = r[1].response.post_list as unknown[];
            posts.push(posts[0]);
        }, /单次响应.*重复或乱序/],
        [(r: typeof fixtures) => {
            const data = r[2].response.data as Record<string, unknown>;
            const posts = data.post_list as unknown[];
            posts.push(posts[0]);
        }, /第 21 楼.*单次响应.*重复回复 ID/],
        [(r: typeof fixtures) => { (r[0].response.thread as Record<string, unknown>).is_partial_visible = 1; }, /部分内容可见/],
        [(r: typeof fixtures) => { (r[0].response.first_floor as Record<string, unknown>).content = [{ type: 99 }]; }, /第 1 楼.*type=99/],
        [(r: typeof fixtures) => {
            const record = r.find(f => f.parameters.post_id === '54651409834');
            assert(record);
            const d = record.response.data as Record<string, unknown>;
            d.page = { has_more: 1, offset: 0 };
        }, /offset|游标/],
    ] as const) {
        const records = structuredClone(fixtures);
        change(records);
        await assert.rejects(collect_api(baseline.id, replay(records).request, progress, signal), pattern);
    }
    assert.throws(() => render_api_content([{ type: 2, text: 'unknown_smiley' }]), /尚未支持/);
    assert.throws(() => render_api_content([{ type: 1, text: 'bad', link: 'javascript:alert(1)' }]), /HTTP/);
    assert.equal(render_api_content([{ type: 0, text: '<script>\n&' }]), '&lt;script&gt;<br>&amp;');
});

test('API service runner creates real JSON/viewer/TAR through the queue without navigating a page', async t => {
    const root = await temp_directory(t, 'tieba-api-worker-');
    const calls: string[] = [];
    let closed = 0;
    const context = {
        close: async () => { closed++; },
        request: { get: empty_gallery_get, post: async (url: string, options: { form: Record<string, string> }) => {
            const path = new URL(url).pathname;
            const record = fixtures.find(f => f.path === path && Object.entries(f.parameters).every(([k, v]) => options.form[k] === v));
            assert(record);
            calls.push(path);
            return { status: () => 200, text: async () => JSON.stringify(record.response), dispose: async () => undefined };
        } },
    } as unknown as HttpSession;
    let image_count = 0, active_images = 0, peak_images = 0;
    const download = async function* (_context: HttpSession, _url: string, _post: string, before: () => Promise<void>) {
        await before();
        image_count++;
        peak_images = Math.max(peak_images, ++active_images);
        await new Promise(resolve => setTimeout(resolve, 50));
        active_images--;
        yield Buffer.from('synthetic-image');
    };
    const queue = create_test_queue(root, create_runner(download, new RequestPacer(0), new RequestPacer(1), async () => context));
    await queue.initialize();
    try {
        const job = await queue.submit(String(baseline.id));
        await wait_for_job(job);
        assert.equal(job.status, 'complete', job.error || 'Job did not complete');
        assert.equal(job.filename, '铁公鸡大战吧_能玩了！.tar');
        assert.equal(job.floor_count, 28);
        assert.equal(image_count, 24);
        assert.equal(job.image_count, 1, 'Identical downloads are stored only once');
        assert(peak_images > 1 && peak_images <= 5, `Image concurrency: ${peak_images}`);
        assert.equal(calls.length, 5);
        assert.equal(closed, 1);
        const post = JSON.parse(await readFile(join(root, job.id, 'post.json'), 'utf8')) as ExportedPost;
        assert.equal(Object.keys(post.image_map || {}).length, 24, 'All original URLs remain recorded');
        assert.equal(new Set(Object.values(post.image_map || {})).size, 1);
        for (const floor of post.floor_list) {
            for (const comment of [floor.comment, ...(floor.sub_comment_list || [])]) {
                assert.equal(comment.avatar_url, 'image_1.jpg');
                for (const match of comment.content.matchAll(/src="\.\/images\/([^"]+)"/g)) {
                    assert.equal(match[1], 'image_1.jpg');
                }
            }
        }
        const files = await read_tar_entries(join(root, job.id, 'backup.tar'));
        assert.equal(files.get('post.json')?.toString(), await readFile(join(root, job.id, 'post.json'), 'utf8'));
        const snapshot = JSON.parse(await readFile(join(root, job.id, 'snapshot.json'), 'utf8'));
        assert.deepEqual(snapshot.floors, post.floor_list.slice(0, 5).map(({ index, comment }) => ({
            index, author: comment.author, date: comment.date, content: comment.content,
        })));
        assert(post.backup_date);
        assert.equal(new Date(post.backup_date).toISOString(), post.backup_date);
        assert((files.get('viewer.html')?.toString() || '').includes(`datetime="${post.backup_date}"`));
        assert.match(files.get('viewer.html')?.toString() || '', /能玩了/);
        assert.equal(JSON.parse(files.get('report.json')?.toString() || '').backend, 'api');
        assert.equal(JSON.parse(files.get('report.json')?.toString() || '').image_count, 1);
        assert.equal(files.get('images/image_1.jpg')?.toString(), 'synthetic-image');
        assert.equal(files.size, 4);
        const outputs = await readdir(join(root, job.id));
        assert(outputs.includes('backup.tar.http.gzip'));
        assert(!outputs.includes('post.json.http.gzip'));
    } finally { await queue.close(); }

    let attempts = 0;
    const runner = create_runner(async function* (_context, _url, _post, before) {
        await before(); attempts++;
        // Other requests may already be in flight when the error and file cleanup finish.
        await new Promise(resolve => setTimeout(resolve, 25));
        yield await Promise.reject(new Error('HTTP 429'));
    }, new RequestPacer(0), new RequestPacer(5), async () => context);
    await assert.rejects(runner(queue.list()[0], root, progress, signal), /HTTP 429/);
    assert(attempts >= 1 && attempts <= config.image_concurrency,
        'Only the in-flight batch may finish; never start a new batch after a failure');
});

test('empty floor and reply avatars share a white archive image, while an empty image used in the body fails', async t => {
    const response = structuredClone(fixtures[0].response);
    Object.assign(response.page as object, { has_more: 0, total_page: 1 });
    response.post_list = [];
    const floor = response.first_floor as Record<string, unknown>;
    const avatar = JSON.parse(await readFile('tests/regression/api-empty-avatar.json', 'utf8'));
    const [author] = response.user_list as { portrait: string }[];
    author.portrait = avatar.url.split('/').at(-1) + '?t=1';
    const body_image = { type: 20, src: 'https://tiebapic.baidu.com/body.png', bsize: '30,30' };
    floor.content = [body_image];
    floor.sub_post_number = 1;
    floor.sub_post_list = { sub_post_list: [{ id: 12345, author_id: floor.author_id, time: floor.time,
        content: [{ type: 0, text: 'reply' }] }] };
    const get = async (url: string) => {
        if (new URL(url).pathname === '/photo/bw/picture/guide') { return empty_gallery_get(url); }
        const resource = url === avatar.url || url === avatar.url + '?t=1' ? avatar.response
            : { status: 200, headers: { 'content-type': 'image/png' }, body: 'body image' };
        return { status: () => resource.status, ok: () => resource.status === 200, headers: () => resource.headers,
            stream: async function* () { if (resource.body) { yield Buffer.from(resource.body); } }, dispose: async () => undefined };
    };
    const context = {
        close: async () => undefined,
        request: { get, post: async () => ({ status: () => 200, text: async () => JSON.stringify(response), dispose: async () => undefined }) },
    } as unknown as HttpSession;
    const runner = create_runner(undefined, new RequestPacer(0), new RequestPacer(0), async () => context);
    const job = { id: 'empty-avatar', post_id: baseline.id, url: `https://tieba.baidu.com/p/${baseline.id}`,
        status: 'running' as const, created_at: '', updated_at: '', progress: { stage: '' } };
    const root = await temp_directory(t, 'tieba-empty-avatar-');
    await runner(job, root, progress, signal);
    const files = await read_tar_entries(join(root, 'backup.tar'));
    const post = JSON.parse(files.get('post.json')?.toString() ?? '') as ExportedPost;
    const opening = post.floor_list[0];
    const placeholder = opening.comment.avatar_url;
    assert(placeholder);
    assert.equal(opening.sub_comment_list?.[0].avatar_url, placeholder);
    assert(post.image_map);
    const avatars = Object.entries(post.image_map).filter(([, name]) => name === placeholder);
    assert.deepEqual(new Set(avatars.map(([url]) => url)), new Set([avatar.url, avatar.url + '?t=1']));
    assert.match(files.get('images/' + placeholder)?.toString() ?? '', /<rect width="1" height="1" fill="#fff"/);
    assert.equal(files.get('images/' + post.image_map[body_image.src])?.toString(), 'body image');
    assert.deepEqual([...files.keys()].filter(name => name.startsWith('images/')),
        ['images/' + placeholder, 'images/' + post.image_map[body_image.src]]);

    body_image.src = avatars[0][0];
    const shared = await temp_directory(t, 'tieba-empty-body-');
    await assert.rejects(runner(job, shared, progress, signal), /第 1 楼.*图片为空/);
    assert(!(await readdir(shared)).includes('backup.tar'));
});

test('verified unavailable original produces a complete job with a note in the archive', async t => {
    const { content, source } = JSON.parse(await readFile('tests/regression/api-unavailable-emoticon.json', 'utf8'));
    const response = structuredClone(fixtures[0].response);
    Object.assign(response.page as object, { has_more: 0, total_page: 1 });
    Object.assign(response.first_floor as object, { content, sub_post_number: 0, sub_post_list: { sub_post_list: [] } });
    response.post_list = [];
    const context = {
        close: async () => undefined,
        request: { get: empty_gallery_get, post: async () => ({ status: () => 200, text: async () => JSON.stringify(response), dispose: async () => undefined }) },
    } as unknown as HttpSession;
    const root = await temp_directory(t, 'tieba-api-missing-original-');
    const queue = create_test_queue(root, create_runner(async function* (_context, url) {
        assert(!url.includes('shoubai_emoji_face_365'), 'Do not download a known missing original');
        yield Buffer.from('synthetic-avatar');
    }, new RequestPacer(0), new RequestPacer(0), async () => context));
    await queue.initialize();
    try {
        const job = await queue.submit(String(baseline.id));
        await wait_for_job(job);
        assert.equal(job.status, 'complete', job.error || 'Job did not complete');
        const files = await read_tar_entries(join(root, job.id, 'backup.tar'));
        const report = JSON.parse(files.get('report.json')?.toString() || '');
        assert(!Object.hasOwn(report, 'warnings'));
        const saved = JSON.parse(await readFile(join(root, job.id, 'job.json'), 'utf8'));
        assert(!Object.hasOwn(saved, 'warnings'));
        assert.equal(report.notes.length, 1);
        assert(report.notes[0].includes(source.web_image_url));
    } finally { await queue.close(); }
});

test('external images stay out of downloads and TAR files, and only main floors add gallery slides', async t => {
    const fixture = JSON.parse(await readFile('tests/regression/api-external-image.json', 'utf8'));
    const url = fixture.content[0].origin_src;
    const local = 'https://tiebapic.baidu.com/forum/example.png';
    const response = structuredClone(fixtures[0].response);
    Object.assign(response.page as object, { has_more: 0, total_page: 1 });
    Object.assign(response.thread as object, { id: fixture.thread_id });
    const opening = response.first_floor as Record<string, unknown>;
    opening.content = [{ type: 0, text: '正常正文' }];
    const floor = { id: fixture.post_id, floor: fixture.floor, time: opening.time, author_id: opening.author_id,
        content: [...fixture.content, { type: 3, bsize: '560,350', origin_src: local }], sub_post_number: 1,
        sub_post_list: { sub_post_list: [{ id: 987, time: opening.time, author_id: opening.author_id,
            content: [{ type: 3, bsize: '560,350', origin_src: '//i.imgur.com/a.png?a=1&b=2' }] }] } };
    response.post_list = [floor];
    const context = {
        close: async () => undefined,
        request: { get: empty_gallery_get, post: async () => ({ status: () => 200, text: async () => JSON.stringify(response), dispose: async () => undefined }) },
    } as unknown as HttpSession;
    const root = await temp_directory(t, 'tieba-external-');
    const downloads: string[] = [];
    const runner = create_runner(async function* (_, source) {
        downloads.push(source);
        yield Buffer.from(source);
    }, new RequestPacer(0), new RequestPacer(0), async () => context);
    await runner({ id: 'external', post_id: fixture.thread_id, url: 'https://tieba.baidu.com/p/' + fixture.thread_id,
        status: 'running', created_at: '', updated_at: '', progress: { stage: '' } }, root, progress, signal);
    const files = await read_tar_entries(join(root, 'backup.tar'));
    const post = JSON.parse(files.get('post.json')?.toString() ?? '') as ExportedPost;
    assert(downloads.includes(local));
    assert(downloads.every(source => /^https:\/\/(tiebapic\.baidu\.com|gss0\.bdstatic\.com)\//.test(source)));
    assert(post.image_map);
    assert.deepEqual(new Set(Object.keys(post.image_map)), new Set(downloads));
    assert.equal([...files.keys()].filter(name => name.startsWith('images/')).length, downloads.length);
    const archived = post.floor_list.find(f => f.index === fixture.floor);
    assert(archived);
    assert(archived.comment.content.includes(`data-external-url="${url}"`));
    assert.match(archived.comment.content, /<br>\(￣▽￣&quot;\) 华丽的喷泉君<br>.*src="\.\/images\/image_1\.png"/);
    assert(archived.sub_comment_list?.[0].content.includes('data-external-url="https://i.imgur.com/a.png?a=1&amp;b=2"'));
    assert.deepEqual(post.gallery, [{ external_url: url, visible: true, floor: fixture.floor }]);
    assert(files.get('viewer.html')?.includes('图册: 1'));
    assert.deepEqual(compare_posts(post, post, true), []);
});

test('recorded empty floor completes a backup and writes its exact location to the task log', async t => {
    const fixture = JSON.parse(await readFile('tests/regression/api-empty-content.json', 'utf8'));
    const response = structuredClone(fixtures[0].response);
    Object.assign(response.page as object, { has_more: 0, total_page: 1 });
    Object.assign(response.thread as object, { id: fixture.thread_id });
    Object.assign(response.first_floor as object, { content: [{ type: 0, text: '正常正文' }], sub_post_number: 0,
        sub_post_list: { sub_post_list: [] } });
    response.post_list = [fixture.post];
    (response.user_list as unknown[]).push(fixture.author);
    const context = {
        close: async () => undefined,
        request: { get: empty_gallery_get, post: async () => ({ status: () => 200, text: async () => JSON.stringify(response), dispose: async () => undefined }) },
    } as unknown as HttpSession;
    const root = await temp_directory(t, 'tieba-api-empty-content-');
    const queue = create_test_queue(root, create_runner(async function* () { yield Buffer.from('avatar'); },
        new RequestPacer(0), new RequestPacer(0), async () => context));
    await queue.initialize();
    try {
        const job = await queue.submit(String(fixture.thread_id));
        await wait_for_job(job);
        assert.equal(job.status, 'complete', job.error || 'Job did not complete');
        const post = JSON.parse(await readFile(join(root, job.id, 'post.json'), 'utf8')) as Post;
        assert.equal(post.floor_list.find(f => f.index === 1048)?.comment.content, '<strong>此处内容暂无法备份</strong>');
        const logs = (await readFile(join(root, job.id, 'job.log'), 'utf8')).trim().split('\n')
            .map(line => JSON.parse(line)).filter(record => record.event === 'api_content_empty');
        assert.equal(logs.length, 1);
        assert.equal(logs[0].level, 'warn');
        assert.equal(logs[0].job_id, job.id);
        assert.deepEqual(logs[0].detail, { thread_id: fixture.thread_id, floor: 1048, post_id: fixture.post.id, reason: 'missing' });
        assert((await readFile(join(root, job.id, 'backup.tar'))).length > 0);
    } finally { await queue.close(); }
});

test('API request signing and non-retryable response validation', async () => {
    const form = sign_form({ kz: '123', pn: '1' });
    assert.equal(form.sign, createHash('md5').update('_client_type=20kz=123pn=1subapp_type=pctbs=36770b1f34c9bbf2e7d1a99d2b82fa9e').digest('hex'));
    const cases = [
        { status: 403, body: '<title>百度安全验证</title>', error: /HTTP 403/ },
        { status: 400, body: '{}', error: /HTTP 400/ },
        { status: 404, body: '{}', error: /HTTP 404/ },
        { status: 302, body: '', error: /HTTP 302/ },
        { status: 200, body: '<title>百度安全验证</title>', error: /返回百度安全验证页面/ },
        { status: 200, body: '{', error: /不是 JSON/ },
        { status: 200, body: '{}', error: /缺少 error_code/ },
        { status: 200, body: '{"error_code":12,"error_msg":"测试错误"}', error: /error_code=12，测试错误/ },
        { status: 200, body: '{"error_code":0,"data":{"post_list":[]}}', error: undefined },
    ];
    for (const fixture of cases) {
        let requests = 0, disposed = 0;
        const context = { post: async (url: string, options: { form: unknown }) => {
            requests++;
            assert.equal(url, 'https://tieba.baidu.com/c/f/pb/page_pc');
            assert.deepEqual(options.form, form);
            return { status: () => fixture.status, text: async () => fixture.body, dispose: async () => { disposed++; } } as HttpResponse;
        } } as HttpClient;
        const result = create_api_request(context, 'https://tieba.baidu.com/p/123', new RequestPacer(0), signal)('/c/f/pb/page_pc', { kz: '123', pn: '1' });
        if (fixture.error) { await assert.rejects(result, fixture.error); }
        else { assert.deepEqual(await result, { post_list: [] }); }
        assert.equal(requests, 1);
        assert.equal(disposed, 1);
    }
});

test('API retries temporary failures at most three times through the shared request interval', async () => {
    for (const path of ['/c/f/pb/page_pc', '/c/f/pb/nestedFloor'] as const) {
        for (const failure of ['timeout', 'connection', 'body', 408, 429, 500, 502, 503, 504]) {
            for (const recover of [false, true]) {
                let now = 0, calls = 0, disposed = 0;
                const starts: number[] = [];
                const pacer = new RequestPacer(1500, () => now, async ms => { now += ms; });
                const parameters = { thread_id: '123', post_id: '456', offset: '10' };
                const context = { post: async (url: string, options: { form: unknown }) => {
                    calls++;
                    starts.push(now);
                    now += 100;
                    assert.equal(url, `https://tieba.baidu.com${path}`);
                    assert.deepEqual(options.form, sign_form(parameters), 'Retry the same page/cursor');
                    const failing = !recover || calls < 4;
                    if (failing && failure === 'timeout') { throw new Error('Timeout 30000ms exceeded\nCall log:\nCookie: private'); }
                    if (failing && failure === 'connection') { throw new Error('ECONNRESET'); }
                    return {
                        status: () => failing && typeof failure === 'number' ? failure : 200,
                        headers: () => ({}),
                        text: async () => {
                            if (failing && failure === 'body') { throw new Error('ECONNRESET\nCookie: private'); }
                            return '{"error_code":0,"data":{"post_list":[]}}';
                        },
                        dispose: async () => { disposed++; },
                    } as unknown as HttpResponse;
                } } as unknown as HttpClient;
                const logs: { level: string; event: string; detail: unknown }[] = [];
                const result = create_api_request(context, 'https://tieba.baidu.com/p/123', pacer, signal,
                    async (level, event, detail) => { logs.push({ level, event, detail }); })(path, parameters);
                if (recover) { assert.deepEqual(await result, { post_list: [] }); }
                else {
                    await assert.rejects(result, error => {
                        assert(error instanceof Error);
                        assert.match(error.message, /已重试 3 次，共 4 次请求/);
                        assert(error.message.includes(path));
                        assert(error.message.includes(typeof failure === 'number' ? `HTTP ${failure}` : failure === 'timeout' ? 'Timeout' : 'ECONNRESET'));
                        assert(!error.message.includes('private'));
                        return true;
                    });
                }
                assert.equal(calls, 4);
                assert.equal(logs.filter(log => log.level === 'debug' && log.event === 'api_request').length, 4);
                assert.equal(logs.filter(log => log.level === 'warn' && log.event === 'api_retry').length, 3);
                assert.equal(logs.filter(log => log.event === 'api_response').length, recover ? 1 : 0);
                assert(!JSON.stringify(logs, (_key, value) => value instanceof Error ? value.stack : value).includes('private'));
                assert.deepEqual(starts, [0, 1500, 3000, 4500]);
                assert.equal(disposed, failure === 'timeout' || failure === 'connection' ? (recover ? 1 : 0) : 4);
                await pacer.run(async () => { starts.push(now); }, signal);
                assert.equal(starts.at(-1), 6000, 'Retries retain the shared interval for the next request');
            }
        }
    }
});

test('API stops retrying on a terminal response or cancellation during the interval', async () => {
    let calls = 0, disposed = 0;
    const context = { post: async () => {
        calls++;
        return { status: () => calls === 1 ? 503 : 403, headers: () => ({}), dispose: async () => { disposed++; } };
    } } as unknown as HttpClient;
    await assert.rejects(create_api_request(context, '', new RequestPacer(0), signal)('/c/f/pb/page_pc', {}), /HTTP 403/);
    assert.equal(calls, 2);
    assert.equal(disposed, 2);

    const controller = new AbortController();
    calls = 0;
    const pacer = new RequestPacer(1000, () => 0, async () => { controller.abort(new Error('停止测试任务')); });
    await assert.rejects(create_api_request(context, '', pacer, controller.signal)('/c/f/pb/page_pc', {}), /停止测试任务/);
    assert.equal(calls, 1, 'Cancellation while waiting prevents the next attempt');
});

test('API respects Retry-After and allows cancellation of server-requested waits', async () => {
    const starts: number[] = [];
    const context = { post: async () => {
        starts.push(Date.now());
        return {
            status: () => starts.length === 1 ? 429 : 200,
            headers: () => ({ 'retry-after': '1' }), text: async () => '{"error_code":0}', dispose: async () => undefined,
        };
    } } as unknown as HttpClient;
    await create_api_request(context, '', new RequestPacer(25), signal)('/c/f/pb/page_pc', {});
    assert.equal(starts.length, 2);
    assert(starts[1] - starts[0] >= 1000, 'Server wait also applies when it exceeds the collection interval');

    for (const header of ['60', new Date(Date.now() + 30000).toUTCString()]) {
        const controller = new AbortController();
        let calls = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const context = { post: async () => {
            calls++;
            timer = setTimeout(() => controller.abort(), 10);
            return { status: () => 503, headers: () => ({ 'retry-after': header }), dispose: async () => undefined };
        } } as unknown as HttpClient;
        try {
            await assert.rejects(create_api_request(context, '', new RequestPacer(0), controller.signal)('/c/f/pb/page_pc', {}), /abort/i);
            assert.equal(calls, 1);
        } finally { clearTimeout(timer); }
    }
});

test('API releases the queue immediately when Retry-After exceeds one minute', async () => {
    for (const header of ['61', '9'.repeat(400), new Date(Date.now() + 86400000).toUTCString()]) {
        let requests = 0, disposals = 0;
        const context = { post: async () => {
            requests++;
            return { status: () => 429, headers: () => ({ 'retry-after': header }), dispose: async () => { disposals++; } };
        } } as unknown as HttpClient;
        const request = create_api_request(context, '', new RequestPacer(0), AbortSignal.timeout(1000));
        await assert.rejects(request('/c/f/pb/page_pc', {}), /HTTP 429.*Retry-After 超过 60 秒/);
        assert.equal(requests, 1);
        assert.equal(disposals, 1);
    }
});

test('pacer serializes concurrent callers, spaces requests across jobs and aborts waiting requests', async () => {
    let now = 0, active = 0, peak = 0;
    const starts: number[] = [];
    const pacer = new RequestPacer(1000, () => now, async ms => { now += ms; });
    const operation = async () => { starts.push(now); peak = Math.max(peak, ++active); await Promise.resolve(); now += 100; active--; };
    await Promise.all([pacer.run(operation, signal), pacer.run(operation, signal), pacer.run(operation, signal)]);
    await pacer.run(operation, signal);
    assert.deepEqual(starts, [0, 1000, 2000, 3000]);
    assert.equal(peak, 1);
    const image_pacer = new RequestPacer(200, () => now, async ms => { now += ms; });
    const image_starts: number[] = [];
    for (let i = 0; i < 5; i++) { await image_pacer.run(async () => { image_starts.push(now); }, signal); }
    assert.deepEqual(image_starts, [3100, 3300, 3500, 3700, 3900]);
    await pacer.run(operation, signal);
    assert.equal(starts.at(-1), 4000, 'Image starts do not change the content pacer clock');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(pacer.run(operation, controller.signal), /abort/i);
    const waiting = new RequestPacer(30000);
    await waiting.run(async () => undefined, signal);
    const cancel = new AbortController();
    const request = waiting.run(async () => assert.fail('Should not issue a request'), cancel.signal);
    setTimeout(() => cancel.abort(), 10);
    await assert.rejects(request, /abort/i);
});

test('large synthetic thread covers 380 API pages and 20,000 nested replies without network access', async () => {
    // Hypothetical 190 legacy pages x 30 floors; this is not a measurement of the live target.
    const total_floors = 5700, total_replies = 20000, page_size = 15;
    const user = { id: 1, name: 'author', name_show: 'author', portrait: 'fixture' };
    const floor = (index: number) => ({
        id: 100000 + index, floor: index, author_id: 1, time: 1700000000,
        content: [{ type: 0, text: `floor ${index}` }], sub_post_number: index === 1 ? total_replies : 0,
    });
    let calls = 0, now = 0;
    const pacer = new RequestPacer(1000, () => now, async ms => { now += ms; });
    const request: ApiRequest = (path, parameters) => pacer.run(async () => {
        calls++;
        if (path === '/c/f/pb/page_pc') {
            const start = parameters.last_pid ? Number(parameters.last_pid) - 100000 + 1 : 1;
            const end = Math.min(start + page_size - 1, total_floors);
            const posts = Array.from({ length: end - start + 1 }, (_, i) => floor(start + i));
            return {
                thread: { id: 123, title: 'large fixture', reply_num: total_floors - 1 + total_replies, valid_post_num: total_floors, is_partial_visible: 0 },
                forum: { name: 'fixture' }, has_fold_comment: 0, user_list: [user],
                page: { total_page: Math.ceil(total_floors / page_size), has_more: end < total_floors ? 1 : 0 },
                ...(start === 1 ? { first_floor: posts.shift() } : {}), post_list: posts,
            };
        }
        const offset = Number(parameters.offset);
        return {
            page: { offset: offset + 10, has_more: offset + 10 < total_replies ? 1 : 0 },
            post_list: Array.from({ length: Math.min(10, total_replies - offset) }, (_, i) => ({
                id: 1000000 + offset + i, author_id: 1, author: user, time: 1700000000 + offset + i,
                content: [{ type: 0, text: `reply ${offset + i + 1}` }],
            })),
        };
    }, signal);
    const result = await collect_api(123, request, progress, signal, config.max_api_pages);
    assert.equal(result.floors.length, total_floors);
    assert.equal(result.floors[0].sub_comment_list?.length, total_replies);
    assert.equal(result.floors[0].sub_comment_list?.at(-1)?.content, 'reply 20000');
    assert.equal(result.floors.at(-1)?.index, total_floors);
    assert.equal(calls, 2380);
    assert.equal(now, 2379000, '39m39s of simulated request spacing; excludes real latency, images and packaging');
});

test('native HTTP backend backs up fixtures and scopes the environment cookie', async t => {
    const { open_http_session } = await import('../src/service/transport');
    const { validate_cookie } = await import('../src/service/session');
    const previous = process.env.TIEBA_COOKIE;
    process.env.TIEBA_COOKIE = 'BDUSS=synthetic-secret; BAIDUID=synthetic-id';
    const root = await temp_directory(t, 'tieba-native-');
    let content_requests = 0;
    const image_requests: string[] = [];
    const redirected_image = 'https://tieba.baidu.com/fixture-redirected.png';
    const send: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        assert.equal(init?.redirect, 'manual');
        assert(init?.signal);
        if (init.method === 'POST') {
            assert.equal(url.origin, 'https://tieba.baidu.com');
            assert.equal(headers.get('cookie'), process.env.TIEBA_COOKIE);
            const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
            assert(form.sign);
            const record = fixtures.find(f => f.path === url.pathname && Object.entries(f.parameters).every(([k, v]) => form[k] === v));
            assert(record);
            content_requests++;
            return Response.json(record.response);
        }
        assert.equal(init.method, 'GET');
        assert.equal(headers.has('cookie'), false, 'Image GETs must be anonymous on every hop');
        if (url.pathname === '/photo/bw/picture/guide') { return Response.json(empty_guide); }
        image_requests.push(url.href);
        if (image_requests.length === 1) { return Response.redirect(redirected_image); }
        return new Response('synthetic-image', { headers: { 'content-type': 'image/png' } });
    };
    try {
        assert.throws(() => validate_cookie('BDUSS=secret\r\nInjected: value'), /Cookie 无效/);
        assert.throws(() => validate_cookie('BAIDUID=only'), /BDUSS/);
        const runner = create_runner(undefined,
            new RequestPacer(0), new RequestPacer(0), signal => open_http_session(signal, send));
        const job = { id: 'native', post_id: baseline.id, url: `https://tieba.baidu.com/p/${baseline.id}`,
            status: 'running' as const, created_at: '', updated_at: '', progress: { stage: '' } };
        await runner(job, root, progress, signal);
        const post = JSON.parse(await readFile(join(root, 'post.json'), 'utf8')) as Post;
        assert.equal(post.floor_list.length, 28);
        const expected_collection = await collect_api(baseline.id, replay().request, progress, signal);
        const { ImageHandler, remap_image_names } = await import('../src/shared/image_handler');
        const images = new ImageHandler();
        const expected = finalize_post(expected_collection.metadata, expected_collection.floors, images);
        const names = Object.values(expected.image_map ?? {});
        remap_image_names(expected, new Map(names.map(name => [name, names[0]])));
        assert.deepEqual({ ...post, backup_date: undefined }, { ...expected, backup_date: undefined },
            'Switching the HTTP transport must preserve every collected field');
        assert.equal(content_requests, 5);
        assert.equal(image_requests.length, 25);
        assert(image_requests.includes(redirected_image));
        assert((await readFile(join(root, 'backup.tar'))).length > 0);
        const session = await open_http_session(signal, send);
        const response = await session.request.get('https://tieba.baidu.com/example.png', {});
        assert.equal(response.ok(), true);
        await response.dispose();
        await session.close();
    } finally {
        if (previous === undefined) { delete process.env.TIEBA_COOKIE; } else { process.env.TIEBA_COOKIE = previous; }
    }
});

test('session only accepts a valid TIEBA_COOKIE environment variable', async () => {
    const { load_cookie } = await import('../src/service/session');
    const previous = process.env.TIEBA_COOKIE;
    try {
        delete process.env.TIEBA_COOKIE;
        await assert.rejects(load_cookie(), /未设置 TIEBA_COOKIE/);
        process.env.TIEBA_COOKIE = 'BDUSS=synthetic; BAIDUID=synthetic-id';
        assert.equal(await load_cookie(), process.env.TIEBA_COOKIE);
        for (const value of ['', 'BAIDUID=only', 'BDUSS=', 'BDUSS=value\nInjected=header', 'BDUSS=中文']) {
            process.env.TIEBA_COOKIE = value;
            await assert.rejects(load_cookie(), /Cookie 无效/);
        }
    } finally {
        if (previous === undefined) { delete process.env.TIEBA_COOKIE; } else { process.env.TIEBA_COOKIE = previous; }
    }
});

test('native transport passes cancellation, refuses automatic redirects and sanitizes network failures', async () => {
    const { open_http_session } = await import('../src/service/transport');
    const previous = process.env.TIEBA_COOKIE;
    process.env.TIEBA_COOKIE = 'BDUSS=synthetic-secret';
    const controller = new AbortController();
    try {
        const session = await open_http_session(controller.signal, async (_url, options) => {
            assert.equal(options?.redirect, 'manual');
            options?.signal?.throwIfAborted();
            throw new Error('Cookie: BDUSS=synthetic-secret', { cause: { code: 'ENOTFOUND' } });
        });
        await assert.rejects(session.request.post('https://tieba.baidu.com/c/f/pb/page_pc', {}), error => {
            assert.match(String(error), /DNS 解析失败/);
            assert(!String(error).includes('synthetic-secret'));
            return true;
        });
        controller.abort(new Error('cancelled'));
        await assert.rejects(session.request.get('https://tieba.baidu.com/image', {}), /cancelled/);
        await session.close();
    } finally {
        if (previous === undefined) { delete process.env.TIEBA_COOKIE; } else { process.env.TIEBA_COOKIE = previous; }
    }
});

test('ordinary API images preserve line boundaries without changing explicit breaks or inline emoji', () => {
    const picture = { type: 3, origin_src: 'https://imgsrc.baidu.com/a.jpg', bsize: '10,20' };
    const text = (text: string) => ({ type: 0, text });
    const image = render_api_content([picture]);
    assert.equal(render_api_content([text('before'), picture, text('after')]), `before<br>${image}<br>after`);
    assert.equal(render_api_content([text('before\n'), picture, text('\nafter')]), `before<br>${image}<br>after`);
    assert.equal(render_api_content([text('before\n\n'), picture, text('\n\nafter')]), `before<br><br>${image}<br><br>after`);
    assert.equal(render_api_content([picture, text(''), picture]), `${image}<br>${image}`);
    const emoji = { type: 2, text: 'image_emoticon1' };
    assert.equal(render_api_content([text('before'), emoji, text('after')]), `before${render_api_content([emoji])}after`);
});

test('recorded image paragraphs match baseline line boundaries and preserve full author names', async () => {
    const result = await collect_api(baseline.id, replay().request, progress, signal);
    const layout = (html: string) => html.replace(/<img\b[^>]*>/g, '[image]').replace(/<a\b[^>]*>(.*?)<\/a>/g, '$1');
    for (const index of [2, 8, 9, 10, 12, 14, 22, 26]) {
        const actual = result.floors.find(floor => floor.index === index);
        const expected = baseline.floor_list.find(floor => floor.index === index);
        assert(actual && expected);
        assert.equal(layout(actual.comment.content), layout(expected.comment.content), `Floor ${index} line breaks`);
    }
    assert.equal(result.floors.find(floor => floor.index === 20)?.comment.author, '化妆师♤º');
    assert.equal(result.floors.find(floor => floor.index === 26)?.comment.author, '叫我Cc就好🌱');
});

test('API reply count excludes the opening post just like the website, including empty threads', async () => {
    for (const [count, expected] of [[68, 67], [1, 0], [0, 0]]) {
        const records = structuredClone(fixtures);
        (records[0].response.thread as Record<string, unknown>).reply_num = count;
        const result = await collect_api(baseline.id, replay(records).request, progress, signal);
        assert.equal(result.metadata.comment_cnt, expected);
    }
});

test('main floors and nested replies both prefer display names and fall back to account names', async () => {
    for (const display of ['统一昵称🌱', '', undefined]) {
        const records = structuredClone(fixtures);
        const replace_names = (value: unknown): void => {
            if (!value || typeof value !== 'object') { return; }
            const record = value as Record<string, unknown>;
            if (typeof record.portrait === 'string' && record.id !== undefined) {
                record.name = 'account_name';
                record.name_show = display;
            }
            for (const item of Object.values(record)) { replace_names(item); }
        };
        replace_names(records);
        const result = await collect_api(baseline.id, replay(records).request, progress, signal);
        const comments = result.floors.flatMap(floor => [floor.comment, ...(floor.sub_comment_list ?? [])]);
        assert.equal(comments.length, 64);
        assert(comments.every(comment => comment.author === (display || 'account_name')));
    }
});

test('deleted and hidden post failures survive reload and stay distinct from generic failures in public queries', async t => {
    const { create_app } = await import('../src/service/http');
    const root = await temp_directory(t, 'tieba-unavailable-');
    const cases = JSON.parse(await readFile('tests/regression/api-unavailable-posts.json', 'utf8'));
    const deleted_id = cases.deleted.thread_id, hidden_id = cases.hidden.thread_id;
    let requests = 0;
    const context: HttpClient = { get: async () => { throw new Error('Unexpected GET'); }, post: async (_url, { form }) => {
        requests++;
        const record = [cases.deleted, cases.hidden].find(item => String(item.thread_id) === form?.kz);
        assert(record);
        return { status: () => 200, text: async () => JSON.stringify(record.response),
            dispose: async () => undefined } as HttpResponse;
    } };
    let queue = create_test_queue(root, async job => {
        await create_api_request(context, job.url, new RequestPacer(0), signal)('/c/f/pb/page_pc', { kz: String(job.post_id) });
        throw new Error('Expected unavailable post');
    });
    await queue.initialize();
    const deleted = await queue.submit(String(deleted_id));
    const hidden = await queue.submit(String(hidden_id));
    await Promise.all([wait_for_job(deleted), wait_for_job(hidden)]);
    await queue.close();
    assert.equal(requests, 2);
    // Some responses encode the same code as a string.
    cases.hidden.response.error_code = String(cases.hidden.response.error_code);
    const request = create_api_request(context, hidden.url, new RequestPacer(0), signal);
    await assert.rejects(request('/c/f/pb/page_pc', { kz: String(hidden_id) }), { failure_reason: 'post_hidden' });
    let advance: ((value: Progress) => Promise<void>) | undefined;
    let release_other!: () => void, release_retry!: () => void;
    const hold_other = new Promise<void>(resolve => { release_other = resolve; });
    const hold_retry = new Promise<void>(resolve => { release_retry = resolve; });
    queue = create_test_queue(root, async (job, _directory, progress) => {
        if (job.post_id === deleted_id) {
            advance = progress;
            await hold_retry;
        } else { await hold_other; }
        throw new Error('private transport diagnostics');
    });
    await queue.initialize();
    const server = create_app(queue);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert(address && typeof address !== 'string');
    try {
        const origin = `http://127.0.0.1:${address.port}/api/v1`;
        const post = async (id: number): Promise<PostBackups> => (await fetch(origin + '/posts/' + id)).json();
        for (const [job, reason] of [[deleted, 'post_deleted'], [hidden, 'post_hidden']] as const) {
            const previous = await post(job.post_id);
            assert.equal(previous.last_attempt_failed, true);
            assert.equal(previous.failure_reason, reason);
            assert.equal(previous.active_job, undefined);
            assert.deepEqual(previous.backups, []);
            assert(!JSON.stringify(previous).includes('error_code'));
            const failed = await (await fetch(origin + '/jobs/' + job.id)).json();
            assert.equal(failed.status, 'failed');
            assert.equal(failed.failure_reason, reason);
        }
        const other = await queue.submit('5678');
        await wait_until(() => other.status === 'running', 'another post to occupy the worker');
        const submission = await fetch(`${origin}/posts/${deleted_id}/jobs`, { method: 'POST' });
        assert.equal(submission.status, 202);
        const queued = await submission.json();
        assert.equal(queued.status, 'queued');
        assert.deepEqual(await (await fetch(origin + '/jobs/' + queued.id)).json(), queued);
        const waiting = await post(deleted_id);
        assert.deepEqual(waiting.active_job, queued);
        assert.equal(waiting.last_attempt_failed, false);
        assert.equal(waiting.failure_reason, undefined);
        release_other();
        await wait_for_job(other);
        const data = await post(5678);
        assert.equal(data.last_attempt_failed, true);
        assert.equal(data.failure_reason, undefined);
        assert(!JSON.stringify(data).includes('private'));
        await wait_until(() => Boolean(advance), 'the retry to start');
        assert(advance);
        const checking = await post(deleted_id);
        assert.equal(checking.active_job?.status, 'running');
        assert.equal(checking.last_attempt_failed, false, 'The running retry supersedes the previous failure');
        assert.equal(checking.failure_reason, undefined);
        await advance({ stage: '采集贴子', collection: { pages: { current: 1, total: 2, complete: false } } });
        const collecting = await (await fetch(origin + '/jobs/' + queued.id)).json();
        assert(!('backups' in collecting));
        assert.equal(collecting.failure_reason, undefined);
        assert.equal(collecting.progress.current, 1);
    } finally {
        release_other();
        release_retry();
        await queue.close();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
});

test('fold summary does not hide content errors and the exact floor is persisted in failure logs', async t => {
    const records = structuredClone(fixtures);
    records[0].response.has_fold_comment = 1;
    const folded = (records[1].response.post_list as Record<string, unknown>[])[0];
    folded.is_fold = 2;
    folded.content = [{ type: 99 }];
    const { request, calls } = replay(records);
    const root = await temp_directory(t, 'tieba-fold-log-');
    const queue = create_test_queue(root, async () => {
        await collect_api(baseline.id, request, progress, signal);
        throw new Error('A folded floor must not produce a successful backup');
    });
    try {
        await queue.initialize();
        const job = await queue.submit(String(baseline.id));
        await wait_for_job(job);
        assert.equal(job.status, 'failed');
        assert.equal(calls.length, 2, 'Continue past the summary but stop immediately at the folded floor');
        await queue.close();
        for (const path of [join(root, 'service.log'), join(root, job.id, 'job.log')]) {
            const rows = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
            const failed = rows.find(row => row.event === 'failed');
            assert(failed);
            assert(failed.detail.message.includes(`第 ${folded.floor} 楼`));
            assert(failed.detail.message.includes(`post_id=${folded.id}`));
            assert(failed.detail.message.includes('type=99'));
        }
        const saved = JSON.parse(await readFile(join(root, job.id, 'job.json'), 'utf8'));
        assert.equal(saved.error, job.error);
    } finally { await queue.close(); }
});

test('unlocated fold summary is logged once and the full worker completes nested replies, images and archive', async t => {
    const records = structuredClone(fixtures);
    for (const record of records.filter(r => r.path === '/c/f/pb/page_pc')) {
        record.response.has_fold_comment = 1;
        record.response.fold_comment_num = 1;
    }
    const { request, calls } = replay(records);
    const context = {
        close: async () => undefined,
        request: { get: empty_gallery_get, post: async (url: string, options: { form: Record<string, string> }) => {
            const data = await request(new URL(url).pathname as Parameters<ApiRequest>[0], options.form);
            return { status: () => 200, text: async () => JSON.stringify({ error_code: 0, data }), dispose: async () => undefined };
        } },
    } as unknown as HttpSession;
    const root = await temp_directory(t, 'tieba-fold-summary-');
    const queue = create_test_queue(root, create_runner(async function* () { yield Buffer.from('image'); },
        new RequestPacer(0), new RequestPacer(0), async () => context));
    await queue.initialize();
    try {
        const job = await queue.submit(String(baseline.id));
        await wait_for_job(job);
        assert.equal(job.status, 'complete', job.error || 'Job did not complete');
        await queue.close();
        assert.equal(calls.length, 5, 'Continue all nested pages without extra requests');
        const post = JSON.parse(await readFile(join(root, job.id, 'post.json'), 'utf8')) as Post;
        assert.deepEqual(post.floor_list.map(f => f.index), baseline.floor_list.map(f => f.index));
        assert.deepEqual(post.floor_list.map(f => f.sub_comment_list?.length || 0), baseline.floor_list.map(f => f.sub_comment_list?.length || 0));
        assert((await readFile(join(root, job.id, 'backup.tar'))).length > 0);
        assert((await readFile(join(root, job.id, 'backup.tar.http.gzip'))).length > 0);
        for (const path of [join(root, 'service.log'), join(root, job.id, 'job.log')]) {
            const rows = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
            const logs = rows.filter(row => row.event === 'api_fold_summary_unresolved');
            assert.equal(logs.length, 1);
            assert.equal(logs[0].level, 'warn');
            assert.equal(logs[0].job_id, job.id);
            assert.deepEqual(logs[0].detail, { thread_id: baseline.id, page_count: 2, floor_count: 28, fold_comment_num: 1,
                message: '接口标记存在折叠内容，但遍历楼层后未返回具体折叠楼层，继续备份已返回内容' });
        }
    } finally { await queue.close(); }
});

test('unlocated fold logging does not apply to resolved summaries or hide pagination, content and visibility failures', async () => {
    for (const scenario of ['normal', 'folded', 'pagination', 'content', 'partial']) {
        const records = structuredClone(fixtures);
        const logs: unknown[] = [];
        if (scenario !== 'normal') { records[0].response.has_fold_comment = 1; }
        if (scenario === 'folded') { (records[1].response.post_list as Record<string, unknown>[])[0].is_fold = 2; }
        if (scenario === 'pagination') {
            records[1].response.post_list = [];
            (records[1].response.page as Record<string, unknown>).has_more = 1;
        }
        if (scenario === 'content') { (records[0].response.first_floor as Record<string, unknown>).content = [{ type: 99 }]; }
        if (scenario === 'partial') { (records[0].response.thread as Record<string, unknown>).is_partial_visible = 1; }
        const pending = collect_api(baseline.id, replay(records).request, progress, signal, 200, undefined,
            async summary => { logs.push(summary); });
        if (scenario === 'pagination') { await assert.rejects(pending, /还有下一页.*列表为空/); }
        else if (scenario === 'content') { await assert.rejects(pending, /第 1 楼.*type=99/); }
        else if (scenario === 'partial') { await assert.rejects(pending, /部分内容可见/); }
        else { await pending; }
        assert.deepEqual(logs, []);
    }
});

test('content and author failures identify the main floor and the exact nested reply', async () => {
    for (const scenario of ['embedded', 'nested', 'nested_author', 'floor_author']) {
        const records = structuredClone(fixtures);
        const first = records[0].response.first_floor as Record<string, unknown>;
        let floor = first.floor, post = first.id, reply: unknown;
        if (scenario === 'embedded') {
            reply = 123456789;
            first.sub_post_list = { sub_post_list: [{ id: reply, content: [{ type: 99 }] }] };
        } else if (scenario === 'floor_author') {
            first.author_id = 999999999;
        } else {
            const data = records[2].response.data as Record<string, unknown>;
            const nested = (data.post_list as Record<string, unknown>[])[0];
            post = records[2].parameters.post_id;
            floor = 21; reply = nested.id;
            if (scenario === 'nested') { nested.content = [{ type: 99 }]; }
            else { nested.author = { id: -1 }; }
        }
        await assert.rejects(collect_api(baseline.id, replay(records).request, progress, signal), error => {
            assert(error instanceof Error);
            assert(error.message.includes(`第 ${floor} 楼`), error.message);
            assert(error.message.includes(`post_id=${post}`), error.message);
            if (reply !== undefined) { assert(error.message.includes(`reply_id=${reply}`), error.message); }
            assert.equal((error.message.match(/第 \d+ 楼/g) || []).length, 1, 'Do not duplicate location when wrapping nested errors');
            return true;
        });
    }
});


test('folded floors with visible bodies are collected normally, including the observed is_fold=2 link', async () => {
    for (const fold of [1, 2]) {
        const records = structuredClone(fixtures);
        records[0].response.has_fold_comment = 1;
        const post = (records[1].response.post_list as Record<string, unknown>[])[0];
        post.is_fold = fold;
        // Actual body shape observed on thread 3691190214, floor 867. Keep Baidu's masked label.
        post.content = [{ type: 1, text: 'http://vip.ni****8.club/bbs-3683466.htm',
            link: 'https://tieba.baidu.com/mo/q/checkurl?url=http%3A%2F%2Fvip.ni%2A%2A%2A%2A8.club%2Fbbs-3683466.htm&urlrefer=2522340a0fc3b53541865b8751269d52' }];
        const result = await collect_api(baseline.id, replay(records).request, progress, signal);
        const floor = result.floors.find(f => f.index === Number(post.floor));
        assert(floor);
        assert.equal(floor.comment.content, render_api_content(post.content));
        assert.equal(result.floors.length, baseline.floor_list.length);
    }
});

test('empty content uses a bold placeholder, including folded floors, without hiding other parse errors', async () => {
    for (const empty of [undefined, null, [], '']) {
        const records = structuredClone(fixtures);
        const first = records[0].response.first_floor as Record<string, unknown>;
        first.is_fold = 2;
        first.content = empty;
        const locations: unknown[] = [];
        const result = await collect_api(baseline.id, replay(records).request, progress, signal, 200,
            async location => { locations.push(location); });
        assert.equal(result.floors[0].comment.content, '<strong>此处内容暂无法备份</strong>');
        assert.equal(result.notes.length, 1);
        assert.match(result.notes[0], /^第 1 楼: 接口未返回正文/);
        assert.equal(locations.length, 1);
    }
    for (const invalid of [{}, false, 0, 'nonempty', [{ type: 99 }]]) {
        assert.throws(() => render_api_content(invalid));
    }
    assert.equal(render_api_content([{ type: 10, voice_md5: 'omitted' }]), '', 'Intentional voice omission is not missing content');
});

test('empty nested content records precise locations once across embedded and paginated responses', async () => {
    const records = structuredClone(fixtures);
    const first = records[0].response.first_floor as Record<string, unknown>;
    first.sub_post_number = 1;
    first.sub_post_list = { sub_post_list: [{ id: 99999, author_id: first.author_id, time: first.time }] };
    const nested = records[2].response.data as Record<string, unknown>;
    const reply = (nested.post_list as Record<string, unknown>[])[0];
    reply.content = null;
    const parent = (records[1].response.post_list as Record<string, unknown>[]).find(p => Number(p.floor) === 21);
    assert(parent);
    parent.sub_post_list = { sub_post_list: [structuredClone(reply)] };
    const locations: unknown[] = [];
    const result = await collect_api(baseline.id, replay(records).request, progress, signal, 200,
        async location => { locations.push(location); });
    assert.deepEqual(locations, [
        { thread_id: baseline.id, floor: 1, post_id: first.id, reply_id: 99999, reason: 'missing' },
        { thread_id: baseline.id, floor: 21, post_id: parent.id, reply_id: reply.id, reason: 'null' },
    ]);
    assert.equal(result.floors[0].sub_comment_list?.[0].content, '<strong>此处内容暂无法备份</strong>');
    assert.equal(result.floors.find(f => f.index === 21)?.sub_comment_list?.[0].content, '<strong>此处内容暂无法备份</strong>');
    assert.equal(result.notes.length, 2);
});


test('recorded voice reply keeps text in floors and both embedded and paginated nested replies', async () => {
    const { content } = JSON.parse(await readFile('tests/regression/api-voice-reply.json', 'utf8'));
    const voice = content.find((item: { type: number }) => item.type === 10);
    assert.equal(render_api_content(content), '哈喽 你猜我是谁');
    assert.equal(render_api_content([voice]), '');
    assert.equal(render_api_content([{ type: 0, text: '前文\n' }, voice, { type: 0, text: '<后文>' }]), '前文<br>&lt;后文&gt;');
    assert.throws(() => render_api_content([...content, { type: 99 }]), /type=99/);

    const records = structuredClone(fixtures);
    const first = records[0].response.first_floor as Record<string, unknown>;
    first.content = content;
    first.sub_post_number = 1;
    first.sub_post_list = { sub_post_list: [{ id: 84450477636, author_id: first.author_id, time: first.time, content }] };
    const nested = records[2].response.data as Record<string, unknown>;
    (nested.post_list as Record<string, unknown>[])[0].content = content;
    const result = await collect_api(baseline.id, replay(records).request, progress, signal);
    assert.equal(result.floors[0].comment.content, '哈喽 你猜我是谁');
    assert.equal(result.floors[0].sub_comment_list?.[0].content, '哈喽 你猜我是谁');
    assert.equal(result.floors.find(f => f.index === 21)?.sub_comment_list?.[0].content, '哈喽 你猜我是谁');
});

test('floor, embedded reply and paginated reply content are rendered once on receipt', async () => {
    const records = structuredClone(fixtures);
    let reads = 0;
    const content = [{ type: 0, get text() { reads++; return 'recorded body'; } }];
    const floor = records[0].response.first_floor as Record<string, unknown>;
    floor.content = content;
    floor.sub_post_number = 1;
    floor.sub_post_list = { sub_post_list: [{ id: 99999, author_id: floor.author_id, time: floor.time, content }] };
    const nested = records[2].response.data as Record<string, unknown>;
    (nested.post_list as Record<string, unknown>[])[0].content = content;
    const result = await collect_api(baseline.id, replay(records).request, progress, signal);
    assert.equal(reads, 3);
    assert.equal(result.floors[0].comment.content, 'recorded body');
    assert.equal(result.floors[0].sub_comment_list?.[0].content, 'recorded body');
    assert.equal(result.floors.find(f => f.index === 21)?.sub_comment_list?.[0].content, 'recorded body');
});

test('obsolete Flash players are ignored without losing adjacent text or accepting other media', async () => {
    const player = { type: 5, text: 'http://box.baidu.com/widget/flash/bdspacesong.swf?from=tieba&url=&name=&artist=&song_id=2342867&extra=&autoPlay=false&loop=true' };
    const content = [{ type: 0, text: '水墨丹青 - 李玉刚\n' }, player, { type: 0, text: '下一段' }];
    assert.equal(render_api_content(content), '水墨丹青 - 李玉刚<br>下一段');
    assert.equal(render_api_content([player]), '');
    assert.equal(render_api_content([content[0], { ...player, text: player.text.slice('http:'.length) }, content[2]]),
        '水墨丹青 - 李玉刚<br>下一段');
    for (const text of ['https://example.com/movie.mp4', 'javascript:alert(1)', 'https://example.com/movie.swf.html', '//example.com/movie.mp4?file=.swf']) {
        assert.throws(() => render_api_content([{ type: 5, text }]), /type=5/);
    }
    const records = structuredClone(fixtures);
    (records[0].response.first_floor as Record<string, unknown>).content = content;
    const result = await collect_api(baseline.id, replay(records).request, progress, signal);
    assert.equal(result.floors[0].comment.content, '水墨丹青 - 李玉刚<br>下一段');
});

test('image body interruptions retry through the image pacer, stop after three retries, and preserve cancellation', async t => {
    const { open_http_session } = await import('../src/service/transport');
    const previous = process.env.TIEBA_COOKIE;
    process.env.TIEBA_COOKIE = 'BDUSS=synthetic-secret';
    try {
        for (const scenario of ['recover', 'exhaust', 'http404', 'cancel']) {
            const response = structuredClone(fixtures[0].response);
            Object.assign(response.page as object, { has_more: 0, total_page: 1 });
            Object.assign(response.first_floor as object, { content: [{ type: 0, text: 'test' }],
                sub_post_number: 0, sub_post_list: { sub_post_list: [] } });
            response.post_list = [];
            const controller = new AbortController();
            const starts: number[] = [];
            const logs: { event: string; detail: unknown }[] = [];
            let now = 0;
            const image_pacer = new RequestPacer(100, () => now, async ms => {
                now += ms;
                if (scenario === 'cancel') { controller.abort(new Error('test cancellation')); }
            });
            const send: typeof fetch = async (url, options) => {
                if (new URL(String(url)).pathname === '/photo/bw/picture/guide') { return Response.json(empty_guide); }
                if (new URL(String(url)).hostname === 'tieba.baidu.com') { return Response.json(response); }
                assert.equal(new Headers(options?.headers).get('cookie'), null);
                starts.push(now);
                if (scenario === 'http404') { return new Response('', { status: 404 }); }
                if (scenario === 'recover' && starts.length === 4) {
                    return new Response('complete-image-bytes', { headers: { 'content-type': 'image/jpeg' } });
                }
                if (starts.length === 2) {
                    throw new TypeError('Cookie: synthetic-secret', { cause: { code: 'ECONNRESET' } });
                }
                let first = true;
                const body = new ReadableStream<Uint8Array>({ async pull(stream) {
                    if (first) {
                        first = false;
                        stream.enqueue(new TextEncoder().encode('truncated-image-bytes'));
                        return;
                    }
                    // Let bytes reach the file before the connection fails; retries must truncate it.
                    await new Promise(resolve => setTimeout(resolve, 10));
                    stream.error(new TypeError('terminated Cookie: synthetic-secret', { cause: { code: 'UND_ERR_SOCKET' } }));
                } });
                return new Response(body, { headers: { 'content-type': 'image/jpeg' } });
            };
            const root = await temp_directory(t, 'tieba-image-retry-');
            const job = { id: 'image-retry', post_id: baseline.id, url: `https://tieba.baidu.com/p/${baseline.id}`,
                status: 'running' as const, created_at: '', updated_at: '', progress: { stage: '' } };
            const runner = create_runner(undefined, new RequestPacer(0), image_pacer,
                signal => open_http_session(signal, send));
            const pending = runner(job, root, progress, controller.signal, async (_level, event, detail) => { logs.push({ event, detail }); });
            if (scenario === 'recover') {
                await pending;
                const archive = await readFile(join(root, 'backup.tar'));
                assert(archive.includes(Buffer.from('complete-image-bytes')));
                assert(!archive.includes(Buffer.from('truncated-image-bytes')));
            } else {
                await assert.rejects(pending, error => {
                    assert(error instanceof Error);
                    assert.match(error.message, scenario === 'http404' ? /HTTP 404/ : scenario === 'cancel'
                        ? /test cancellation/ : /第 1 楼.*HTTP 响应体读取失败.*连接被对端关闭/);
                    assert(!JSON.stringify(error, Object.getOwnPropertyNames(error)).includes('synthetic-secret'));
                    return true;
                });
            }
            assert.deepEqual(starts, ['recover', 'exhaust'].includes(scenario) ? [0, 100, 200, 300] : [0]);
            assert.equal(logs.filter(row => row.event === 'image_retry').length,
                scenario === 'http404' ? 0 : scenario === 'cancel' ? 1 : 3);
            assert(!JSON.stringify(logs).includes('synthetic-secret'));
            const remaining = await readdir(root);
            assert(!remaining.includes('images.tmp'));
            assert(!remaining.includes('backup.tar.tmp'));
            assert.equal(remaining.includes('backup.tar'), scenario === 'recover');
        }
    } finally {
        if (previous === undefined) { delete process.env.TIEBA_COOKIE; } else { process.env.TIEBA_COOKIE = previous; }
    }
});

test('worker waits for concurrent writes and cleans image files on download failure or packaging cancellation', async t => {
    for (const scenario of ['failure', 'cancel_pack']) {
        const response = structuredClone(fixtures[0].response);
        Object.assign(response.page as object, { has_more: 0, total_page: 1 });
        Object.assign(response.first_floor as object, { content: [{ type: 2, text: 'image_emoticon1', c: '微笑' }],
            sub_post_number: 0, sub_post_list: { sub_post_list: [] } });
        response.post_list = [];
        const context = {
            close: async () => undefined,
            request: { get: empty_gallery_get, post: async () => ({ status: () => 200, text: async () => JSON.stringify(response), dispose: async () => undefined }) },
        } as unknown as HttpSession;
        const root = await temp_directory(t, 'tieba-image-cleanup-');
        const controller = new AbortController();
        let started = 0, active = 0;
        const runner = create_runner(async function* () {
            const index = started++;
            active++;
            try {
                yield Buffer.from('partial');
                await new Promise(resolve => setTimeout(resolve, index ? 20 : 5));
                if (scenario === 'failure' && !index) { throw new Error('image failed'); }
                yield Buffer.from('complete');
            } finally { active--; }
        }, new RequestPacer(0), new RequestPacer(0), async () => context);
        const job = { id: 'cleanup', post_id: baseline.id, url: `https://tieba.baidu.com/p/${baseline.id}`,
            status: 'running' as const, created_at: '', updated_at: '', progress: { stage: '' } };
        await assert.rejects(runner(job, root, async value => {
            if (value.stage === '打包文件') { controller.abort(new Error('cancel packing')); }
        }, controller.signal), scenario === 'failure' ? /image failed/ : /cancel packing/);
        assert.equal(started, 2, 'Avatar and emoji must both have started writing');
        assert.equal(active, 0, 'Cleanup must wait for in-flight downloads');
        const remaining = await readdir(root);
        if (scenario === 'failure') {
            assert.equal(JSON.parse(await readFile(join(root, 'post.json'), 'utf8')).id, baseline.id);
        }
        assert(!remaining.includes('images.tmp'));
        assert(!remaining.includes('backup.tar.tmp'));
        assert(!remaining.includes('backup.tar'));
    }
});

test('recorded promoted answer restores floor 3 without changing its content or renumbering gaps', async () => {
    const fixture = JSON.parse(await readFile('tests/regression/api-top-answer.json', 'utf8'));
    const records = structuredClone(fixtures);
    const posts = records[0].response.post_list as Record<string, unknown>[];
    const index = posts.findIndex(p => Number(p.floor) === 3);
    assert(index >= 0);
    const original = posts.splice(index, 1)[0];
    posts.unshift({ ...original, ...fixture.pinned, author_id: original.author_id });
    records.push({ path: '/c/f/pb/floor', parameters: { tid: String(baseline.id), pid: String(fixture.pinned.id), pn: '1', rn: '30' },
        response: { ...fixture.detail, thread: { id: baseline.id } } });
    const { request, calls } = replay(records);
    const result = await collect_api(baseline.id, request, progress, signal);
    assert.deepEqual(result.floors.map(f => f.index), baseline.floor_list.map(f => f.index));
    assert.equal(result.floors.find(f => f.index === 3)?.comment.content, render_api_content(fixture.pinned.content));
    assert.equal(calls.filter(call => call.includes('/c/f/pb/floor')).length, 1);
});

test('promoted answer on a later page is collected once with all nested replies and the original cursor', async () => {
    const records = structuredClone(fixtures);
    const first = records[0].response.post_list as Record<string, unknown>[];
    const second = records[1].response.post_list as Record<string, unknown>[];
    const original = second.find(p => Number(p.floor) === 21);
    assert(original);
    const pinned = { ...structuredClone(original), floor: 0, stamp_info: { type: 'top_answer' } };
    first.unshift(pinned);
    second.unshift(structuredClone(pinned));
    records.push({ path: '/c/f/pb/floor', parameters: { tid: String(baseline.id), pid: String(original.id) },
        response: { thread: { id: baseline.id }, post: { id: original.id, floor: original.floor } } });
    const { request, calls } = replay(records);
    const result = await collect_api(baseline.id, request, progress, signal);
    assert.deepEqual(result.floors.map(f => f.index), baseline.floor_list.map(f => f.index));
    assert.equal(result.floors.find(f => f.index === 21)?.sub_comment_list?.length, 18);
    assert.equal(calls.filter(call => call.includes('/c/f/pb/floor')).length, 1);
});

test('promoted answer recovery rejects mismatched IDs, invalid or conflicting floors and unmarked zero floors', async () => {
    for (const scenario of ['thread', 'post', 'zero', 'missing', 'collision', 'unmarked']) {
        const records = structuredClone(fixtures);
        const posts = records[0].response.post_list as Record<string, unknown>[];
        const original = posts.splice(1, 1)[0];
        posts.unshift({ ...original, floor: 0, ...(scenario === 'unmarked' ? {} : { stamp_info: { type: 'top_answer' } }) });
        const detail: Record<string, unknown> = { id: scenario === 'post' ? 1 : original.id,
            floor: scenario === 'zero' ? 0 : scenario === 'collision' ? posts[1].floor : original.floor };
        if (scenario === 'missing') { delete detail.floor; }
        records.push({ path: '/c/f/pb/floor', parameters: { tid: String(baseline.id), pid: String(original.id) },
            response: { thread: { id: scenario === 'thread' ? 1 : baseline.id }, post: detail } });
        const { request, calls } = replay(records);
        await assert.rejects(collect_api(baseline.id, request, progress, signal), /ID 不匹配|floor.*安全整数|相同的原始楼层编号/);
        if (scenario === 'unmarked') { assert.equal(calls.length, 1); }
    }
});

function guide_item(slot: number, post_id = 91) {
    const id = slot.toString(16).padStart(40, '0');
    return { post_id, img: { original: { id, waterurl: `https://tiebapic.baidu.com/forum/pic/item/${id}.jpg?tbpicau=signed&v=1`, width: 30, height: 40 } } };
}

test('gallery guide sorts numeric slots, follows overlapping cursors, and matches photos within their floor', async () => {
    const visible = guide_item(2);
    const url = `https://imgsrc.baidu.com/forum/pic/item/${visible.img.original.id}.png?original=1`;
    const floors = new Map([[91, { floor: 7, image_urls: [url] }]]);
    const window = (start: number, end: number) => Object.fromEntries(Array.from({ length: end - start + 1 }, (_, i) => {
        const slot = start + i;
        return [`#${slot}`, guide_item(slot, slot === 1 ? 92 : 91)];
    }).sort(([a], [b]) => String(a).localeCompare(String(b))));
    const calls: Record<string, string>[] = [];
    const { gallery, notes } = await collect_gallery(123, '游戏王罪', floors, async parameters => {
        calls.push(parameters);
        return { no: 0, data: { pic_amount: 34, pic_list: parameters.pic_id ? window(15, 34) : window(1, 30) } };
    }, signal);
    assert.deepEqual(calls, [{ kw: '游戏王罪', tid: '123', see_lz: '0', from_page: '0', alt: 'jview', next: '50', prev: '0' },
        { ...calls[0], pic_id: guide_item(30).img.original.id }]);
    assert.equal(gallery.length, 34);
    assert.deepEqual(notes, []);
    assert.deepEqual(gallery[0], { source_url: guide_item(1).img.original.waterurl, width: 30, height: 40, visible: false });
    assert.deepEqual(gallery[1], { source_url: url, visible: true, floor: 7, width: 30, height: 40 });
    assert.deepEqual(gallery[9], { source_url: guide_item(10).img.original.waterurl, visible: false, pending_floor: 7, width: 30, height: 40 });
    for (const cap of [1, 10]) {
        let count = 0;
        const partial = await collect_gallery(1, '吧', floors, async () => {
            count++;
            return { no: 0, data: { pic_amount: 34, pic_list: window(1, 30) } };
        }, signal, cap);
        assert.equal(count, Math.min(cap, 2));
        assert.equal(partial.gallery.length, 30);
        assert.match(partial.notes.join(''), /30 \/ 34/);
    }
    for (const pic_list of [{}, []]) {
        assert.deepEqual(await collect_gallery(1, '吧', floors, async () => ({ no: 0, data: { pic_amount: 0, pic_list } }), signal),
            { gallery: [], notes: [] });
    }
    const aborted = new AbortController();
    await assert.rejects(collect_gallery(1, '吧', floors, async () => { aborted.abort(); return empty_guide; }, aborted.signal), { name: 'AbortError' });
});

test('external images keep their main-floor position without replacing other guide slides or downloading duplicates', async () => {
    const external = guide_item(2);
    const url = 'https://example.org/' + external.img.original.id + '.png';
    const untrusted = guide_item(4);
    untrusted.img.original.waterurl = 'https://example.org/other.jpg';
    const floors = new Map([[91, { floor: 7, image_urls: [url] }], [92, { floor: 8, image_urls: [] }]]);
    const pic_list = { '#1': guide_item(1, 90), '#2': external, '#3': guide_item(3, 92), '#4': untrusted };
    const { gallery, notes } = await collect_gallery(1, '吧', floors, async () => ({ no: 0, data: { pic_amount: 4, pic_list } }), signal);
    assert.deepEqual(notes, []);
    const content = render_api_content([{ type: 3, origin_src: url, bsize: '100,80' }]);
    const post = finalize_post(baseline, [{ index: 7, comment: { author: '甲', date: '', content } }], undefined, gallery);
    assert.deepEqual(Object.keys(post.image_map ?? {}), [guide_item(1).img.original.waterurl, guide_item(3).img.original.waterurl]);
    assert.deepEqual(post.gallery?.map(item => item.external_url ?? item.image), ['image_1.jpg', url, 'image_2.jpg']);
});

test('gallery request retries anonymous paced GETs and decodes GB18030 and explicit UTF-8', async () => {
    const { open_http_session } = await import('../src/service/transport');
    const previous = process.env.TIEBA_COOKIE;
    process.env.TIEBA_COOKIE = 'BDUSS=fixture';
    try {
        const ref = 'https://tieba.baidu.com/p/123';
        let calls = 0;
        const client = await open_http_session(signal, async (input, init) => {
            const url = new URL(String(input));
            assert.equal(url.pathname, '/photo/bw/picture/guide');
            assert.equal(url.searchParams.get('kw'), '中文');
            assert.equal(init?.method, 'GET');
            const headers = new Headers(init?.headers);
            assert.equal(headers.get('cookie'), null);
            assert.equal(headers.get('referer'), ref);
            assert.equal(headers.get('x-requested-with'), 'XMLHttpRequest');
            calls++;
            if (calls === 1) { return new Response('', { status: 503 }); }
            if (calls === 2) { return new Response(Buffer.concat([Buffer.from('{"label":"'), Buffer.from('d6d0cec4', 'hex'), Buffer.from('"}')])); }
            return new Response('{"label":"中文"}', { headers: { 'content-type': 'application/json; charset=UTF-8' } });
        });
        try {
            const request = create_gallery_request(client.request, ref, new RequestPacer(0), signal);
            for (let i = 0; i < 2; i++) { assert.deepEqual(await request({ kw: '中文' }), { label: '中文' }); }
            assert.equal(calls, 3);
        } finally { await client.close(); }
    } finally {
        if (previous === undefined) { delete process.env.TIEBA_COOKIE; } else { process.env.TIEBA_COOKIE = previous; }
    }
});

test('worker recovers slide originals, classifies only matching floor bytes and skips supplemental failures', async t => {
    const { open_http_session } = await import('../src/service/transport');
    const previous = process.env.TIEBA_COOKIE;
    process.env.TIEBA_COOKIE = 'BDUSS=fixture';
    t.after(() => { if (previous === undefined) { delete process.env.TIEBA_COOKIE; } else { process.env.TIEBA_COOKIE = previous; } });
    const response = structuredClone(fixtures[0].response);
    Object.assign(response.page as object, { has_more: 0, total_page: 1 });
    response.post_list = [];
    const first = response.first_floor as Record<string, unknown>;
    const pid = Number(first.id);
    const items = [guide_item(1, pid + 1), guide_item(2, pid), guide_item(3, pid), guide_item(4, pid), guide_item(5, pid + 1)];
    const urls = items.map(item => item.img.original.waterurl);
    const visible = urls[1].replace('tiebapic.baidu.com', 'imgsrc.baidu.com');
    Object.assign(first, { content: [{ type: 3, origin_src: visible, bsize: '30,40' }], sub_post_number: 0, sub_post_list: { sub_post_list: [] } });
    const guide = { no: 0, data: { pic_amount: 5, pic_list: Object.fromEntries(items.map((item, i) => ['#' + (i + 1), item])) } };
    const job = { id: 'gallery', post_id: baseline.id, url: 'https://tieba.baidu.com/p/' + baseline.id,
        status: 'running' as const, created_at: '', updated_at: '', progress: { stage: '' } };
    for (const mode of ['gallery', 'guide-error', 'all-skipped', 'floor-error']) {
        const root = await temp_directory(t, 'tieba-gallery-');
        const calls: string[] = [];
        const events: string[] = [];
        const runner = create_runner(undefined, new RequestPacer(0), new RequestPacer(0), sig => open_http_session(sig, async (input, init) => {
            const url = String(input);
            if (init?.method === 'POST') { return Response.json(response); }
            if (new URL(url).pathname === '/photo/bw/picture/guide') {
                if (mode === 'guide-error') { return new Response('', { status: 403 }); }
                if (mode === 'all-skipped') { return Response.json({ no: 0, data: { pic_amount: 1, pic_list: { '#1': items[4] } } }); }
                return Response.json(guide);
            }
            calls.push(url);
            if (url === urls[4] || (mode === 'floor-error' && url === visible)) { return new Response('', { status: 404 }); }
            if (url === urls[0] && calls.filter(u => u === url).length <= 3) { throw new TypeError('transient'); }
            return new Response(url === urls[2] ? visible : url, { headers: { 'content-type': 'image/jpeg' } });
        }));
        const run = runner(job, root, progress, signal, async (_level, event) => { events.push(event); });
        if (mode === 'floor-error') { await assert.rejects(run, /第 1 楼.*HTTP 404/); continue; }
        await run;
        const files = await read_tar_entries(join(root, 'backup.tar'));
        const post = JSON.parse(files.get('post.json')?.toString() ?? '') as ExportedPost;
        const notes = JSON.parse(files.get('report.json')?.toString() ?? '').notes as string[];
        assert.deepEqual(post.floor_list.map(f => f.index), [1]);
        assert.equal(post.floor_list[0].comment.content, '<img class="BDE_Image" src="./images/image_1.jpg" width="30" height="40">');
        if (mode === 'guide-error') {
            assert.equal(post.gallery, undefined);
            assert(events.includes('gallery_collection_failed'));
            assert.match(notes.join(''), /图册采集失败.*403/);
            continue;
        }
        if (mode === 'all-skipped') {
            assert(!Object.hasOwn(post, 'gallery'));
            assert(!Object.hasOwn(post.image_map ?? {}, urls[4]));
            assert(events.includes('gallery_image_skipped'));
            continue;
        }
        assert(post.gallery && post.image_map);
        assert.deepEqual(post.gallery.map(item => [item.visible, item.floor]), [[false, undefined], [true, 1], [true, 1], [false, undefined]]);
        assert.equal(calls.filter(u => u === visible).length, 1);
        assert(!calls.includes(urls[1]));
        assert.equal(calls.filter(u => u === urls[0]).length, 4);
        assert.equal(post.gallery[1].image, post.gallery[2].image);
        assert.equal(post.gallery[1].image, post.image_map[visible]);
        assert.equal(post.image_map[urls[4]], undefined);
        assert.equal(files.get('images/' + post.gallery[0].image)?.toString(), urls[0]);
        assert(files.get('viewer.html')?.includes('图册: 4'));
        assert.deepEqual([...files.keys()].filter(n => n.startsWith('images/')), [post.floor_list[0].comment.avatar_url,
            post.gallery[1].image, post.gallery[0].image, post.gallery[3].image].map(n => 'images/' + n));
        assert(events.includes('gallery_image_skipped'));
        assert(notes.some(note => note.includes(urls[4]) && note.includes('404')));
    }
});
