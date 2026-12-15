import { element, find, safe_image_name } from './viewer-dom';
import { external_images, type ExternalImage } from './viewer-external';
import { gallery_dialog, setup_gallery } from './viewer-gallery';
import type { Comment, ExportedPost } from './types';
import { escape_html, reply_prefix } from './html';

type ViewerComment = Partial<Comment>;
interface ViewerFloor { index?: number; comment: ViewerComment; sub_comment_list?: ViewerComment[] }
export type ViewerPost = Pick<ExportedPost, 'id' | 'title'> &
    Partial<Pick<ExportedPost, 'tieba_name' | 'tieba_url' | 'comment_cnt' | 'backup_date' | 'gallery'>> & { floor_list: ViewerFloor[] };

function http_url(value?: string | null): URL | undefined {
    if (!value) { return; }
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
    } catch { return undefined; }
}

export function next_theme(current?: string) {
    return current === 'light' ? 'dark' : current === 'dark' ? 'auto' : 'light';
}

function author_identity(comment: ViewerComment) {
    if (!comment.is_guest) { return http_url(comment.homepage_url)?.searchParams.get('id')?.split('?')[0] || undefined; }
    return undefined;
}

export function prepare_viewer_post(post: ViewerPost) {
    const owner = post.floor_list.find(f => f.index === 1);
    const owner_id = owner && author_identity(owner.comment);
    const owner_floor_indexes = post.floor_list.flatMap(f => f.index !== undefined &&
        (f.index === 1 || (owner_id !== undefined && author_identity(f.comment) === owner_id)) ? [f.index] : []);
    const floor_list = post.floor_list.map(floor => floor.sub_comment_list ? { ...floor,
        sub_comment_list: floor.sub_comment_list.map(c => c.reply_to_author && c.content
            ? { ...c, content: c.content.replace(reply_prefix, '') } : c),
    } : floor);
    return { floor_list, owner_floor_indexes, ...(post.gallery?.length ? { gallery: post.gallery } : {}) };
}

const icon = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
const previous_icon = icon('M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z');
const next_icon = icon('M10 6L8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z');

function step_button(step: number, class_name = '') {
    const label = step < 0 ? '上一页' : '下一页';
    return `<button type="button" class="${class_name}" data-step="${step}" title="${label}" aria-label="${label}">${step < 0 ? previous_icon : next_icon}</button>`;
}

function jump_popover(reply = false) {
    return `<div class="${reply ? 'reply' : 'rail'}-jump-pop" data-pop hidden>
        <p class="rail-jump-meta" aria-live="polite"></p>
        <div class="rail-jump-row">
            <label>第 <input class="page-number" type="number" min="1" value="1" aria-label="${reply ? '楼中楼页码' : '页码'}"> 页</label>
            <button type="button" data-jump>跳转</button>
        </div>
    </div>`;
}

