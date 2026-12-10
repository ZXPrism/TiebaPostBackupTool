const entities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

/** Decode one layer of the HTML escaping used by the content renderer. */
export function decode_html(value: string): string {
    return value.replace(/&(?:amp|lt|gt|quot|#39);/g, entity => entities[entity]);
}

export const reply_prefix = /^回复\s*<a\b[^>]*?\shref="([^"]+)"[^>]*>([^<]+)<\/a>\s*:/;

export const escape_html = (value: string): string => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] || char);
