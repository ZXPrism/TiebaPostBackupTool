import type { Post, ImageMap, Floor, GalleryImage, ExternalGalleryImage, CollectedGalleryImage } from './types';
import { decode_html, escape_html } from './html';
import { allowed_url, external_image_url } from './resource-url';

export class ImageHandler {
    private image_map: ImageMap = {};
    private image_counter: number = 1;
    public readonly avatar_only_urls = new Set<string>();
    public readonly gallery_only_urls = new Set<string>();
    private readonly pending_gallery_floors = new Map<GalleryImage, number>();

    /** Map body images first, then avatars and supplemental gallery entries, in reading order. */
    public process_images(floors: Floor[], guide: CollectedGalleryImage[]): Pick<Post, 'image_map' | 'gallery'> {
        this.image_map = {};
        this.image_counter = 1;
        this.avatar_only_urls.clear();
        this.gallery_only_urls.clear();
        this.pending_gallery_floors.clear();

        const external: ExternalGalleryImage[] = [];
        for (const floor of floors) {
            for (const comment of [floor.comment, ...(floor.sub_comment_list ?? [])]) {
                // Only rewrite image attributes. A URL in ordinary text or a link stays untouched.
                comment.content = comment.content.replace(/(<img\b[^>]*?\s)src=["']([^"']+)["']/g, (_match, prefix, source: string) => {
                    const url = decode_html(source);
                    if (!allowed_url(url)) {
                        const address = external_image_url(url);
                        if (!address) { throw new Error(`第 ${floor.index} 楼的图片地址无效`); }
                        if (comment === floor.comment) {
                            external.push({ external_url: address.href, visible: true, floor: floor.index });
                        }
                        return `${prefix}data-external-url="${escape_html(address.href)}" alt="[外站图片]"`;
                    }
                    this._add_to_image_map(url);
                    return `${prefix}src="./images/${this.image_map[url]}"`;
                });
            }
        }
        for (const floor of floors) {
            for (const comment of [floor.comment, ...(floor.sub_comment_list ?? [])]) {
                const url = comment.avatar_url;
                if (!url) { continue; }
                if (!this.image_map[url]) {
                    this.avatar_only_urls.add(url);
                    this._add_to_image_map(url);
                }
                comment.avatar_url = this.image_map[url];
            }
        }

        // Keep the guide's order, including hidden slides, and insert external images by floor.
        const gallery: GalleryImage[] = [];
        let next = 0;
        for (const { source_url, pending_floor, ...metadata } of guide) {
            const floor = metadata.floor ?? pending_floor;
            while (floor !== undefined && next < external.length && external[next].floor < floor) {
                gallery.push(external[next++]);
            }
            if (!this.image_map[source_url]) {
                this.gallery_only_urls.add(source_url);
                this._add_to_image_map(source_url);
            }
            const item = { ...metadata, image: this.image_map[source_url] };
            if (pending_floor !== undefined) { this.pending_gallery_floors.set(item, pending_floor); }
            gallery.push(item);
        }
        while (next < external.length) { gallery.push(external[next++]); }
        return { image_map: this.image_map, ...(gallery.length ? { gallery } : {}) };
    }

    public resolve_gallery_visibility(post: Post): void {
        if (!this.pending_gallery_floors.size) { return; }
        const contents = new Map(post.floor_list.map(f => [f.index, f.comment.content]));
        for (const item of post.gallery ?? []) {
            const floor = this.pending_gallery_floors.get(item);
            if (floor !== undefined && contents.get(floor)?.includes(` src="./images/${item.image}"`)) {
                item.visible = true;
                item.floor = floor;
            }
        }
    }

    /**
     * Add image URL to map with deduplication.
     */
    private _add_to_image_map(original_url: string): void {
        if (!this.image_map[original_url]) {
            const ext = this._get_extension(original_url);
            const new_name = `image_${this.image_counter++}.${ext}`;
            this.image_map[original_url] = new_name;
        }
    }

    /**
     * Get file extension from URL.
     */
    private _get_extension(url: string): string {
        // Preserve explicit extensions, including legacy Tieba GIF emoticons.
        const match = url.match(/\.([a-z]{3,4})(?:\?|$)/i);
        if (match) { return match[1]; }
        return url.includes('static.tieba.baidu.com') ? 'png' : 'jpg';
    }
}

/** Remap downloaded images and record their final filenames in first-use order. */
export function remap_image_names(post: Post, aliases: ReadonlyMap<string, string | null>): Set<string> {
    const reading_order = new Set<string>();
    const image_map = post.image_map || {};
    for (const [url, name] of Object.entries(image_map)) {
        const target = aliases.get(name);
        if (target === null) { delete image_map[url]; }
        else if (target) { image_map[url] = target; }
    }
    for (const floor of post.floor_list) {
        for (const comment of [floor.comment, ...(floor.sub_comment_list || [])]) {
            const avatar = comment.avatar_url && aliases.get(comment.avatar_url);
            if (avatar) {
                comment.avatar_url = avatar;
                reading_order.add(avatar);
            }
            comment.content = comment.content.replace(/<img\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi, tag =>
                tag.replace(/(\s+)([\w:-]+)(\s*=\s*)(["'])(.*?)\4/g, (attribute, space, name, equals, quote, value: string) => {
                    if (name.toLowerCase() !== 'src' || !value.startsWith('./images/')) { return attribute; }
                    const target = aliases.get(value.slice('./images/'.length));
                    if (!target) { return attribute; }
                    reading_order.add(target);
                    return `${space}${name}${equals}${quote}./images/${target}${quote}`;
                }));
        }
    }
    if (post.gallery) {
        post.gallery = post.gallery.filter(item => {
            if (item.external_url !== undefined) { return true; }
            const target = aliases.get(item.image);
            if (target === null) { return false; }
            item.image = target ?? item.image;
            reading_order.add(item.image);
            return true;
        });
        if (!post.gallery.length) { delete post.gallery; }
    }
    return reading_order;
}