export function render_viewer_shell(post: ViewerPost): string {
    const date = post.backup_date ? new Date(post.backup_date) : undefined;
    const time = date && Number.isFinite(date.getTime()) ? `<time class="backup-date" datetime="${date.toISOString()}">备份日期：${date.toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    })}（UTC+8）</time>` : '';
    const url = `https://tieba.baidu.com/p/${post.id}`;
    return `<div class="header">
        <h1>${escape_html(post.title)}</h1>
        ${time}
        <div class="meta original-post">原贴：<a class="author-link" href="${url}" target="_blank" rel="noopener noreferrer">${url}</a></div>
        <div class="meta">贴吧: <a class="author-link" href="${escape_html(http_url(post.tieba_url)?.href ?? '#')}" target="_blank" rel="noopener noreferrer">${escape_html(post.tieba_name ?? '')}</a> |
            楼层: ${post.floor_list.length} | 回复: ${post.comment_cnt ?? 0}${post.gallery?.length
                ? ` | <button type="button" class="header-gallery-btn">图册: ${post.gallery.length}</button>` : ''}</div>
    </div>
    <div id="content"></div>
    <!-- Material Icons by Google, Apache-2.0 -->
    <aside class="viewer-rail-wrap" aria-label="阅读控制栏">
        <div class="viewer-rail">
            <button type="button" class="rail-theme" title="切换主题" aria-label="切换主题">
                <svg class="theme-light" viewBox="0 0 24 24" aria-hidden="true"><path d="M6.76 4.84l-1.8-1.79-1.41 1.41 1.79 1.79 1.42-1.41zM4 10.5H1v2h3v-2zm9-9.95h-2V3.5h2V.55zm7.45 3.91l-1.41-1.41-1.79 1.79 1.41 1.41 1.79-1.79zm-3.21 13.7l1.79 1.8 1.41-1.41-1.8-1.79-1.4 1.4zM20 10.5v2h3v-2h-3zm-8-5c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6-2.69-6-6-6zm-1 16.95h2V19.5h-2v2.95zm-7.45-3.91l1.41 1.41 1.79-1.8-1.41-1.41-1.79 1.8z"/></svg>
                <svg class="theme-dark" viewBox="0 0 24 24" aria-hidden="true"><path d="M10 2c-1.82 0-3.53.5-5 1.35C7.99 5.08 10 8.3 10 12s-2.01 6.92-5 8.65C6.47 21.5 8.18 22 10 22c5.52 0 10-4.48 10-10S15.52 2 10 2z"/></svg>
                <svg class="theme-auto" viewBox="0 0 24 24" aria-hidden="true"><path d="M10.85 12.65h2.3L12 9l-1.15 3.65zM20 8.69V4h-4.69L12 .69 8.69 4H4v4.69L.69 12 4 15.31V20h4.69L12 23.31 15.31 20H20v-4.69L23.31 12 20 8.69zM14.3 16l-.7-2h-3.2l-.7 2H7.8L11 7h2l3.2 9h-1.9z"/></svg>
            </button>
            <button type="button" class="rail-owner" aria-pressed="false" aria-label="只看楼主" title="只看楼主">楼主</button>
            ${post.gallery?.length ? `<button type="button" class="rail-gallery" aria-label="打开图册" aria-pressed="false" title="图册">${icon('M22 16V4c0-1.1-.9-2-2-2H8c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2zm-11-4l2.03 2.71L16 11l4 5H8l3-4zM2 6v14c0 1.1.9 2 2 2h14v-2H4V6H2z')}</button>` : ''}
            ${step_button(-1, 'rail-prev')}
            <button type="button" class="rail-page-btn" data-toggle aria-expanded="false" title="跳转页码">
                <span class="rail-page-cur"></span><span class="rail-page-sep" aria-hidden="true"></span><span class="rail-page-total"></span>
            </button>
            ${step_button(1, 'rail-next')}
            <button type="button" class="rail-top" title="回到顶部" aria-label="回到顶部">${icon('M8 11h3v10h2V11h3l-4-4-4 4zM4 3v2h16V3H4z')}</button>
        </div>
        ${jump_popover()}
    </aside>${post.gallery?.length ? gallery_dialog(previous_icon, next_icon) : ''}`;
}

interface ViewerOptions {
    bind_image(image: HTMLImageElement, name: string): void;
    on_page_cleanup?(retained?: HTMLElement): void;
    on_theme_toggle?(): void;
}

function link(label: string, href: string, class_name: string) {
    const anchor = element('a', class_name, label);
    anchor.href = http_url(href)?.href ?? '#';
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    return anchor;
}

// Parse in an inert template. Only construct elements and attributes used for reading.
const allowed_tags = new Set('a img br p div span b strong i em u s del blockquote pre code ul ol li sub sup hr'.split(' '));
const omitted_tags = new Set('script style template iframe object embed form textarea title noscript'.split(' '));
function safe_content(html: string, bind: ViewerOptions['bind_image'], external: ExternalImage) {
    const template = document.createElement('template');
    template.innerHTML = html;
    const body = element('div', 'content');
    function copy(source: Node, parent: HTMLElement) {
        if (source.nodeType === Node.TEXT_NODE) { parent.append(source.textContent ?? ''); return; }
        if (source.nodeType !== Node.ELEMENT_NODE) { return; }
        const from = source as Element;
        const tag = from.localName;
        if (from.namespaceURI !== 'http://www.w3.org/1999/xhtml' || omitted_tags.has(tag)) { return; }
        if (tag === 'img' && from.hasAttribute('data-external-url')) {
            parent.append(external(from.getAttribute('data-external-url') ?? ''));
            return;
        }
        let target = parent;
        if (allowed_tags.has(tag)) {
            target = document.createElement(tag);
            parent.append(target);
            if (tag === 'a' && from.hasAttribute('href')) {
                const href = http_url(from.getAttribute('href'))?.href ?? '#';
                target.setAttribute('href', href);
                if (href !== '#' && from.getAttribute('target')?.toLowerCase() === '_blank') {
                    target.setAttribute('target', '_blank');
                    target.setAttribute('rel', 'noopener noreferrer');
                }
            }
            if (from.hasAttribute('title')) { target.title = from.getAttribute('title') ?? ''; }
            if (target instanceof HTMLImageElement) {
                const src = from.getAttribute('src') ?? '';
                const name = src.startsWith('./images/') && src.slice('./images/'.length);
                target.loading = 'lazy';
                target.decoding = 'async';
                for (const attr of ['alt', 'width', 'height']) {
                    const value = from.getAttribute(attr);
                    if (value !== null) { target.setAttribute(attr, value); }
                }
                if (safe_image_name(name)) { bind(target, name); }
            }
        }
        from.childNodes.forEach(child => copy(child, target));
    }
    template.content.childNodes.forEach(child => copy(child, body));
    return body;
}

