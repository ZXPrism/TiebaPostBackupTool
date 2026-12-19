import { allowed_url } from './resource-url';
import type { CollectedGalleryImage, Comment, Floor, Post } from './types';
import type { CollectionProgress, Progress } from './progress';
import { decode_html, escape_html as escape, reply_prefix } from './html';

export type ApiPath = '/c/f/pb/page_pc' | '/c/f/pb/nestedFloor' | '/c/f/pb/floor';
export type ApiRequest = (path: ApiPath, parameters: Record<string, string>) => Promise<unknown>;
export interface Collection {
    metadata: Omit<Post, 'floor_list' | 'image_map' | 'gallery'>;
    forum_name: string;
    floor_posts: Map<number, { floor: number; image_urls: string[] }>;
    floors: Floor[];
    notes: string[];
}
export interface EmptyContentLocation {
    thread_id: number;
    floor: number;
    post_id: number;
    reply_id?: number;
    reason: 'missing' | 'null' | 'empty_array' | 'empty_string';
}
export interface UnlocatedFoldSummary {
    thread_id: number;
    page_count: number;
    floor_count: number;
    fold_comment_num?: number;
}
type RecordValue = Record<string, unknown>;

function empty_content_reason(value: unknown): EmptyContentLocation['reason'] | undefined {
    if (value === undefined) { return 'missing'; }
    if (value === null) { return 'null'; }
    if (Array.isArray(value) && value.length === 0) { return 'empty_array'; }
    if (value === '') { return 'empty_string'; }
    return undefined;
}

function object(value: unknown, field: string): RecordValue {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new Error(`接口字段 ${field} 应为对象`); }
    return value as RecordValue;
}
function array(value: unknown, field: string): unknown[] {
    if (!Array.isArray(value)) { throw new Error(`接口字段 ${field} 应为数组`); }
    return value;
}
function text(value: unknown, field: string): string {
    if (typeof value !== 'string') { throw new Error(`接口字段 ${field} 应为字符串`); }
    return value;
}
function integer(value: unknown, field: string, minimum = 0): number {
    const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < minimum) {
        throw new Error(`接口字段 ${field} 应为不小于 ${minimum} 的安全整数`);
    }
    return number;
}
function flag(value: unknown, field: string): boolean {
    const number = integer(value, field);
    if (number > 1) { throw new Error(`接口字段 ${field} 应为 0 或 1`); }
    return number === 1;
}
class LocatedContentError extends Error {}

