export function allowed_url(value: string | URL): boolean {
    try {
        const url = typeof value === 'string' ? new URL(value) : value;
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
            && !url.port && ['baidu.com', 'bdimg.com', 'bdstatic.com', 'bcebos.com', 'baidustatic.com']
                .some(domain => url.hostname === domain || url.hostname.endsWith(`.${domain}`));
    } catch { return false; }
}

/** External references are inert until the reader explicitly loads one. */
export function external_image_url(value: unknown): URL | undefined {
    if (typeof value !== 'string') { return; }
    try {
        const url = new URL(value);
        return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && !allowed_url(url)
            ? url : undefined;
    } catch { return; }
}

