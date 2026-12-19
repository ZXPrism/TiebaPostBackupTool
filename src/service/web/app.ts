import { next_theme } from '../../shared/viewer-core';
import { prepare_archive } from './archive-viewer';
import { changes_by_type, parse_changelog, type Release } from './changelog';
import { setup_snow } from './snow';
import { open_tar_archive } from './tar-reader';
import type { ActiveJob, ArchiveUrl, BackupSummary, HealthStatus, Job, JobList, PostBackups, ProblemDetails, QueuedJob, Snapshot } from '../../shared/service-contract';
import { parse_post_input } from '../../shared/post-url';
import { format_remaining_time, type ProgressCount } from '../../shared/progress';

function element<T extends HTMLElement>(id: string): T {
    const value = document.getElementById(id);
    if (!value) { throw new Error(`Missing element ${id}`); }
    return value as T;
}

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
    const result = document.createElement(tag);
    result.textContent = text;
    result.className = className;
    return result;
}

async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
    let response: Response;
    try { response = await fetch(path, { ...options, signal: AbortSignal.timeout(15000) }); }
    catch { throw new Error('暂时无法连接服务，请稍后查询'); }
    if (!response.ok) {
        const data = await response.json().catch(() => ({})) as Partial<ProblemDetails>;
        throw new Error(data.detail || data.title || '暂时无法完成请求，请稍后再试');
    }
    return response.json() as Promise<T>;
}

function setup_theme(): void {
    const button = element('theme-toggle');
    const labels = { auto: '自动（跟随系统）', light: '白天', dark: '黑夜' };
    const apply = (theme: keyof typeof labels) => {
        document.documentElement.dataset.theme = theme;
        button.title = '主题：' + labels[theme];
        button.setAttribute('aria-label', '当前主题：' + labels[theme] + '；点击切换');
    };
    try {
        const saved = localStorage.getItem('tpbt.theme');
        apply(saved === 'light' || saved === 'dark' ? saved : 'auto');
    } catch { apply('auto'); }
    button.addEventListener('click', () => {
        const next = next_theme(document.documentElement.dataset.theme);
        apply(next);
        try { localStorage.setItem('tpbt.theme', next); } catch { /* Storage may be disabled. */ }
    });
}

function setup_dialog(name: 'manual' | 'changelog'): HTMLDialogElement {
    const dialog = element<HTMLDialogElement>(name + '-dialog');
    element(name + '-close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', event => {
        if (event.target !== dialog) { return; }
        const { left, top, right, bottom } = dialog.getBoundingClientRect();
        if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) { dialog.close(); }
    });
    return dialog;
}

function render_release({ version, date, changes }: Release): HTMLElement {
    const entry = node('section');
    const heading = node('h3', 'v' + version);
    heading.append(node('time', date));
    const list = node('ul');
    for (const { type, parts } of changes_by_type(changes)) {
        const item = node('li');
        const badge = node('span', type, 'change-type');
        badge.dataset.type = type;
        const content = node('p');
        for (const part of parts) {
            if (typeof part === 'string') { content.append(part); continue; }
            const link = node('a', String(part.id));
            link.href = part.url;
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            link.title = '在贴吧查看原贴';
            content.append(link);
        }
        item.append(badge, content);
        list.append(item);
    }
    entry.append(heading, list);
    return entry;
}

function setup_changelog(): void {
    const dialog = setup_dialog('changelog');
    const body = element('changelog-body');
    let requested = false;
    element('changelog-open').addEventListener('click', async () => {
        dialog.showModal();
        body.scrollTop = 0;
        if (requested) { return; }
        requested = true;
        const status = node('p', '正在加载更新日志…');
        status.setAttribute('role', 'status');
        body.replaceChildren(status);
        try {
            const response = await fetch('./changelog.txt', { signal: AbortSignal.timeout(15000) });
            if (!response.ok) { throw new Error(); }
            const releases = parse_changelog(await response.text());
            if (!releases.length) { status.textContent = '暂无更新记录。'; return; }
            body.replaceChildren(...releases.map(render_release));
        } catch (error) {
            requested = false;
            status.textContent = error instanceof SyntaxError ? error.message : '更新日志加载失败，请重新打开试试。';
        }
    });
}

