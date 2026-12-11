import { hydrate_viewer, prepare_viewer_post, render_viewer_shell } from '../../shared/viewer-core';
import type { open_tar_archive } from './tar-reader';

export async function prepare_archive(archive: Awaited<ReturnType<typeof open_tar_archive>>, toggle_theme: () => void, signal: AbortSignal) {
    const root = document.createElement('div');
    root.innerHTML = render_viewer_shell(archive.post);
    const waiting = new Map<string, Set<HTMLImageElement>>();
    const opening_images = new Set<HTMLImageElement>();
    let ready!: () => void;
    const first_screen = new Promise<void>(resolve => { ready = resolve; });
    let indexed = false;

    // Keep native lazy loading for the page, but start decoding a few screens ahead
    // in both directions. Scrolling back can reuse the same page's object URLs.
    const ahead = new IntersectionObserver(entries => {
        for (const entry of entries) {
            if (!entry.isIntersecting) { continue; }
            const image = entry.target as HTMLImageElement;
            ahead.unobserve(image);
            if (image.loading === 'eager') { continue; }
            image.loading = 'eager';
            if (image.hasAttribute('src')) { void image.decode().catch(() => undefined); }
        }
    }, { rootMargin: (3 * window.innerHeight) + 'px 0px' });

    function finish_image(image: HTMLImageElement) {
        if (opening_images.delete(image) && !opening_images.size) { ready(); }
    }

    function decode_image(image: HTMLImageElement) {
        void image.decode().catch(() => undefined).then(() => finish_image(image));
    }

    function assign(image: HTMLImageElement, url: string) {
        image.src = url;
        if (image.loading === 'eager') { decode_image(image); }
    }

    function bind_image(image: HTMLImageElement, name: string) {
        const url = archive.resolve_image(name);
        if (url) { assign(image, url); }
        else if (!indexed) {
            const images = waiting.get(name) ?? new Set<HTMLImageElement>();
            images.add(image);
            waiting.set(name, images);
        }
        ahead.observe(image);
    }

    function cleanup(retained?: HTMLElement) {
        ahead.disconnect();
        if (!retained) {
            waiting.clear();
            archive.on_page_cleanup();
            return;
        }
        // A reply or gallery view changed. Keep URLs and pending images still used by the reader.
        for (const [name, images] of waiting) {
            for (const image of images) {
                if (!retained.contains(image)) { images.delete(image); }
            }
            if (!images.size) { waiting.delete(name); }
        }
        const urls = new Set<string>();
        for (const image of Array.from(retained.querySelectorAll('img'))) {
            if (image.src) { urls.add(image.src); }
            if (image.loading === 'lazy') { ahead.observe(image); }
        }
        archive.on_page_cleanup(urls);
    }

    let dispose: () => void;
    try {
        dispose = hydrate_viewer(root, prepare_viewer_post(archive.post), {
            bind_image, on_page_cleanup: cleanup, on_theme_toggle: toggle_theme,
        });
    } catch (error) { cleanup(); throw error; }

    // Measure the actual mobile/desktop layout before revealing it. The previous
    // screen stays usable while the opening viewport and its scroll buffer decode.
    root.className = 'tpbt-viewer reader-preparation';
    root.inert = true;
    document.body.append(root);
    for (const image of Array.from(root.querySelectorAll('img'))) {
        if (image.getBoundingClientRect().top >= window.innerHeight * 2) { continue; }
        opening_images.add(image);
        image.loading = 'eager';
        if (image.hasAttribute('src')) { decode_image(image); }
    }
    if (!opening_images.size) { ready(); }

    const complete = archive.index_images(name => {
        const images = waiting.get(name);
        if (!images) { return; }
        const url = archive.resolve_image(name);
        if (url) { for (const image of images) { assign(image, url); } }
        waiting.delete(name);
    }).then(() => {
        indexed = true;
        waiting.clear();
        for (const image of opening_images) {
            if (!image.hasAttribute('src')) { finish_image(image); }
        }
    });
    // Propagate a corrupt header immediately, even if its image was being awaited.
    signal.addEventListener('abort', ready, { once: true });
    try {
        await Promise.race([first_screen, complete.then(() => first_screen)]);
        signal.throwIfAborted();
    } catch (error) {
        dispose();
        throw error;
    } finally {
        signal.removeEventListener('abort', ready);
        root.remove();
        root.classList.remove('reader-preparation');
        root.inert = false;
    }
    return { root, complete, dispose };
}