function content_error(error: unknown, floor: unknown, post: unknown, reply?: unknown): Error {
    if (error instanceof LocatedContentError) { return error; }
    const identifier = (value: unknown) => /^(?:[1-9][0-9]*)$/.test(String(value)) ? String(value) : '未知';
    const location = `第 ${identifier(floor)} 楼（post_id=${identifier(post)}${reply === undefined ? '' : `，楼中楼 reply_id=${identifier(reply)}`}）`;
    return new LocatedContentError(`${location}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
}

function at_reply<T>(raw: RecordValue, floor: RecordValue, parse: () => T): T {
    try { return parse(); }
    catch (error) { throw content_error(error, floor.floor, floor.id, raw.id ?? '未知'); }
}

function http_url(value: unknown, field: string): URL {
    const address = text(value, field);
    const url = new URL(address.startsWith('//') ? 'https:' + address : address);
    if (!['https:', 'http:'].includes(url.protocol)) { throw new Error(`接口字段 ${field} 不是 HTTP(S) 地址`); }
    return url;
}
function link(value: unknown, field: string): string {
    return escape(http_url(value, field).href);
}

function original_image(item: RecordValue): string {
    if (item.origin_src !== undefined && item.origin_src !== null && item.origin_src !== '') {
        return link(item.origin_src, 'content.origin_src');
    }
    // Some legacy images omit origin_src but retain it in the mobile proxy URL.
    // Use the supplied original, preserving GIF animation instead of a proxy thumbnail.
    const proxy = http_url(item.big_cdn_src, 'content.big_cdn_src');
    if (proxy.hostname !== 'c.tieba.baidu.com'
        || proxy.pathname !== '/c/p/img' || proxy.port || proxy.username || proxy.password) {
        throw new Error('接口图片缺少 origin_src，且 big_cdn_src 不是已知的贴吧图片代理地址');
    }
    return link(proxy.searchParams.get('src'), 'content.big_cdn_src.src');
}

// Legacy PC GIF keys use a prefix and a two-digit index.
// UeditorEmotion packs: https://tb1.bdstatic.com/tb/_/ueditor_emotion_a903913.js
const legacy_emoticons = [
    { prefix: 'b', count: 62, folder: 'qpx_n' },
    { prefix: 't_00', count: 40, folder: 'tsj' },
    { prefix: 'ali_0', count: 70, folder: 'ali' },
    { prefix: 'llb_0', count: 60, folder: 'luoluobu' },
    { prefix: 'bearchildren_', count: 60, folder: 'bearchildren' },
    { prefix: 'B_00', count: 63, folder: 'bobo' },
    { prefix: 'w_00', count: 53, folder: 'ldw' },
    { prefix: 'zxh_0', count: 50, folder: 'pczxh' },
    { prefix: 'xyj_0', count: 50, folder: 'xyj' },
    { prefix: '10th_0', count: 12, folder: '10th' },
    { prefix: 'yz_0', count: 46, folder: 'shadow' },
    // Thread 2108604282, floor 230: legacy Tieba renders she_008 (喜庆鼓) as jd/sn_0008.gif.
    { prefix: 'she_0', count: 14, folder: 'jd', file_prefix: 'sn_00' },
];

// Ueditor's 痒小贱 pack. The PC API also exposes these GIFs under client
// aliases 51–60; verify the label before replacing the missing client PNG.
const yxj_labels = ['孤独寂寞冷', '光棍吃根油条', '可怜没人爱', '去tmd光棍节', '来捡肥皂啊', '给跪了', '惊呆了', '拿去撸', '哦女神', '楼主好人'];

function emoticon_url(name: string, label: unknown): string {
    const alias = /^image_emoticon(5[1-9]|60)$/.exec(name);
    if (alias) {
        const index = Number(alias[1]) - 50;
        if (yxj_labels[index - 1] === label) {
            return `https://tb2.bdstatic.com/tb/editor/images/yxj/yxj_0${String(index).padStart(2, '0')}.gif`;
        }
    }
    const editor = name.match(/^image_editoricon([1-9]\d?)$/);
    if (editor && Number(editor[1]) <= 50) {
        // Original mobile GIF resources, also used by legacy PC reply HTML.
        // Verified IDs 1–50; newer IDs do not use this resource path.
        return `https://tb2.bdstatic.com/tb/editor/images/wise/smart/${name}.gif`;
    }
    const face = name.match(/^i_f(\d{2})$/);
    if (face && Number(face[1]) >= 1 && Number(face[1]) <= 70) {
        // UeditorEmotion's default pack uses PNG, except IDs 51–70 use GIF
        // through its getEmotionFileName rule (same official source as above).
        const extension = Number(face[1]) >= 51 ? 'gif' : 'png';
        return `https://tb2.bdstatic.com/tb/editor/images/face/${name}.${extension}`;
    }
    for (const { prefix, count, folder, file_prefix = prefix } of legacy_emoticons) {
        if (!name.startsWith(prefix)) { continue; }
        const index = name.slice(prefix.length);
        if (/^\d{2}$/.test(index) && Number(index) >= 1 && Number(index) <= count) {
            return `https://tb2.bdstatic.com/tb/editor/images/${folder}/${file_prefix}${index}.gif`;
        }
    }
    // Tieba defaults an empty key to 呵呵. The legacy client PNGs for 么么哒 and 假装看不见 return 404.
    if (name === '' || name === 'image_emoticon' || name === 'image_emoticon102' || name === 'image_emoticon106') {
        return `https://tb3.bdstatic.com/emoji/${name || 'image_emoticon'}@2x.png`;
    }
    if (/^image_emoticon\d+$/.test(name)) {
        return `https://gsp0.baidu.com/5aAHeD3nKhI2p27j8IqW0jdnxx1xbK/tb/editor/images/client/${name}.png`;
    }
    const shoubai = name.match(/^shoubai_emoji_face_(\d+)$/);
    if (shoubai) {
        const id = Number(shoubai[1]);
        // Match Tieba's getShoubaiEmojiSrc range and excluded IDs.
        if ((id > 0 && id <= 229 && ![107, 109, 204].includes(id)) || [367, 368, 369, 370].includes(id)) {
            return `https://tb3.bdstatic.com/shoubai_emoji/shoubai_emoji_face_${String(id).padStart(2, '0')}.webp`;
        }
    }
    throw new Error(`尚未支持的接口表情: ${name}`);
}

