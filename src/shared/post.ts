import type { Post, Floor, CollectedGalleryImage } from './types';
import { ImageHandler } from './image_handler';

/** Preserve the plugin's traversal order, image names, and JSON schema. */
export function finalize_post(
    metadata: Omit<Post, 'floor_list' | 'image_map' | 'gallery'>,
    floors: Floor[],
    images = new ImageHandler(),
    gallery: CollectedGalleryImage[] = [],
): Post {
    return { ...metadata, floor_list: floors, ...images.process_images(floors, gallery) };
}
