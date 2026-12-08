import { open, type FileHandle } from 'node:fs/promises';
import { tryLock } from 'fs-native-extensions';

/** Older services wrote a bare PID and did not acquire an advisory lock. */
function legacy_owner_alive(contents: string): boolean {
    if (!/^[1-9]\d*$/.test(contents)) { return false; }
    const pid = Number(contents);
    if (pid === process.pid || pid > 0x7fffffff) { return false; }
    try { process.kill(pid, 0); }
    catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH') { return false; }
        if (code !== 'EPERM') { throw error; }
    }
    return true;
}

export async function acquire_server_lock(path: string): Promise<FileHandle> {
    // Keep this inode across restarts. Replacing or unlinking a locked file would
    // let another process acquire a lock on a different inode at the same path.
    for (;;) {
        const file = await open(path, 'a+', 0o600);
        try {
            if (!tryLock(file.fd) || legacy_owner_alive(await file.readFile('utf8'))) {
                throw new Error(`数据目录已被服务占用：${path}`);
            }
            // An older service may have unlinked its PID file while exiting.
            if ((await file.stat()).nlink > 0) {
                await file.truncate(0);
                await file.writeFile(`pid=${process.pid}\n`);
                return file;
            }
        } catch (error) {
            await file.close();
            throw error;
        }
        await file.close();
    }
}
