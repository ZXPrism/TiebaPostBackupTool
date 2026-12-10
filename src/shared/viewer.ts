import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExportedPost } from './types';
import { escape_html } from './html';
import { prepare_viewer_post, render_viewer_shell } from './viewer-core';

const styles = readFileSync(join(import.meta.dirname, 'viewer.css'), 'utf8');
const script = readFileSync(join(import.meta.dirname, '../../dist/shared/viewer-standalone.js'), 'utf8')
    .replace(/<\/script/gi, '<\\/script');

export function create_viewer_html(post: ExportedPost): string {
    const json_data = JSON.stringify(prepare_viewer_post(post)).replace(/</g, '\\u003c');
    return `<!doctype html>
<html lang="zh-CN" data-theme="auto">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${escape_html(post.title)} - Tieba Backup</title>
    <style>${styles}</style>
</head>
<body class="standalone-viewer">
    <main class="tpbt-viewer">${render_viewer_shell(post)}</main>
    <script>
        ${script}
        try {
            const post = ${json_data};
            globalThis.__tpbt_viewer(document.querySelector('.tpbt-viewer'), post);
        } catch (error) {
            const message = document.createElement('p');
            message.className = 'viewer-error';
            message.textContent = 'Error rendering post: ' + (error?.message ?? error);
            document.getElementById('content').replaceChildren(message);
        }
    </script>
</body>
</html>`;
}
