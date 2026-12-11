export function safe_image_name(name: unknown): name is string {
    return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !/[^A-Za-z0-9._-]/.test(name);
}

export function element<K extends keyof HTMLElementTagNameMap>(tag: K, class_name: string, text = '') {
    const el = document.createElement(tag);
    el.className = class_name;
    el.textContent = text;
    return el;
}

export function find<T extends HTMLElement = HTMLElement>(parent: HTMLElement, selector: string): T {
    const result = parent.querySelector<T>(selector);
    if (!result) { throw new Error(`Missing viewer control ${selector}`); }
    return result;
}
