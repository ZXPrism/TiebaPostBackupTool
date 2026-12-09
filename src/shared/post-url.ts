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