function sync_manual_backup_label(): void {
    const label = document.getElementById('manual-backup-label');
    if (label) { label.textContent = start.textContent; }
}

function setup_manual(): void {
    const dialog = setup_dialog('manual');
    const body = element('manual-body');
    const heading = element('manual-heading');
    const back = element<HTMLButtonElement>('manual-back');
    const footer = element('manual-foot');
    let pages: HTMLTemplateElement[] = [];
    const prev = element<HTMLButtonElement>('manual-prev');
    const next = element<HTMLButtonElement>('manual-next');
    let page = 0;
    const show = (index: number) => {
        if (index < 0 || index >= pages.length) { return; }
        page = index;
        body.replaceChildren(pages[page].content.cloneNode(true));
        sync_manual_backup_label();
        element('manual-page').textContent = `${page + 1} / ${pages.length}`;
        prev.disabled = page === 0;
        next.disabled = page === pages.length - 1;
    };
    function index() {
        pages = [];
        back.hidden = footer.hidden = true;
        heading.textContent = '使用说明';
        body.replaceChildren(element<HTMLTemplateElement>('manual-index').content.cloneNode(true));
    }
    body.addEventListener('click', event => {
        const entry = event.target instanceof Element && event.target.closest<HTMLButtonElement>('button[data-article]');
        if (!entry) { return; }
        pages = Array.from(document.querySelectorAll<HTMLTemplateElement>('template.manual-page'))
            .filter(template => template.dataset.article === entry.dataset.article);
        heading.textContent = entry.querySelector('.manual-list-title')?.textContent ?? '';
        back.hidden = false;
        footer.hidden = pages.length <= 1;
        show(0);
        back.focus();
    });
    back.addEventListener('click', () => {
        const article = pages[0]?.dataset.article;
        index();
        body.querySelector<HTMLButtonElement>(`[data-article="${article}"]`)?.focus();
    });
    element('manual-open').addEventListener('click', () => { index(); dialog.showModal(); });
    prev.addEventListener('click', () => show(page - 1));
    next.addEventListener('click', () => show(page + 1));
    document.addEventListener('keydown', event => {
        if (dialog.open && pages.length > 1 && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
            event.preventDefault();
            show(page + (event.key === 'ArrowLeft' ? -1 : 1));
        }
    });
}

const input = element<HTMLInputElement>('post-url');
const clear = element<HTMLButtonElement>('clear-input');
const post_bar = element('post-bar');
const start = element<HTMLButtonElement>('start-backup');
const message = element('message');
let selected: PostBackups | undefined;
let generation = 0;
let refreshing = false;
let poll_timer: number | undefined;
let starting = false;
let submitted_here = false;

function notify(text: string, kind: '' | 'error' | 'ok' = ''): void {
    message.textContent = text;
    message.dataset.kind = kind;
}

let max_pending: number | undefined;
let checking_health = false;
let position: { ahead: number; total: number } | undefined;
let queue_request: { id: string; token: number } | undefined;

function render_position(): void {
    const detail = element('queue-detail');
    detail.hidden = !position || selected?.active_job?.status !== 'queued';
    if (!position) { return; }
    const capacity = max_pending === undefined ? '' : `（当前队列 ${position.total}/${max_pending}）`;
    detail.textContent = position.ahead ? `前方还有 ${position.ahead} 个任务${capacity}` : '即将开始执行';
}