function author_line(comment: ViewerComment, reply: boolean, bind: ViewerOptions['bind_image']) {
    const line = document.createDocumentFragment();
    if (safe_image_name(comment.avatar_url)) {
        const img = element('img', reply ? 'sub-avatar' : 'avatar');
        img.alt = '';
        img.width = img.height = reply ? 30 : 50;
        img.loading = 'lazy';
        img.decoding = 'async';
        bind(img, comment.avatar_url);
        line.append(img);
    }
    const name = comment.author || (reply ? '未知用户' : '');
    line.append(comment.homepage_url ? link(name, comment.homepage_url, 'author-link') : element('span', 'author', name),
        element('span', 'date', comment.date));
    if (!reply && comment.ip_location) { line.append(element('span', 'ip', '来自: ' + comment.ip_location)); }
    return line;
}

function render_reply(comment: ViewerComment, bind: ViewerOptions['bind_image'], external: ExternalImage) {
    const reply = element('div', 'sub-comment');
    reply.append(author_line(comment, true, bind), safe_content(comment.content ?? '', bind, external));
    if (comment.reply_to_author) {
        const to = element('div', 'reply-to', '回复 ');
        to.append(comment.reply_to_homepage_url ? link(comment.reply_to_author, comment.reply_to_homepage_url, '') : comment.reply_to_author);
        reply.append(to);
    }
    return reply;
}