/** Render supported structured content. Unknown types fail rather than disappearing from a backup. */
export function render_api_content(value: unknown, note?: (message: string) => void, image_urls?: string[]): string {
    if (empty_content_reason(value)) {
        note?.('接口未返回正文，已标注“此处内容暂无法备份”');
        return '<strong>此处内容暂无法备份</strong>';
    }
    const items = array(value, 'content');
    const parts = items.map((value, index) => {
        const item = object(value, `content[${index}]`);
        const type = integer(item.type, 'content.type');
        switch (type) {
            case 10: return ''; // Voice messages are intentionally omitted; keep adjacent text.
            case 0:
            case 9:
            case 27: // Legacy Tieba displays the app item's text inline.
            case 40: // Keep keyword text without Tieba's added search link or decoration.
                return escape(text(item.text, 'content.text')).replace(/\r?\n/g, '<br>');
            case 1:
            case 18: return `<a href="${link(item.link, 'content.link')}" target="_blank">${escape(text(item.text, 'content.text'))}</a>`;
            case 2: {
                const name = text(item.text, 'content.text');
                // Verified on the actual legacy reply page (2026-10-14): the image is broken.
                // Preserve the known label and source in the report, without downloading a substitute.
                if (name === 'shoubai_emoji_face_365') {
                    note?.('表情 [好运] 的原图缺失（原网页图片地址已核实返回 HTTP 404），已保留文字；原图地址: https://gsp0.baidu.com/5aAHeD3nKhI2p27j8IqW0jdnxx1xbK/tb/editor/images/client/shoubai_emoji_face_365.png');
                    return '[好运]';
                }
                const url = emoticon_url(name, item.c);
                return `<img class="BDE_Smiley" width="30" height="30" changedsize="false" src="${url}">`;
            }
            case 3:
            case 20: { // Meme images use src; their detail links are not part of the visible body.
                const dimensions = text(item.bsize, 'content.bsize').match(/^(\d+),(\d+)$/);
                if (!dimensions) { throw new Error('接口图片 bsize 格式无效'); }
                const source = type === 20 ? link(item.src, 'content.src') : original_image(item);
                image_urls?.push(decode_html(source));
                return `<img class="${type === 20 ? 'BDE_Smiley' : 'BDE_Image'}" src="${source}" width="${dimensions[1]}" height="${dimensions[2]}">`;
            }
            case 8: {
                const value = text(item.link, 'content.link');
                if (!value.startsWith('bdhd://')) { throw new Error('尚未支持的接口链接: type=8（非 bdhd 地址）'); }
                return escape(value);
            }
            case 11: {
                const source = http_url(item.static, 'content.static');
                const filename = source.pathname.split('/').pop();
                if (item.dynamic && item.dynamic !== filename) {
                    throw new Error('尚未支持的接口表情包: type=11（动静态资源不同）');
                }
                return `<img class="BDE_Smiley" src="${escape(source.href)}" width="${integer(item.width, 'content.width', 1)}" height="${integer(item.height, 'content.height', 1)}">`;
            }
            case 5: {
                // Legacy Flash players are obsolete and intentionally excluded from backups.
                const resource = http_url(item.text, 'content.text（type=5）');
                if (/\.swf$/i.test(resource.pathname)) { return ''; }
                throw new Error('尚未支持的接口媒体内容: type=5（非 Flash 资源）');
            }
            case 4: return `<a href="https://tieba.baidu.com/home/main?id=${encodeURIComponent(text(item.portrait, 'content.portrait'))}" class="at">${escape(text(item.text, 'content.text'))}</a>`;
            default: throw new Error(`尚未支持的接口正文类型: type=${type}，已停止采集以避免丢失内容`);
        }
    });
    let html = '';
    let previous_image = false;
    for (let index = 0; index < parts.length; index++) {
        const part = parts[index];
        if (!part) { continue; }
        const image = integer(object(items[index], 'content').type, 'content.type') === 3;
        // Ordinary pictures occupy their own line on Tieba. Emoji remain inline.
        // The structured API omits these layout breaks; preserve explicit breaks without doubling them.
        if (html && (image || previous_image) && !html.endsWith('<br>') && !part.startsWith('<br>')) { html += '<br>'; }
        html += part;
        previous_image = image;
    }
    return html;
}