async function refresh_health(): Promise<void> {
    if (checking_health) { return; }
    checking_health = true;
    const chip = element('service-status');
    try {
        const { version, queue } = await api<HealthStatus>('api/v1/health');
        const count = Number(queue.running) + queue.queued;
        max_pending = queue.max_pending;
        chip.dataset.state = count ? 'busy' : 'idle';
        element('status-text').textContent = `${count ? '队列' : '队列空闲'} · ${count}/${max_pending}`;
        const label = element('app-version');
        label.textContent = 'v' + version;
        label.hidden = false;
    } catch {
        max_pending = undefined;
        chip.dataset.state = 'down';
        element('status-text').textContent = '服务暂不可用';
    } finally {
        chip.hidden = false;
        checking_health = false;
        render_position();
    }
}

async function refresh_position(active: QueuedJob): Promise<void> {
    if (queue_request?.id === active.id && queue_request.token === generation) { return; }
    const request = { id: active.id, token: generation };
    queue_request = request;
    let result: typeof position;
    try {
        const { items, next_cursor } = await api<JobList>('api/v1/jobs?status=queued,running&limit=100');
        if (!next_cursor && items.some(job => job.id === active.id && job.status === 'queued')) {
            const ahead = items.filter(job => job.status === 'running' || (job.status === 'queued' &&
                (job.created_at < active.created_at || (job.created_at === active.created_at && job.id < active.id)))).length;
            result = { ahead, total: items.length };
        }
    } catch { /* Queue position is optional when a complete listing is unavailable. */ }
    if (queue_request === request) { queue_request = undefined; }
    if (generation === request.token && selected?.active_job?.id === active.id && selected.active_job.status === 'queued') {
        position = result;
        render_position();
    }
}

function schedule_poll(): void {
    window.clearTimeout(poll_timer);
    if (selected?.active_job && !document.hidden && !starting) {
        poll_timer = window.setTimeout(() => { void refresh(); }, 2000);
    }
}

function display(post: PostBackups, completed = false): void {
    const previous = selected;
    if (post.active_job?.id !== previous?.active_job?.id || post.active_job?.status !== 'queued') { position = undefined; }
    selected = post;
    element('results').hidden = !element('local-viewer-section').hidden;
    element('results-title').textContent = '贴子 ' + post.post_id;
    element<HTMLAnchorElement>('post-link').href = post.url;
    start.textContent = post.backups.length ? '新建备份' : '开始备份';
    sync_manual_backup_label();
    if (post.active_job) { post_bar.hidden = false; }
    start.hidden = Boolean(post.active_job);
    start.disabled = starting;
    element('connection').textContent = '';
    const failed = submitted_here && post.last_attempt_failed && !post.active_job;
    element('last-failure').hidden = !failed;
    if (failed) {
        const reasons = { post_deleted: '贴子已被删除，无法备份。', post_hidden: '发贴用户被屏蔽，贴子被隐藏，无法备份。',
            post_unavailable: '贴子无法访问，可能已被删除或被屏蔽。请检查贴子链接或 ID。',
            disk_space: '服务器磁盘空间不足，暂时无法开始备份。', traffic_limit: '服务器日流量已达限额，请明日再试。' };
        element('failure-message').textContent = (post.failure_reason && reasons[post.failure_reason]) || '未知错误。请等待开发者修复（通常需要一天）。';
    }
    render_active(post.active_job);
    if (post.active_job?.status === 'queued') { void refresh_position(post.active_job); }
    if (post.backups !== previous?.backups) { render_backups(post.backups); }

    const prior_job = previous?.active_job;
    if (!post.active_job && (completed || (prior_job && post.backups.some(backup => backup.id === prior_job.id)))) {
        post_bar.hidden = true;
        notify('备份完成，已添加到下方列表。', 'ok');
    } else if (prior_job?.id !== post.active_job?.id || failed) { notify(''); }
}

const query = (id: number) => api<PostBackups>(`api/v1/posts/${id}`);

