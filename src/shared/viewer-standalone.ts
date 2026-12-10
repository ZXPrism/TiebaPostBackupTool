import { hydrate_viewer, next_theme, type prepare_viewer_post } from './viewer-core';

function mount(container: HTMLElement, post: ReturnType<typeof prepare_viewer_post>) {
    hydrate_viewer(container, post, {
        resolve_image: name => './images/' + name,
        on_theme_toggle: () => { document.documentElement.dataset.theme = next_theme(document.documentElement.dataset.theme); },
    });
}

Object.assign(globalThis, { __tpbt_viewer: mount });