type RenderedComment = {
    id: unknown; author_id: unknown; author: unknown; time: unknown;
    content: string; notes?: string[];
};
type RenderedFloor = RenderedComment & { floor: number; sub_post_number: unknown; replies: RenderedComment[] };

/** Only registered accounts can be looked up by ID across pages. */
function read_page_users(value: unknown, users: Map<number, RecordValue>): RecordValue | undefined {
    const guests = new Map<unknown, RecordValue>();
    for (const item of array(value, 'user_list')) {
        const user = object(item, 'user');
        const id = integer(user.id, 'user.id');
        if (id === 0) { guests.set(user.name_show || user.name, user); }
        else if (!users.has(id)) { users.set(id, user); }
    }
    return guests.size === 1 ? guests.values().next().value : undefined;
}

function render_record(raw: RecordValue, page_guest?: RecordValue, image_urls?: string[]): RenderedComment {
    let notes: string[] | undefined;
    const content = render_api_content(raw.content, message => { (notes ??= []).push(message); }, image_urls);
    const author = raw.author ?? (Number(raw.author_id) === 0 ? page_guest : undefined);
    return { id: raw.id, author_id: raw.author_id, author, time: raw.time, content, notes };
}

function comment(raw: RenderedComment, users: Map<number, RecordValue>, nested: boolean, note: (message: string) => void): Comment {
    const id = integer(raw.author_id, 'author_id');
    const user = raw.author ? object(raw.author, 'author') : users.get(id);
    if (!user) { throw new Error(`接口缺少作者信息: author_id=${id}`); }
    if (integer(user.id, 'user.id') !== id) { throw new Error(`接口作者 ID 不匹配: author_id=${id}`); }
    const date = new Date((integer(raw.time, 'time') + 8 * 3600) * 1000).toISOString();
    const day = nested ? date.slice(0, 10).replace(/-0/g, '-') : date.slice(0, 10);
    raw.notes?.forEach(note);
    const content = raw.content;
    const reply = nested && content.match(reply_prefix);
    const result: Comment = {
        author: text(user.name_show || user.name, 'user.name_show/name'),
        date: `${day} ${date.slice(11, 16)}`, content,
        ...(reply ? { reply_to_author: decode_html(reply[2]), reply_to_homepage_url: decode_html(reply[1]) } : {}),
    };
    if (id === 0) { return { ...result, is_guest: true }; }
    const raw_portrait = text(user.portrait, 'user.portrait');
    const portrait = nested ? raw_portrait.split('?')[0] : raw_portrait;
    return {
        ...result, ...(!nested && user.ip_address ? { ip_location: text(user.ip_address, 'user.ip_address') } : {}),
        avatar_url: `https://gss0.bdstatic.com/6LZ1dD3d1sgCo2Kml5_Y_D3/sys/portrait/item/${portrait}`,
        homepage_url: `https://tieba.baidu.com/home/main?id=${portrait}${nested ? '&ie=utf-8' : ''}&fr=pb`,
    };
}