async function refresh(): Promise<void> {
    if (document.hidden) { return; }
    void refresh_health();
    if (!selected || starting || refreshing) { return; }
    const post = selected;
    const token = generation;
    refreshing = true;
    window.clearTimeout(poll_timer);
    try {
        let completed = false;
        if (post.active_job) {
            const job = await api<Job>(`api/v1/jobs/${post.active_job.id}`);
            if (token !== generation) { return; }
            if (job.status === 'queued' || job.status === 'running') {
                display({ ...post, active_job: job }); return;
            }
            completed = job.status === 'complete';
        }
        const result = await query(post.post_id);
        if (token !== generation) { return; }
        display(result, completed);
        if (post.active_job) { void refresh_health(); }
    } catch {
        if (token === generation) {
            element('connection').textContent = post.active_job ? '暂时无法更新，正在尝试恢复连接' : '暂时无法更新，请稍后重新查询';
        }
    } finally {
        if (token === generation) { refreshing = false; schedule_poll(); }
    }
}

async function lookup(id: number): Promise<void> {
    // A lookup of the same post must not discard its pending submission response.
    if (starting && selected?.post_id === id) { return; }
    document.body.classList.remove('before-query');
    const token = ++generation;
    window.clearTimeout(poll_timer);
    starting = false;
    refreshing = true;
    if (selected?.post_id !== id) {
        selected = undefined;
        submitted_here = false;
        position = undefined;
        element('results').hidden = true;
    }
    notify('正在查询…');
    void refresh_health();
    try {
        const result = await query(id);
        if (token !== generation) { return; }
        post_bar.hidden = false;
        notify('');
        display(result);
    } catch (error) { if (token === generation) { notify((error as Error).message, 'error'); } }
    finally {
        if (token === generation) { refreshing = false; schedule_poll(); }
    }
}

input.addEventListener('input', () => { clear.hidden = !input.value; });
clear.addEventListener('click', () => { input.value = ''; clear.hidden = true; input.focus(); });
element('backup-form').addEventListener('submit', event => {
    event.preventDefault();
    try { void lookup(parse_post_input(input.value).id); }
    catch (error) { notify((error as Error).message, 'error'); }
});
window.addEventListener('focus', () => { void refresh(); });
document.addEventListener('visibilitychange', () => {
    if (document.hidden) { window.clearTimeout(poll_timer); }
    else { void refresh(); }
});

start.addEventListener('click', async () => {
    if (!selected || selected.active_job || starting || post_bar.hidden) { return; }
    const post = selected;
    const token = ++generation;
    refreshing = false;
    starting = true;
    start.disabled = true;
    notify('');
    try {
        const job = await api<Job>(`api/v1/posts/${post.post_id}/jobs`, { method: 'POST' });
        if (token !== generation) { return; }
        submitted_here = true;
        if (job.status === 'queued' || job.status === 'running') {
            display({ ...post, active_job: job, last_attempt_failed: false, failure_reason: undefined });
        } else {
            const result = await query(post.post_id);
            if (token !== generation) { return; }
            display(result, job.status === 'complete');
        }
    } catch (error) { if (token === generation) { notify((error as Error).message, 'error'); } }
    finally {
        if (token === generation) { starting = false; start.disabled = false; schedule_poll(); void refresh_health(); }
    }
});

const phases = {
    floors: ['正在采集贴子', '楼层分页', '页'], replies: ['正在采集楼中楼', '全贴楼中楼', '条'],
    images: ['正在保存图片', '保存图片', '张'], packaging: ['正在整理备份', '整理备份', ''],
    uploading: ['正在上传备份', '上传备份', '字节'],
};
const steps = Array.from(document.querySelectorAll<HTMLElement>('#pipeline .step'));

function update_meter(name: 'overall' | 'phase', count?: ProgressCount): void {
    const bar = element<HTMLProgressElement>(name + '-bar');
    const fill = element(name + '-fill');
    if (count?.total !== undefined) {
        bar.max = Math.max(count.total, 1);
        bar.value = count.complete ? bar.max : count.current;
    } else { bar.removeAttribute('value'); }
    fill.classList.toggle('indeterminate', bar.position < 0);
    fill.style.transform = `scaleX(${Math.max(0, bar.position)})`;
}

