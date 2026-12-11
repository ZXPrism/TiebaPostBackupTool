import { Post, ImageMap, Floor, Comment, GalleryImage, CollectedGalleryImage } from './types';
import { decode_html } from './html';

export class ImageHandler {
    private image_map: ImageMap = {};
    private image_counter: number = 1;
    public readonly avatar_only_urls = new Set<string>();
    public readonly gallery_only_urls = new Set<string>();
    private readonly pending_gallery_floors = new Map<GalleryImage, number>();
    /**
     * Extract all image URLs from post content and avatars.
     * Returns mapped image URLs.
     */
    public process_images(post_html: string, avatar_urls: string[], gallery_urls: string[] = []): ImageMap {
        this.image_map = {};
        this.image_counter = 1;
        this.avatar_only_urls.clear();
        this.gallery_only_urls.clear();
        this.pending_gallery_floors.clear();

        // Extract images from content
        const img_tags = post_html.match(/<img[^>]+>/g) || [];
        img_tags.forEach(img_tag => {
            const src_match = img_tag.match(/src=["']([^"']+)["']/);
            if (src_match) {
                this._add_to_image_map(decode_html(src_match[1]));
            }
        });

        // Add avatar URLs
        avatar_urls.forEach(url => {
            if (url && !this.image_map[url]) {
                this.avatar_only_urls.add(url);
                this._add_to_image_map(url);
            }
        });

        for (const url of gallery_urls) {
            if (!this.image_map[url]) {
                this.gallery_only_urls.add(url);
                this._add_to_image_map(url);
            }
        }
        return this.image_map;
    }

    public replace_gallery_urls(gallery: CollectedGalleryImage[]): GalleryImage[] {
        return gallery.map(({ source_url, pending_floor, ...metadata }) => {
            const item = { ...metadata, image: this.image_map[source_url] };
            if (pending_floor !== undefined) { this.pending_gallery_floors.set(item, pending_floor); }
            return item;
        });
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

    /**
     * Replace image URLs in HTML content with new names.
     */
    public replace_image_urls(html_content: string): string {
        return html_content.replace(/src=["']([^"']+)["']/g, (match, url: string) => {
            const new_name = this.image_map[decode_html(url)];
            if (new_name) {
                return `src="./images/${new_name}"`;
            }
            return match;
        });
    }

    /**
     * Replace avatar URLs in floor list with mapped filenames.
     */
    public replace_avatar_urls(floor_list: Floor[]): void {
        floor_list.forEach(floor => {
            // Replace main comment avatar URL
            if (floor.comment.avatar_url && this.image_map[floor.comment.avatar_url]) {
                floor.comment.avatar_url = this.image_map[floor.comment.avatar_url];
            }

            // Replace sub-comment avatar URLs
            if (floor.sub_comment_list) {
                floor.sub_comment_list.forEach((sub: Comment) => {
                    if (sub.avatar_url && this.image_map[sub.avatar_url]) {
                        sub.avatar_url = this.image_map[sub.avatar_url];
                    }
                });
            }
        });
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
