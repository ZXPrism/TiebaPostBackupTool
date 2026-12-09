export function parse_post_id(raw: string): number {
    if (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(Number(raw))) { throw new Error('贴子 ID 无效'); }
    return Number(raw);
}

export function parse_post_url(input: unknown): { id: number; url: string } {
    if (typeof input !== 'string') {
        throw new Error('请输入贴吧贴子链接或贴子 ID');
    }
    const value = input.trim();
    let url: URL;
    try { url = new URL(/^\d+$/.test(value) ? `https://tieba.baidu.com/p/${value}` : value); }
    catch { throw new Error('请输入贴吧贴子链接或贴子 ID'); }
    // Only the complete ID path segment identifies the post; suffixes never affect collection.
    const match = url.pathname.match(/^\/p\/(\d+)(?:\/|$)/);
    if (!['http:', 'https:'].includes(url.protocol) || url.hostname !== 'tieba.baidu.com'
        || url.port || url.username || url.password || !match) {
        throw new Error('仅支持 https://tieba.baidu.com/p/贴子ID');
    }
    const id = parse_post_id(match[1]);
    return { id, url: `https://tieba.baidu.com/p/${id}` };
}

/** The search box also accepts a single post link embedded in mobile share text. */
export function parse_post_input(input: unknown): { id: number; url: string } {
    const value = typeof input === 'string' ? input.trim() : '';
    if (/^\d+$/.test(value)) { return parse_post_url(value); }
    // Count schemes separately: a single URL token can contain another URL in its query.
    if ((value.match(/https?:\/\//gi)?.length ?? 0) > 1) {
        throw new Error('检测到多个链接，请只保留一个贴子链接');
    }
    const token = value.match(/https?:\/\/[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]+/i)?.[0].replace(/[.,;:!?)}\]]+$/, '');
    if (!token) { throw new Error('请输入贴吧贴子链接或贴子 ID'); }
    let url: URL;
    try { url = new URL(token); }
    catch { throw new Error('请输入贴吧贴子链接或贴子 ID'); }
    // Only rewrite the bare mobile authority; URL parsing can erase an explicit default port.
    if (/^https?:\/\/c\.tieba\.baidu\.com(?:[/?#]|$)/i.test(token)) { url.hostname = 'tieba.baidu.com'; }
    return parse_post_url(url.href);
}