function render_active(active?: ActiveJob): void {
    const panel = element('active-backup');
    panel.hidden = !active;
    if (!active) { return; }
    panel.dataset.status = active.status;
    const queued = active.status === 'queued';
    const checking = !queued && active.phase === 'floors' && !active.progress?.current;
    const title = element('active-title');
    const heading = queued ? '已进入队列，等待备份' : checking ? '正在检查贴子…' : phases[active.phase][0];
    if (title.textContent !== heading) { title.textContent = heading; }
    element('pipeline').hidden = queued;
    element('pending-track').hidden = !queued && !checking;
    element('meters').hidden = queued || checking;
    const eta = element('active-eta');
    eta.hidden = queued || checking || active.progress?.complete === true;
    render_position();
    if (queued) { return; }
    const current = steps.findIndex(step => step.dataset.phase === active.phase);
    steps.forEach((step, index) => {
        step.dataset.state = index === current ? 'current' : index < current ? 'done' : 'todo';
        if (index === current) { step.setAttribute('aria-current', 'step'); } else { step.removeAttribute('aria-current'); }
    });
    if (checking) { return; }
    const [, label, unit] = phases[active.phase];
    element('overall-detail').textContent = active.overall + '%';
    update_meter('overall', { current: active.overall, total: 100, complete: false });
    element('phase-label').textContent = label;
    const count = active.progress;
    element('phase-detail').textContent = !count ? '处理中…' : active.phase === 'uploading' && count.total !== undefined
        ? `${(count.current / 1048576).toFixed(1)} / ${(count.total / 1048576).toFixed(1)} MB${count.complete ? ' · 已完成' : ''}`
        : count.total === undefined ? `已处理 ${count.current} ${unit}，总量待确认`
        : `${count.current} / ${count.complete || ['images', 'uploading'].includes(active.phase) ? '' : '约 '}${count.total} ${unit}${count.complete ? ' · 已完成' : ''}`;
    update_meter('phase', count);
    eta.textContent = active.remaining_seconds !== undefined ? '预计剩余' + format_remaining_time(active.remaining_seconds)
        : active.phase === 'packaging' ? '暂无法估算' : '估算中…';
}

/** Parse in an inert template and insert only text; no image or other resource enters the document. */
function snapshot_text(html: string): string {
    const template = document.createElement('template');
    template.innerHTML = html;
    template.content.querySelectorAll('script,style,iframe,object,embed,svg,math,link,meta,base').forEach(el => el.remove());
    template.content.querySelectorAll('img').forEach(img => img.replaceWith(img.getAttribute('alt') || '[图片]'));
    template.content.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    template.content.querySelectorAll('p,div,li').forEach(el => el.append('\n'));
    return template.content.textContent?.trim() || '（无文字内容）';
}

function preview(backup: BackupSummary): HTMLDetailsElement {
    const details = node('details', '', 'snapshot-details');
    details.append(node('summary', '文字预览'));
    const content = node('div', '', 'snapshot-body');
    details.append(content);
    let loaded = false;
    let loading = false;
    details.addEventListener('toggle', () => {
        if (!details.open || loaded || loading) { return; }
        loading = true;
        content.textContent = '正在读取…';
        void api<Snapshot>(`api/v1/backups/${backup.id}/snapshot`).then(snapshot => {
            content.replaceChildren(node('p', '正文节选 · 前 5 楼，不加载图片', 'snapshot-note'));
            for (const floor of snapshot.floors) {
                const section = node('section', '', 'snapshot-floor');
                section.append(node('p', `${floor.index} 楼 · ${floor.author} · ${floor.date}`, 'snapshot-floor-meta'),
                    node('p', snapshot_text(floor.content), 'snapshot-floor-text'));
                content.append(section);
            }
            loaded = true;
        }).catch(() => { content.textContent = '暂时无法读取预览，请稍后重新展开。'; })
            .finally(() => { loading = false; });
    });
    return details;
}