/** Transport-independent collector; request retries belong to the transport. */
export async function collect_api(
    post_id: number, request: ApiRequest,
    progress: (value: Progress) => Promise<void>,
    signal: AbortSignal, max_pages = 200,
    on_empty_content?: (location: EmptyContentLocation) => Promise<void>,
    on_unlocated_fold?: (summary: UnlocatedFoldSummary) => Promise<void>,
): Promise<Collection> {
    const users = new Map<number, RecordValue>();
    let forum_name = '';
    const floor_posts: Collection['floor_posts'] = new Map();
    const collected_floors: RenderedFloor[] = [];
    const pinned_floors: RenderedFloor[] = [];
    const seen = new Set<number>();
    const notes: string[] = [];
    const empty_reported = new Set<string>();
    const report_empty = async (raw: RecordValue, parent: RecordValue) => {
        const reason = empty_content_reason(raw.content);
        if (!reason) { return; }
        const location: EmptyContentLocation = {
            thread_id: post_id, floor: integer(parent.floor, 'floor', 1), post_id: integer(parent.id, 'post.id', 1),
            ...(raw !== parent ? { reply_id: integer(raw.id, 'sub_post.id', 1) } : {}), reason,
        };
        const key = `${location.post_id}:${location.reply_id ?? ''}`;
        if (empty_reported.has(key)) { return; }
        await on_empty_content?.(location);
        empty_reported.add(key);
    };
    let metadata: Collection['metadata'] | undefined;
    let last_pid: number | undefined;
    let previous_page: number | undefined;
    let numbered_page: number | undefined;
    let finished = false;
    let has_fold_comment = false;
    let fold_comment_num: number | undefined;
    let found_fold_content = false;
    const collection: CollectionProgress = { pages: { current: 0, complete: false } };
    const report = (value: Omit<Progress, 'collection'>) => progress({
        ...value, collection: {
            pages: { ...collection.pages },
            ...(collection.replies ? { replies: { ...collection.replies } } : {}),
        },
    });
    for (let number = 1; number <= max_pages; number++) {
        signal.throwIfAborted();
        if (number === 1) { await report({ stage: '采集贴子', current: 0 }); }
        const get_page = async (position: Record<string, string>) => object(await request('/c/f/pb/page_pc', {
            kz: String(post_id), ...position, lz: '0', r: '0', mark_type: '0', back: '0', fr: '', session_request_times: '1',
        }), 'page_pc');
        let result = await get_page(numbered_page ? { pn: String(numbered_page) }
            : last_pid ? { last_pid: String(last_pid) } : { pn: '1' });
        if (!numbered_page && last_pid && previous_page && String(result.error_code) === '0'
            && result.thread === undefined && result.page === undefined && result.post_list === undefined) {
            // Some cursors return an empty success halfway through a numbered page.
            // Replay that page and verify the overlap before continuing by page number.
            numbered_page = previous_page;
            result = await get_page({ pn: String(numbered_page) });
            if (!array(result.post_list, 'post_list').some(post => Number(object(post, 'post').id) === last_pid)) {
                throw new Error(`接口游标为空，按页码重读第 ${numbered_page} 页未找到衔接回复 post_id=${last_pid}`);
            }
        }
        const thread = object(result.thread, 'thread');
        const page = object(result.page, 'page');
        if (integer(thread.id, 'thread.id', 1) !== post_id) { throw new Error('接口返回的贴子 ID 不匹配'); }
        if (flag(thread.is_partial_visible, 'thread.is_partial_visible')) { throw new Error('接口标记贴子仅部分内容可见，无法完整备份'); }
        // The summary does not identify a floor or imply that its body is unavailable.
        const page_has_fold_comment = flag(result.has_fold_comment, 'has_fold_comment');
        has_fold_comment ||= page_has_fold_comment;
        const fold_count = Number(result.fold_comment_num);
        if (page_has_fold_comment && Number.isSafeInteger(fold_count) && fold_count >= 0) { fold_comment_num = fold_count; }
        const page_guest = read_page_users(result.user_list, users);
        if (numbered_page && Number(page.current_page) !== numbered_page) { throw new Error(`接口未返回指定的第 ${numbered_page} 页`); }
        previous_page = page.current_page === undefined ? undefined : integer(page.current_page, 'page.current_page', 1);
        const total = integer(page.total_page, 'page.total_page', 1);
        if (total > max_pages) { throw new Error(`接口页数 ${total} 超过 ${max_pages} 页限制`); }
        const floor_count = integer(thread.valid_post_num, 'thread.valid_post_num', 1);
        const reply_count = integer(thread.reply_num, 'thread.reply_num');
        if (!metadata) {
            const forum = object(result.forum, 'forum');
            forum_name = text(forum.name, 'forum.name');
            metadata = {
                id: post_id, title: text(thread.title, 'thread.title'), tieba_name: `${forum_name}吧`,
                tieba_url: `https://tieba.baidu.com/f?kw=${encodeURIComponent(forum_name)}&ie=utf-8`,
                // Tieba's PC reply header subtracts the opening post from thread.reply_num.
                page_cnt: total, comment_cnt: Math.max(0, reply_count - 1),
            };
        }
        finished = !flag(page.has_more, 'page.has_more');
        // Tieba can omit post_list when the opening floor is the entire thread.
        const opening_only = number === 1 && total === 1 && finished && floor_count === 1 && reply_count <= 1;
        const posts = array(result.post_list === undefined && opening_only ? [] : result.post_list, 'post_list')
            .map(value => object(value, 'post'));
        const batch = number === 1 ? [object(result.first_floor, 'first_floor'), ...posts] : posts;
        if (number === 1 && integer(batch[0].floor, 'first_floor.floor', 1) !== 1) { throw new Error('接口未返回第 1 楼，无法完整备份'); }
        const batch_ids = new Set<number>();
        let previous_floor = 0;
        const previous_count = collected_floors.length;
        for (let post of batch) {
            try {
                const id = integer(post.id, 'post.id', 1);
                const pinned = (post.floor === 0 || post.floor === '0')
                    && (post.stamp_info as RecordValue | undefined)?.type === 'top_answer';
                if (pinned) {
                    if (seen.has(id)) { continue; }
                    // Promoted answers lose their original floor in page_pc. The single-floor
                    // endpoint retains it; never infer a number from gaps or display order.
                    const detail = object(await request('/c/f/pb/floor', {
                        kz: String(post_id), tid: String(post_id), pid: String(id), pn: '1', rn: '30', lz: '0', r: '0',
                    }), 'floor');
                    if (integer(object(detail.thread, 'floor.thread').id, 'floor.thread.id', 1) !== post_id) {
                        throw new Error('置顶回答补查返回的贴子 ID 不匹配');
                    }
                    const original = object(detail.post, 'floor.post');
                    if (integer(original.id, 'floor.post.id', 1) !== id) {
                        throw new Error('置顶回答补查返回的回复 ID 不匹配');
                    }
                    post = { ...post, floor: integer(original.floor, 'floor.post.floor', 2) };
                }
                const floor = integer(post.floor, 'post.floor', 1);
                if (!pinned) {
                    if (batch_ids.has(id) || floor <= previous_floor) { throw new Error(`接口单次响应出现重复或乱序楼层: floor=${floor}, post_id=${id}`); }
                    batch_ids.add(id);
                    previous_floor = floor;
                }
                const folded = post.is_fold !== undefined && integer(post.is_fold, 'post.is_fold') > 0;
                // Live pages can overlap. Keep the version first collected without rescanning.
                if (seen.has(id)) { continue; }
                if (!pinned && floor <= (collected_floors.at(-1)?.floor ?? 0)) { throw new Error(`接口出现乱序楼层: floor=${floor}, post_id=${id}`); }
                // Detect unsupported content on receipt, before fetching later pages.
                const image_urls: string[] = [];
                const rendered = render_record(post, page_guest, image_urls);
                floor_posts.set(id, { floor, image_urls });
                const replies: RenderedComment[] = [];
                await report_empty(post, post);
                if (folded) { found_fold_content = true; }
                if (post.sub_post_list) {
                    const embedded = array(object(post.sub_post_list, 'sub_post_list').sub_post_list, 'sub_post_list.sub_post_list');
                    for (const value of embedded) {
                        const reply = object(value, 'sub_post');
                        replies.push(at_reply(reply, post, () => render_record(reply, page_guest)));
                        await report_empty(reply, post);
                    }
                }
                seen.add(id);
                (pinned ? pinned_floors : collected_floors).push({ ...rendered, floor, sub_post_number: post.sub_post_number, replies });
            } catch (error) { throw content_error(error, post.floor, post.id); }
        }
        collection.pages = { current: number, total: finished ? number : Math.max(total, number + 1), complete: finished };
        await report({ stage: '采集贴子', current: number, total: collection.pages.total });
        if (finished) { break; }
        if (!posts.length) { throw new Error('接口声明还有下一页，但当前楼层列表为空'); }
        if (numbered_page) { numbered_page++; continue; }
        if (collected_floors.length === previous_count) { throw new Error('接口楼层分页游标未前进'); }
        const cursor = [...posts].reverse().find(post => Number(post.floor) > 0);
        if (!cursor) { throw new Error('接口楼层分页游标未前进：本页只有置顶回答'); }
        last_pid = integer(cursor.id, 'last_pid', 1);
    }
    if (!finished || !metadata) { throw new Error(`接口分页未结束，已达到 ${max_pages} 页限制`); }
    if (pinned_floors.length) {
        collected_floors.push(...pinned_floors);
        collected_floors.sort((a, b) => a.floor - b.floor);
        for (let index = 1; index < collected_floors.length; index++) {
            const post = collected_floors[index];
            if (post.floor === collected_floors[index - 1].floor) {
                throw content_error(new Error('不同回复使用了相同的原始楼层编号'), post.floor, post.id);
            }
        }
    }
    if (has_fold_comment && !found_fold_content) {
        // A summary flag alone does not prove that a visible floor is missing.
        // Report it only after pagination completes; actual content errors still fail.
        await on_unlocated_fold?.({ thread_id: post_id, page_count: collection.pages.current,
            floor_count: collected_floors.length, ...(fold_comment_num !== undefined ? { fold_comment_num } : {}) });
    }
    let remaining_replies = collected_floors.reduce((sum, raw) => sum + integer(raw.sub_post_number, `第 ${raw.floor} 楼（post_id=${raw.id}）sub_post_number`), 0);
    let completed_replies = 0;
    collection.replies = { current: 0, total: remaining_replies, complete: false };
    await report({ stage: '采集楼中楼' });
    const floors: Floor[] = [];
    for (const raw of collected_floors) {
        const index = raw.floor;
        try {
            signal.throwIfAborted();
            const count = integer(raw.sub_post_number, 'sub_post_number');
            remaining_replies -= count;
            let replies = raw.replies;
            if (replies.length < count) {
                replies = [];
                const reply_ids = new Set<number>();
                let offset = 0;
                let done = false;
                for (let number = 1; number <= max_pages; number++) {
                    signal.throwIfAborted();
                    collection.replies = { current: completed_replies + replies.length,
                        total: completed_replies + remaining_replies + Math.max(count, replies.length + 1), complete: false };
                    await report({ stage: `采集第 ${index} 楼的楼中楼`, current: replies.length, total: Math.max(count, replies.length + 1) });
                    const result = object(await request('/c/f/pb/nestedFloor', { thread_id: String(post_id), post_id: String(raw.id), offset: String(offset) }), 'nestedFloor');
                    const page = object(result.page, 'nestedFloor.page');
                    const page_guest = result.user_list === undefined ? undefined : read_page_users(result.user_list, users);
                    done = !flag(page.has_more, 'nestedFloor.page.has_more');
                    // An empty final page can omit post_list entirely (observed on live nested replies).
                    const batch = array(result.post_list === undefined && done ? [] : result.post_list, 'nestedFloor.post_list')
                        .map(value => object(value, 'sub_post'));
                    const batch_ids = new Set<number>();
                    for (const reply of batch) {
                        at_reply(reply, raw, () => {
                            const id = integer(reply.id, 'sub_post.id', 1);
                            if (batch_ids.has(id)) { throw new Error('楼中楼单次响应存在重复回复 ID'); }
                            batch_ids.add(id);
                            if (!reply_ids.has(id)) {
                                replies.push(render_record(reply, page_guest));
                                reply_ids.add(id);
                            }
                        });
                        await report_empty(reply, raw);
                    }
                    collection.replies = { current: completed_replies + replies.length,
                        total: completed_replies + remaining_replies + (done ? replies.length : Math.max(count, replies.length + 1)), complete: false };
                    await report({ stage: `采集第 ${index} 楼的楼中楼`, current: replies.length, total: done ? replies.length : Math.max(count, replies.length + 1) });
                    if (done) { break; }
                    const next = integer(page.offset, 'nestedFloor.page.offset', 1);
                    if (!batch.length || next <= offset) { throw new Error('楼中楼分页游标未前进'); }
                    offset = next;
                }
                if (!done) { throw new Error(`楼中楼分页未结束，已达到 ${max_pages} 页限制`); }
            }
            if (new Set(replies.map(reply => integer(reply.id, 'sub_post.id', 1))).size !== replies.length) { throw new Error('楼中楼存在重复回复 ID'); }
            const note = (message: string) => { notes.push(`第 ${index} 楼: ${message}`); };
            floors.push({ index, comment: comment(raw, users, false, note), ...(replies.length ? {
                sub_comment_list: replies.map(reply => at_reply(reply, raw, () => comment(reply, users, true,
                    message => note(`楼中楼回复 ${reply.id}: ${message}`)))),
            } : {}) });
            completed_replies += replies.length;
        } catch (error) {
            if (signal.aborted) { signal.throwIfAborted(); }
            throw content_error(error, index, raw.id);
        }
    }
    collection.replies = { current: completed_replies, total: completed_replies, complete: true };
    await report({ stage: '内容采集完成' });
    return { metadata, floors, notes, forum_name, floor_posts };
}

