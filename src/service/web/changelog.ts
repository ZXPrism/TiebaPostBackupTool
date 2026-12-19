import { parse_post_input } from '../../shared/post-url';

const change_types = ['新增', '优化', '修复', '变更', '移除', '维护', '安全'] as const;
type NotePart = string | { id: number; url: string };
type Change = { type: typeof change_types[number]; parts: NotePart[] };
export type Release = { version: string; date: string; changes: Change[] };

export function changes_by_type(changes: readonly Change[]): Change[] {
    return [...changes].sort((a, b) => change_types.indexOf(a.type) - change_types.indexOf(b.type));
}

function link_posts(text: string): NotePart[] {
    const parts: NotePart[] = [];
    let start = 0;
    // Read URLs as a whole so a fragment on an unrelated link cannot become a post ID.
    const references = /https?:\/\/[\w.:~/?#%&=+-]*[\w/%~-]|#\d+(?!\w)/gi;
    for (const match of text.matchAll(references)) {
        const token = match[0];
        let post;
        try { post = parse_post_input(token.startsWith('#') ? token.slice(1) : token); }
        catch { continue; }
        if (match.index > start) { parts.push(text.slice(start, match.index)); }
        parts.push(post);
        start = match.index + token.length;
    }
    if (start < text.length) { parts.push(text.slice(start)); }
    return parts;
}

function invalid(line: number, message: string): never {
    throw new SyntaxError(`CHANGELOG.txt 第 ${line} 行${message}`);
}

export function parse_changelog(text: string): Release[] {
    const releases: Release[] = [];
    let entry: (Release & { line: number }) | undefined;
    function finish() {
        if (!entry) { return; }
        const { version, date, line, changes } = entry;
        if (!changes.length) { invalid(line, '的版本缺少更新内容。'); }
        releases.push({ version, date, changes });
        entry = undefined;
    }
    for (const [index, raw] of text.split(/\r?\n/).entries()) {
        const line = raw.trim();
        if (line.startsWith('//')) { continue; }
        if (!line) { finish(); continue; }
        const heading = /^v(\d+\.\d+\.\d+(?:-dev\.\d+)?)\s+(\d{4}-\d{2}-\d{2})$/.exec(line);
        if (entry) {
            if (heading) { invalid(index + 1, '前应留空行分隔版本。'); }
            const item = /^\[([^\]]+)\]\s+(.+)$/.exec(line);
            if (!item) { invalid(index + 1, '应按「[类型] 更新内容」填写，每行一条。'); }
            const type = change_types.find(name => name === item[1]);
            if (!type) { invalid(index + 1, '的更新类型无效，可选类型为' + change_types.join('、') + '。'); }
            entry.changes.push({ type, parts: link_posts(item[2]) });
            continue;
        }
        if (!heading) { invalid(index + 1, '应填写版本号和日期，例如 v3.1.0 2026-12-19。'); }
        const [, version, date] = heading;
        const value = new Date(date);
        if (!Number.isFinite(value.getTime()) || value.toISOString().slice(0, 10) !== date) {
            invalid(index + 1, '的日期无效。');
        }
        entry = { version, date, line: index + 1, changes: [] };
    }
    finish();
    return releases;
}