function format_time(iso: string): string {
    const date = new Date(iso);
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function backup_card(backup: BackupSummary): HTMLElement {
    const card = node('article', '', 'backup-card');
    const top = node('div', '', 'backup-top');
    const info = node('div', '', 'backup-info');
    const meta = node('p', '', 'backup-meta');
    const date = node('time', format_time(backup.backup_date));
    date.dateTime = backup.backup_date;
    meta.append(date, ` · ${backup.floor_count} 楼 · ${backup.image_count} 图`);
    info.append(node('h4', backup.title, 'backup-title'), meta);
    const actions = node('div', '', 'backup-actions');
    const button = node('button', '下载备份结果', 'btn btn-secondary btn-sm');
    button.type = 'button';
    const error_line = node('p', '', 'card-error');
    error_line.setAttribute('role', 'status');
    button.addEventListener('click', async () => {
        error_line.textContent = '';
        button.disabled = true;
        button.textContent = '准备中…';
        try {
            const { url } = await api<ArchiveUrl>(`api/v1/backups/${backup.id}/archive-url`);
            if (!card.isConnected) { return; }
            const link = node('a');
            link.href = url;
            link.download = backup.filename;
            document.body.append(link);
            link.click();
            link.remove();
        } catch (error) { error_line.textContent = (error as Error).message; }
        finally { button.disabled = false; button.textContent = '下载备份结果'; }
    });
    actions.append(button);
    top.append(info, actions);
    card.append(top, error_line, preview(backup));
    return card;
}

let cards = new Map<string, { summary: string; card: HTMLElement }>();

function render_backups(backups: BackupSummary[]): void {
    const list = element('backups');
    if (!backups.length) {
        if (!list.firstElementChild?.classList.contains('empty-state')) {
            list.replaceChildren(node('div', '暂无已完成的备份。', 'empty-state'));
        }
        cards.clear();
        return;
    }
    // Insert new backups in order, keeping existing cards, open previews and focus intact.
    const next: typeof cards = new Map();
    let cursor = list.firstElementChild;
    for (const backup of backups) {
        const summary = JSON.stringify(backup);
        const saved = cards.get(backup.id);
        const entry = saved?.summary === summary ? saved : { summary, card: backup_card(backup) };
        next.set(backup.id, entry);
        if (entry.card !== cursor) { list.insertBefore(entry.card, cursor); }
        cursor = entry.card.nextElementSibling;
    }
    while (cursor) {
        const obsolete = cursor;
        cursor = cursor.nextElementSibling;
        obsolete.remove();
    }
    cards = next;
}

function setup_reader(): void {
    const section = element('local-viewer-section');
    const lookup_block = element('lookup-block');
    const open = element<HTMLButtonElement>('viewer-open');
    const picker = element<HTMLInputElement>('tar-input');
    const overlay = element('drop-overlay');
    const error_line = element('reader-error');
    const mount = element('viewer-mount');
    type Reader = Awaited<ReturnType<typeof prepare_archive>> & { filename: string; controller: AbortController; scroll: number };
    // Keep prior readers only while a replacement is being validated.
    const readers: Reader[] = [];
    let opening: AbortController | undefined;
    let was_centered = false;
    let lookup_scroll = 0;

    function display_reader(next: Reader | undefined, scroll: number) {
        mount.replaceChildren(...(next ? [next.root] : []));
        element('reader-filename').textContent = next?.filename ?? '';
        error_line.textContent = '';
        section.hidden = !next;
        lookup_block.hidden = Boolean(next);
        element('results').hidden = Boolean(next) || !selected;
        document.body.classList.toggle('before-query', !next && was_centered && !selected);
        document.body.classList.toggle('viewer-active', Boolean(next));
        open.setAttribute('aria-pressed', String(Boolean(next)));
        (next ? element('reader-close') : open).focus({ preventScroll: true });
        window.scrollTo(0, scroll);
    }

    function report(error: unknown) {
        const text = error instanceof Error ? error.message : '无法打开备份文件。';
        if (section.hidden) { notify(text, 'error'); }
        else { error_line.textContent = text; }
    }

    function discard(old: Reader[]) {
        for (const view of old) {
            view.controller.abort();
            view.dispose();
        }
    }

    async function index_reader(next: Reader) {
        try { await next.complete; }
        catch (error) {
            if (next.controller.signal.aborted) { return; }
            const visible = readers.at(-1) === next;
            discard(readers.splice(readers.indexOf(next), 1));
            if (visible) {
                const previous = readers.at(-1);
                display_reader(previous, previous?.scroll ?? lookup_scroll);
                report(error);
            }
            return;
        }
        if (!next.controller.signal.aborted) { discard(readers.splice(0, readers.indexOf(next))); }
    }

    async function open_file(file: File) {
        opening?.abort();
        const controller = new AbortController();
        opening = controller;
        try {
            const archive = await open_tar_archive(file, controller.signal);
            controller.signal.throwIfAborted();
            const view = await prepare_archive(archive, () => element('theme-toggle').click(), controller.signal);
            if (controller.signal.aborted) { view.dispose(); return; }
            const next: Reader = { ...view, filename: file.name, controller, scroll: 0 };
            const current = readers.at(-1);
            if (current) { current.scroll = window.scrollY; }
            else {
                was_centered = document.body.classList.contains('before-query');
                lookup_scroll = window.scrollY;
            }
            readers.push(next);
            display_reader(next, 0);
            void index_reader(next);
        } catch (error) {
            if (!controller.signal.aborted) { report(error); }
        } finally {
            if (opening === controller) { opening = undefined; }
        }
    }

    element('reader-close').addEventListener('click', () => {
        opening?.abort();
        discard(readers.splice(0));
        display_reader(undefined, lookup_scroll);
    });
    function choose() { picker.value = ''; picker.click(); }
    open.addEventListener('click', choose);
    element('reader-switch').addEventListener('click', choose);
    picker.addEventListener('change', () => {
        const file = picker.files?.[0];
        picker.value = '';
        if (file) { void open_file(file); }
    });
    let drag_depth = 0;
    // Browsers can expose images dragged from the page as files as well.
    const page_drag_type = 'application/x-tpbt-page-drag';
    window.addEventListener('dragstart', event => event.dataTransfer?.setData(page_drag_type, '1'));
    function is_external_file_drag(transfer: DataTransfer | null): transfer is DataTransfer {
        return !!transfer && transfer.types.includes('Files') && !transfer.types.includes(page_drag_type);
    }
    window.addEventListener('dragenter', event => {
        if (!is_external_file_drag(event.dataTransfer)) { return; }
        event.preventDefault();
        drag_depth++;
        overlay.hidden = false;
    });
    window.addEventListener('dragover', event => {
        if (is_external_file_drag(event.dataTransfer)) {
            event.preventDefault();
            event.dataTransfer.dropEffect = 'copy';
        }
    });
    window.addEventListener('dragleave', () => {
        drag_depth = Math.max(0, drag_depth - 1);
        if (!drag_depth) { overlay.hidden = true; }
    });
    window.addEventListener('drop', event => {
        drag_depth = 0;
        overlay.hidden = true;
        if (!is_external_file_drag(event.dataTransfer)) { return; }
        event.preventDefault();
        const file = event.dataTransfer.files[0];
        if (file) { void open_file(file); }
    });
}

setup_theme();
setup_snow(element('snow-toggle'), element('backup-form'));
setup_changelog();
setup_manual();
setup_reader();
void refresh_health();
