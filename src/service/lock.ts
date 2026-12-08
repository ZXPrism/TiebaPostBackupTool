import { open, type FileHandle } from 'node:fs/promises';
import { tryLock } from 'fs-native-extensions';

export async function acquire_server_lock(path: string): Promise<FileHandle> {
    // Keep this inode across restarts. Replacing or unlinking a locked file would
    // let another process acquire a lock on a different inode at the same path.
    const file = await open(path, 'a', 0o600);
    try {
        if (!tryLock(file.fd)) { throw new Error(`数据目录已被服务占用：${path}`); }
        await file.truncate(0);
        await file.writeFile(`pid=${process.pid}\n`);
        return file;
    } catch (error) {
        await file.close();
        throw error;
    }
}
