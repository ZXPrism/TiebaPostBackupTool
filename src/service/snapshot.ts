import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Post } from '../shared/types';
import type { Snapshot } from '../shared/service-contract';

export function create_snapshot(post: Post): Snapshot {
    return { floors: post.floor_list.slice(0, 5).map(({ index, comment }) => ({
        index, author: comment.author, date: comment.date, content: comment.content,
    })) };
}

export async function read_snapshot(directory: string): Promise<Snapshot> {
    return JSON.parse(await readFile(join(directory, 'snapshot.json'), 'utf8')) as Snapshot;
}