export type GalleryRequest = (parameters: Record<string, string>) => Promise<unknown>;

function extract_pic_hash(url: string): string | undefined {
    return new URL(url).pathname.match(/\/([0-9a-f]{32,64})\.[a-z0-9]+$/i)?.[1].toLowerCase();
}

export async function collect_gallery(post_id: number, forum_name: string, floor_posts: Collection['floor_posts'],
    request: GalleryRequest, signal: AbortSignal, max_pages = 200) {
    const slots = new Map<number, CollectedGalleryImage | null>();
    const notes: string[] = [];
    let highest = 0;
    let cursor = '';
    let total = 0;
    for (let page = 0; page < max_pages; page++) {
        signal.throwIfAborted();
        const result = object(await request({ kw: forum_name, tid: String(post_id), see_lz: '0', from_page: '0',
            alt: 'jview', next: '50', prev: '0', ...(cursor ? { pic_id: cursor } : {}) }), 'guide');
        signal.throwIfAborted();
        const data = object(result.data, 'guide.data');
        if (String(result.no) !== '0' && String(data.pic_amount) !== '0') {
            throw new Error(`图册接口返回错误 no=${String(result.no)}`);
        }
        total = integer(data.pic_amount, 'pic_amount');
        if (!total || Array.isArray(data.pic_list)) { break; }
        const entries = Object.entries(object(data.pic_list, 'pic_list'));
        if (!entries.length) { break; }
        const previous = highest;
        for (const [key, value] of entries) {
            if (!/^#[1-9]\d*$/.test(key)) { throw new Error('图册序号无效'); }
            const slot = integer(key.slice(1), '图册序号', 1);
            if (slots.has(slot)) { continue; }
            const raw = object(value, key);
            const original = object(object(raw.img, 'img').original, 'img.original');
            const id = text(original.id, 'original.id');
            if (!id) { throw new Error('缺少图册原图 ID'); }
            const url = http_url(original.waterurl, 'original.waterurl').href;
            if (slot > highest) { highest = slot; cursor = id; }
            const match = floor_posts.get(integer(raw.post_id, 'post_id', 1));
            const hash = id.toLowerCase();
            const source = match?.image_urls.find(image => extract_pic_hash(image) === hash);
            // External slides come only from main-floor content. Count the guide slot for pagination,
            // without downloading an alternate copy or discarding the other slides.
            if (!allowed_url(url) || (source && !allowed_url(source))) {
                slots.set(slot, null);
                continue;
            }
            slots.set(slot, { source_url: source ?? url, visible: Boolean(source),
                ...(match && (source ? { floor: match.floor } : { pending_floor: match.floor })),
                ...(original.width !== undefined && original.width !== null ? { width: integer(original.width, 'original.width', 1) } : {}),
                ...(original.height !== undefined && original.height !== null ? { height: integer(original.height, 'original.height', 1) } : {}) });
        }
        if (highest >= total || highest === previous) { break; }
    }
    if (slots.size && slots.size < total) { notes.push(`图册索引未完整返回，已取得 ${slots.size} / ${total} 张图片`); }
    return { gallery: [...slots].sort(([a], [b]) => a - b).flatMap(([, item]) => item ?? []), notes };
}