export function hydrate_viewer(container: HTMLElement, data: ReturnType<typeof prepare_viewer_post>, options: ViewerOptions) {
    const content = find(container, '#content');
    const external = external_images(container);
    const rail = find(container, '.viewer-rail-wrap');
    let open: { pop: HTMLElement; close(): void; toggle: HTMLButtonElement } | undefined;

    function pager(root: HTMLElement, change: (page: number) => void) {
        const prev = find<HTMLButtonElement>(root, '[data-step="-1"]');
        const next = find<HTMLButtonElement>(root, '[data-step="1"]');
        const toggle = find<HTMLButtonElement>(root, '[data-toggle]');
        const pop = find(root, '[data-pop]');
        const input = find<HTMLInputElement>(pop, 'input');
        const meta = find(pop, '.rail-jump-meta');
        let current = 1;
        function close() {
            pop.hidden = true;
            toggle.setAttribute('aria-expanded', 'false');
            open = undefined;
        }
        toggle.onclick = () => {
            const opening = pop.hidden;
            open?.close();
            if (opening) {
                open = { pop, close, toggle };
                pop.hidden = false;
                toggle.setAttribute('aria-expanded', 'true');
                input.value = String(current);
                input.focus();
                input.select();
            }
        };
        prev.onclick = () => change(current - 1);
        next.onclick = () => change(current + 1);
        function jump() {
            if (Number.isInteger(input.valueAsNumber) && input.checkValidity()) {
                toggle.focus();
                change(input.valueAsNumber);
            }
        }
        find(pop, '[data-jump]').onclick = jump;
        input.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); jump(); } };
        return (page: number, count: number, detail: string) => {
            current = page;
            prev.hidden = next.hidden = toggle.hidden = count <= 1;
            prev.disabled = page === 1;
            next.disabled = page === count;
            input.max = String(count);
            meta.textContent = `第 ${page} / ${count} 页${detail}`;
            toggle.setAttribute('aria-label', meta.textContent + '，跳转页码');
            if (root === rail) {
                find(root, '.rail-page-cur').textContent = String(page);
                find(root, '.rail-page-total').textContent = String(count);
            } else { toggle.textContent = `${page} / ${count}`; }
        };
    }

    const owner = find<HTMLButtonElement>(rail, '.rail-owner');
    const owner_indexes = new Set(data.owner_floor_indexes);
    const owner_floors = data.floor_list.filter(f => f.index !== undefined && owner_indexes.has(f.index));
    let visible = data.floor_list;
    const reply_pages = new Map<ViewerFloor, number>();

    function render_floor(floor: ViewerFloor) {
        const wrapper = element('div', 'floor');
        if (floor.index !== undefined) { wrapper.dataset.floor = String(floor.index); }
        const byline = element('div', 'author-line');
        byline.append(author_line(floor.comment, false, options.bind_image));
        wrapper.append(element('div', 'floor-index', `${floor.index ?? ''}楼`), byline,
            safe_content(floor.comment.content ?? '', options.bind_image, external));
        const replies = floor.sub_comment_list ?? [];
        if (replies.length) {
            const section = element('div', 'sub-comments');
            const list = element('div', 'reply-list');
            const count = Math.ceil(replies.length / 10);
            let update: ReturnType<typeof pager> | undefined;
            function show(page: number) {
                const start = (page - 1) * 10;
                list.replaceChildren(...replies.slice(start, start + 10).map(c => render_reply(c, options.bind_image, external)));
                update?.(page, count, ` · 共 ${replies.length} 条`);
            }
            if (count > 1) {
                const nav = element('nav', 'reply-nav');
                nav.setAttribute('aria-label', `第${floor.index ?? ''}楼的楼中楼翻页`);
                nav.innerHTML = `<div class="reply-bar">${step_button(-1)}<button class="reply-page-btn" type="button" data-toggle aria-expanded="false" title="跳转楼中楼页码"></button>${step_button(1)}</div>${jump_popover(true)}`;
                section.append(nav);
                update = pager(nav, page => {
                    open?.close();
                    reply_pages.set(floor, page);
                    show(page);
                    options.on_page_cleanup?.(content);
                });
            }
            show(reply_pages.get(floor) ?? 1);
            section.append(list);
            wrapper.append(section);
        }
        return wrapper;
    }

    const update_rail = pager(rail, page => render_page(page));
    function render_page(page: number, scroll = true) {
        open?.close();
        options.on_page_cleanup?.();
        const start = (page - 1) * 30;
        const floors = visible.slice(start, start + 30);
        content.replaceChildren(...floors.map(render_floor));
        const range = floors.length ? ` · ${floors[0].index ?? ''}–${floors[floors.length - 1].index ?? ''} 楼` : '';
        update_rail(page, Math.max(1, Math.ceil(visible.length / 30)), range);
        if (scroll) { window.scrollTo(0, 0); }
    }
    owner.onclick = () => {
        const active = owner.getAttribute('aria-pressed') !== 'true';
        owner.setAttribute('aria-pressed', String(active));
        visible = active ? owner_floors : data.floor_list;
        render_page(1);
    };
    find(rail, '.rail-top').onclick = () => window.scrollTo({ top: 0, behavior: 'smooth' });
    find(rail, '.rail-theme').onclick = () => options.on_theme_toggle?.();
    if (data.gallery?.length) {
        setup_gallery(container, data.gallery, options.bind_image, external, () => options.on_page_cleanup?.(container), floor => {
            const index = data.floor_list.findIndex(item => item.index === floor);
            if (index < 0) { return; }
            owner.setAttribute('aria-pressed', 'false');
            visible = data.floor_list;
            render_page(Math.floor(index / 30) + 1, false);
            content.querySelector(`[data-floor="${floor}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
        });
    }
    render_page(1, false);

    const events = new AbortController();
    document.addEventListener('click', event => {
        if (open && event.target instanceof Node && !open.pop.contains(event.target) && !open.toggle.contains(event.target)) {
            open.close();
        }
    }, { signal: events.signal });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && open) { open.toggle.focus(); open.close(); }
    }, { signal: events.signal });
    return () => {
        events.abort();
        options.on_page_cleanup?.();
        container.replaceChildren();
    };
}
