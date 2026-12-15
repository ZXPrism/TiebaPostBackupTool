import type { GalleryImage } from './types';
import type { ExternalImage } from './viewer-external';
import { element, find, safe_image_name } from './viewer-dom';

export function gallery_dialog(previous: string, next: string) {
    return `<dialog class="gallery-dialog" aria-label="图册">
        <div class="gallery-head"><div class="gallery-head-left"><h2>图册</h2><span class="gallery-tip">仅主楼图片</span></div>
            <button type="button" class="gallery-close" aria-label="关闭图册">×</button></div>
        <div class="gallery-body">
            <div class="gallery-grid-wrap"><div class="gallery-grid"></div></div>
            <div class="gallery-grid-foot" hidden>
                <button type="button" class="gallery-btn" data-prev>上一页</button><span aria-live="polite"></span>
                <button type="button" class="gallery-btn" data-next>下一页</button></div>
            <div class="gallery-stage-wrap" hidden>
                <div class="gallery-stage-main">
                    <button type="button" class="gallery-nav prev" aria-label="上一张">${previous}</button>
                    <div class="gallery-stage-viewport"></div>
                    <button type="button" class="gallery-nav next" aria-label="下一张">${next}</button></div>
                <div class="gallery-stage-foot"><div class="gallery-stage-meta" aria-live="polite"></div>
                    <div class="gallery-stage-actions">
                        <button type="button" class="gallery-btn" data-locate hidden></button>
                        <button type="button" class="gallery-btn" data-zoom aria-pressed="false">原尺寸</button>
                        <button type="button" class="gallery-btn" data-back>返回</button></div></div>
            </div>
        </div></dialog>`;
}

export function setup_gallery(container: HTMLElement, items: GalleryImage[],
    bind_image: (image: HTMLImageElement, name: string) => void, external: ExternalImage,
    cleanup: () => void, locate: (floor: number) => void) {
    const dialog = find<HTMLDialogElement>(container, '.gallery-dialog');
    const rail = find(container, '.rail-gallery');
    const grid_wrap = find(dialog, '.gallery-grid-wrap');
    const grid = find(grid_wrap, '.gallery-grid');
    const pager = find(dialog, '.gallery-grid-foot');
    const stage = find(dialog, '.gallery-stage-wrap');
    const viewport = find(stage, '.gallery-stage-viewport');
    const jump = find<HTMLButtonElement>(stage, '[data-locate]');
    const zoom = find(stage, '[data-zoom]');
    const back = find(stage, '[data-back]');
    const prev_page = find<HTMLButtonElement>(pager, '[data-prev]');
    const next_page = find<HTMLButtonElement>(pager, '[data-next]');
    const prev_slide = find<HTMLButtonElement>(stage, '.prev');
    const next_slide = find<HTMLButtonElement>(stage, '.next');
    const page_size = 30;
    const pages = Math.ceil(items.length / page_size);
    let page = 0;
    let index = 0;

    function picture(i: number, thumbnail: boolean) {
        const item = items[i];
        if (item.external_url !== undefined) { return external(item.external_url, thumbnail); }
        const img = document.createElement('img');
        img.alt = `图片 #${i + 1}`;
        img.loading = thumbnail ? 'lazy' : 'eager';
        img.decoding = 'async';
        if (safe_image_name(item.image)) { bind_image(img, item.image); }
        return img;
    }

    function label(item: GalleryImage, slide: boolean) {
        if (!item.visible) { return element('span', 'gallery-tag-hidden', '原贴不可见'); }
        return element('span', 'gallery-tag-floor', item.floor === undefined ? '' : `${slide ? '第 ' : ''}${item.floor} 楼`);
    }

    function show_grid(target: number) {
        page = target;
        viewport.replaceChildren();
        stage.hidden = true;
        grid_wrap.hidden = false;
        const start = page * page_size;
        grid.replaceChildren(...items.slice(start, start + page_size).map((item, offset) => {
            const i = start + offset;
            const card = element('button', 'gallery-card');
            card.type = 'button';
            const thumb = element('span', 'gallery-thumb');
            thumb.append(picture(i, true));
            const caption = element('span', 'gallery-caption');
            caption.append(element('span', 'gallery-order', '#' + (i + 1)), label(item, false));
            card.append(thumb, caption);
            card.onclick = () => { show_slide(i); back.focus(); };
            return card;
        }));
        grid_wrap.scrollTop = 0;
        pager.hidden = pages <= 1;
        prev_page.disabled = page === 0;
        next_page.disabled = page + 1 === pages;
        find(pager, 'span').textContent = `第 ${page + 1} / ${pages} 页`;
        cleanup();
    }

    function toggle_zoom() {
        zoom.setAttribute('aria-pressed', String(viewport.classList.toggle('actual-size')));
    }

    function show_slide(i: number) {
        index = i;
        const item = items[i];
        grid.replaceChildren();
        grid_wrap.hidden = pager.hidden = true;
        stage.hidden = false;
        viewport.classList.remove('actual-size');
        zoom.setAttribute('aria-pressed', 'false');
        viewport.replaceChildren(picture(i, false));
        viewport.scrollTo(0, 0);
        prev_slide.disabled = i === 0;
        next_slide.disabled = i + 1 === items.length;
        const meta = find(stage, '.gallery-stage-meta');
        meta.replaceChildren(element('span', '', `${i + 1} / ${items.length}`), label(item, true));
        if (item.width && item.height) { meta.append(element('span', '', `${item.width} × ${item.height}`)); }
        jump.hidden = !item.visible || item.floor === undefined;
        if (!jump.hidden) { jump.textContent = `定位到 ${item.floor} 楼`; }
        cleanup();
    }

    const open = () => {
        dialog.showModal();
        rail.setAttribute('aria-pressed', 'true');
        show_grid(0);
    };
    rail.onclick = find(container, '.header-gallery-btn').onclick = open;
    find(dialog, '.gallery-close').onclick = () => dialog.close();
    dialog.onclose = () => {
        if (dialog.open) { return; }
        rail.setAttribute('aria-pressed', 'false');
        grid.replaceChildren();
        viewport.replaceChildren();
        cleanup();
    };
    dialog.onclick = event => {
        if (event.target !== dialog) { return; }
        const r = dialog.getBoundingClientRect();
        if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) { dialog.close(); }
    };
    prev_page.onclick = () => show_grid(page - 1);
    next_page.onclick = () => show_grid(page + 1);
    prev_slide.onclick = () => show_slide(index - 1);
    next_slide.onclick = () => show_slide(index + 1);
    dialog.onkeydown = event => {
        if (stage.hidden) { return; }
        if (event.key === 'ArrowLeft') { event.preventDefault(); prev_slide.click(); }
        if (event.key === 'ArrowRight') { event.preventDefault(); next_slide.click(); }
    };
    zoom.onclick = toggle_zoom;
    viewport.onclick = event => { if (event.target instanceof HTMLImageElement) { toggle_zoom(); } };
    back.onclick = () => {
        show_grid(Math.floor(index / page_size));
        (grid.children[index % page_size] as HTMLButtonElement).focus();
    };
    jump.onclick = () => {
        const item = items[index];
        if (item.visible && item.floor !== undefined) { dialog.close(); locate(item.floor); }
    };
}
