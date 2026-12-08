const graphemes = new Intl.Segmenter();

function clean_part(value: string): string {
    return value.trim().replace(/[<>:"/\\|?*\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, '_') || '未命名';
}

function fit_part(value: string, bytes: number): string {
    if (Buffer.byteLength(value) <= bytes) { return value; }
    let prefix = '';
    for (const { segment } of graphemes.segment(value)) {
        bytes -= Buffer.byteLength(segment);
        if (bytes < 0) { break; }
        prefix += segment;
    }
    return prefix || '_';
}

export function archive_filename(tieba_name: string, title: string): string {
    const forum = clean_part(tieba_name).replace(/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?=\.)/i, '_$&');
    const post = clean_part(title);
    // Reserve the separator and extension within a 255-byte filename.
    const budget = 255 - Buffer.byteLength('_.tar');
    const name = fit_part(forum, budget - Math.min(Buffer.byteLength(post), budget / 2));
    return `${name}_${fit_part(post, budget - Buffer.byteLength(name))}.tar`;
}

export function archive_disposition(filename: string): string {
    const encoded = encodeURIComponent(filename).replace(/['()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
    return `attachment; filename="backup.tar"; filename*=UTF-8''${encoded}`;
}
