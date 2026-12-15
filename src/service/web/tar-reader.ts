import { safe_image_name } from '../../shared/viewer-dom';
import { external_image_url } from '../../shared/resource-url';
import type { ViewerPost } from '../../shared/viewer-core';

interface Entry { offset: number; size: number }
const block_size = 512;
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

function octal(bytes: Uint8Array, allow_empty: boolean) {
    const value = decoder.decode(bytes).replace(/^ +|[\0 ]+$/g, '');
    if (!value && allow_empty) { return 0; }
    if (!/^[0-7]+$/.test(value)) { throw new Error('TAR 文件头的八进制数值无效。'); }
    return parseInt(value, 8);
}

function field(bytes: Uint8Array) {
    const end = bytes.indexOf(0);
    return decoder.decode(end < 0 ? bytes : bytes.subarray(0, end));
}

async function* tar_entries(file: File, entries: Map<string, Entry>, signal?: AbortSignal) {
    if (file.size < 2 * block_size || file.size % block_size !== 0) {
        throw new Error('请选择工具下载的未压缩 .tar 备份文件。');
    }
    let offset = 0;
    let window_start = 0;
    let window = new Uint8Array(0);
    // Read just the first header for post.json. Afterwards, nearby headers share one
    // file read; large payloads are skipped and the buffer stays bounded.
    let read_size = block_size;
    while (offset < file.size) {
        signal?.throwIfAborted();
        if (offset + block_size > window_start + window.length) {
            window_start = offset;
            window = new Uint8Array(await file.slice(offset, offset + read_size).arrayBuffer());
            signal?.throwIfAborted();
            // Get the opening images in a small read, then amortize high file-provider
            // latency over larger windows as indexing moves down the thread.
            read_size = offset === 0 ? 256 * 1024 : Math.min(read_size * 4, 4 * 1024 * 1024);
        }
        const start = offset - window_start;
        const header = window.subarray(start, start + block_size);
        if (header.length !== block_size) { throw new Error('TAR 文件内容不完整。'); }
        if (header.every(b => b === 0)) { return; }
        const checksum = octal(header.subarray(148, 156), false);
        header.fill(32, 148, 156);
        if (checksum !== header.reduce((sum, byte) => sum + byte, 0)) { throw new Error('TAR 文件头校验失败。'); }
        const size = octal(header.subarray(124, 136), true);
        const data_offset = offset + block_size;
        offset = data_offset + Math.ceil(size / block_size) * block_size;
        if (offset > file.size) { throw new Error('TAR 文件内容不完整。'); }
        if (header[156] !== 0 && header[156] !== 48) { continue; }
        const prefix = field(header.subarray(345, 500));
        const name = field(header.subarray(0, 100));
        const path = (prefix ? prefix + '/' + name : name).replace(/^\.\//, '');
        if (path === 'post.json' || (path.startsWith('images/') && safe_image_name(path.slice(7)))) {
            if (entries.has(path)) { throw new Error('TAR 包含重复的备份文件。'); }
            entries.set(path, { offset: data_offset, size });
            yield path;
        }
    }
    throw new Error('缺少 TAR 结束标记。');
}

function record(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function valid_comment(value: unknown) {
    return record(value) && ['author', 'date', 'content', 'avatar_url', 'homepage_url', 'reply_to_author', 'reply_to_homepage_url', 'ip_location']
        .every(key => value[key] === undefined || typeof value[key] === 'string')
        && (value.is_guest === undefined || typeof value.is_guest === 'boolean');
}

function valid_post(value: unknown): value is ViewerPost {
    return record(value) && typeof value.title === 'string' && typeof value.id === 'number' && Number.isSafeInteger(value.id) && value.id > 0
        && ['tieba_name', 'tieba_url', 'backup_date'].every(key => value[key] === undefined || typeof value[key] === 'string')
        && (value.comment_cnt === undefined || Number.isSafeInteger(value.comment_cnt))
        && (value.gallery === undefined || (Array.isArray(value.gallery) && value.gallery.every(item =>
            record(item) && typeof item.visible === 'boolean'
            && (item.external_url === undefined ? safe_image_name(item.image)
                : item.image === undefined && item.visible && item.floor !== undefined && external_image_url(item.external_url))
            && ['floor', 'width', 'height'].every(key => item[key] === undefined
                || (typeof item[key] === 'number' && Number.isSafeInteger(item[key]) && item[key] > 0)))))
        && Array.isArray(value.floor_list) && value.floor_list.every(floor => record(floor)
            && (floor.index === undefined || Number.isSafeInteger(floor.index)) && valid_comment(floor.comment)
            && (floor.sub_comment_list === undefined || (Array.isArray(floor.sub_comment_list) && floor.sub_comment_list.every(valid_comment))));
}

const mime_types: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
    webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif' };
// The writer reserves empty-avatar.svg for a solid white pixel.
const white_avatar_url = 'data:image/svg+xml,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="white"/></svg>');

export async function open_tar_archive(file: File, signal?: AbortSignal) {
    const entries = new Map<string, Entry>();
    const headers = tar_entries(file, entries, signal);
    let entry: Entry | undefined;
    while (!entry) {
        if ((await headers.next()).done) { throw new Error('备份文件中缺少 post.json。'); }
        entry = entries.get('post.json');
    }
    signal?.throwIfAborted();
    const json = await file.slice(entry.offset, entry.offset + entry.size).text();
    signal?.throwIfAborted();
    let post: unknown;
    try { post = JSON.parse(json); }
    catch { throw new Error('备份文件中的 post.json 不是有效的 JSON。'); }
    if (!valid_post(post)) { throw new Error('备份文件中的贴子数据格式无效。'); }
    const urls = new Map<string, string>();
    return {
        post,
        async index_images(found: (name: string) => void) {
            for await (const path of headers) { found(path.slice('images/'.length)); }
        },
        resolve_image(name: string) {
            const image = entries.get('images/' + name);
            if (!image) { return; }
            if (name === 'empty-avatar.svg') { return white_avatar_url; }
            const cached = urls.get(name);
            if (cached) { return cached; }
            const ext = name.split('.').pop()?.toLowerCase() ?? '';
            const blob = file.slice(image.offset, image.offset + image.size, Object.hasOwn(mime_types, ext) ? mime_types[ext] : 'application/octet-stream');
            const url = URL.createObjectURL(blob);
            urls.set(name, url);
            return url;
        },
        on_page_cleanup(retained?: ReadonlySet<string>) {
            for (const [name, url] of urls) {
                if (retained?.has(url)) { continue; }
                URL.revokeObjectURL(url);
                urls.delete(name);
            }
        },
    };
}
