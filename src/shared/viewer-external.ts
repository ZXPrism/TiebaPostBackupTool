import { external_image_url } from './resource-url';
import { element } from './viewer-dom';

export type ExternalImage = (source: string, thumbnail?: boolean) => HTMLElement;

const tip = '这张图片来自非贴吧网站，不属于备份范畴，点击该按钮加载，如果失败，可能是因为链接失效';

/** Share successful loads between this reader's floors and gallery, never across archives. */
export function external_images(container: HTMLElement): ExternalImage {
    const loaded = new Map<string, HTMLImageElement>();
    return (source, thumbnail = false) => {
        const url = external_image_url(source);
        if (!url) { return element('span', '', '[图片地址无效]'); }
        const saved = loaded.get(url.href);
        if (saved) { return saved.cloneNode() as HTMLImageElement; }

        const box = element('span', thumbnail ? 'external-thumbnail' : 'external-image');
        box.dataset.externalUrl = url.href;
        const label = element('span', 'external-source', thumbnail ? '外站图片' : url.host);
        label.insertAdjacentHTML('afterbegin', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 2v14h14V5H5Zm1 12 4-5 2.5 3 3-4 3 6H6Z"/><circle cx="8.5" cy="8.5" r="1.5"/></svg>');
        box.append(label);
        // The gallery card is already a button. Open its slide before offering to load.
        if (thumbnail) {
            box.append(element('span', 'external-host', url.host));
            return box;
        }

        const button = element('button', 'external-load', '加载图片');
        button.type = 'button';
        const status = element('span', 'external-status');
        status.role = 'status';
        const hint = element('span', 'external-tip');
        for (const part of tip.split(/(?<=，)/)) { hint.append(element('span', '', part)); }
        box.append(button, hint, status);
        button.onclick = event => {
            event.preventDefault();
            button.disabled = true;
            button.textContent = '加载中…';
            status.textContent = '';
            const image = new Image();
            image.alt = '外站图片';
            image.referrerPolicy = 'no-referrer';
            image.onerror = () => {
                status.textContent = '加载失败，请重试';
                button.textContent = '加载图片';
                button.disabled = false;
            };
            image.onload = () => {
                image.onload = image.onerror = null;
                // Keep the cached image detached so it cannot retain a previously displayed page.
                loaded.set(url.href, image);
                container.querySelectorAll<HTMLElement>('[data-external-url]').forEach(other => {
                    if (other.dataset.externalUrl === url.href) {
                        other.replaceWith(image.cloneNode());
                    }
                });
            };
            image.src = url.href;
        };
        return box;
    };
}
