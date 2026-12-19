import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { JobQueue } from './queue';
import { config, project_dir } from './config';
import { compressed_file, negotiate_encoding } from './compression';
import { canonical_uuid, type HealthStatus } from '../shared/service-contract';
import { read_snapshot } from './snapshot';
import { archive_disposition } from './filename';
import { backup_summary, job_resource, list_jobs, post_id, post_resource } from './job-resources';
import { HttpProblem, public_problem } from './problem';
import { create_openapi_spec } from './openapi';
import { render_openapi_docs } from './openapi-docs';

const json_type = 'application/json; charset=utf-8';
const html_type = 'text/html; charset=utf-8';
const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'Location, Content-Disposition, Content-Length, Content-Encoding, Retry-After',
};

function send(response: ServerResponse, status: number, type: string, content: string): void {
    response.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(content) });
    response.end(response.req.method === 'HEAD' ? undefined : content);
}

function json(response: ServerResponse, status: number, data: unknown): void {
    send(response, status, json_type, JSON.stringify(data));
}

async function require_empty_body(request: IncomingMessage): Promise<void> {
    const too_large = new HttpProblem('payload_too_large', '请求内容超过 8192 字节');
    if (Number(request.headers['content-length']) > 8192) { request.resume(); throw too_large; }
    let size = 0;
    for await (const part of request.iterator({ destroyOnReturn: false })) {
        size += part.length;
        if (size > 8192) { request.resume(); throw too_large; }
    }
    if (size) { throw new HttpProblem('unexpected_body', '提交任务时请发送空请求体'); }
}

export function create_app(queue: JobQueue, base_path = config.base_path) {
    const spec = create_openapi_spec(base_path);
    const spec_json = JSON.stringify(spec);
    const docs = render_openapi_docs(spec);
    const routes = Object.entries(spec.paths).map(([path, item]) => ({
        path, segments: path.slice(1).split('/'), allow: item.post ? 'POST' : 'GET, HEAD',
    }));
    return createServer((request, response) => {
        const started = Date.now();
        const request_info = { method: request.method, path: request.url?.split('?')[0] };
        void queue.log('trace', 'http_request', request_info);
        response.once('finish', () => {
            const level = response.statusCode >= 500 ? 'error' : response.statusCode >= 400 ? 'warn' : 'info';
            void queue.log(level, 'http_response', { ...request_info, status: response.statusCode, duration_ms: Date.now() - started });
        });
        response.once('close', () => {
            if (!response.writableFinished) { void queue.log('warn', 'http_disconnected', { ...request_info, duration_ms: Date.now() - started }); }
        });
        response.setHeader('X-Content-Type-Options', 'nosniff');
        response.setHeader('Referrer-Policy', 'no-referrer');
        void handle(request, response).catch(error => {
            const problem = public_problem(error);
            if (problem.code === 'internal_error') { void queue.log('error', 'http_error', { ...request_info, error }); }
            if (response.headersSent) { response.destroy(); return; }
            response.setHeader('Cache-Control', 'no-store');
            for (const [key, value] of Object.entries(problem.headers)) { response.setHeader(key, value); }
            const data = problem.body();
            send(response, data.status, 'application/problem+json; charset=utf-8', JSON.stringify(data));
        });
    });

    async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url || '/', 'http://localhost');
        if (base_path && url.pathname === base_path && ['GET', 'HEAD'].includes(request.method || '')) {
            response.writeHead(308, { Location: base_path + '/' + url.search });
            response.end(); return;
        }
        if (!url.pathname.startsWith(base_path + '/')) { throw new HttpProblem('not_found', '页面不存在'); }
        const path = url.pathname.slice(base_path.length);
        if (path.startsWith('/api/v1/')) {
            response.setHeader('Cache-Control', 'no-store');
            for (const [key, value] of Object.entries(cors)) { response.setHeader(key, value); }
            if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
            const parts = path.slice('/api/v1/'.length).split('/');
            const route = routes.find(({ segments }) => segments.length === parts.length
                && segments.every((seg, i) => seg.startsWith('{') ? parts[i].length > 0 : seg === parts[i]));
            if (!route) { throw new HttpProblem('not_found', '接口不存在'); }
            if (!route.allow.split(', ').includes(request.method ?? '')) {
                throw new HttpProblem('method_not_allowed', '此接口不支持该请求方法', { Allow: route.allow });
            }
            if (parts[0] === 'backups') {
                return serve_backup(request, response, parts[1], parts[2]);
            }
            switch (route.path) {
                case '/docs':
                    response.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'");
                    response.setHeader('Cache-Control', 'no-cache');
                    send(response, 200, html_type, docs); return;
                case '/openapi.json':
                    response.setHeader('Cache-Control', 'no-cache');
                    send(response, 200, json_type, spec_json); return;
                case '/health': {
                    const { stopped, ...occupancy } = queue.health();
                    if (stopped) { throw new HttpProblem('service_unavailable', '服务正在停止'); }
                    json(response, 200, { status: 'ok', version: spec.info.version, queue: occupancy } satisfies HealthStatus); return;
                }
                case '/posts/{post_id}':
                    json(response, 200, post_resource(queue, post_id(parts[1]))); return;
                case '/posts/{post_id}/jobs': {
                    const id = post_id(parts[1]);
                    await require_empty_body(request);
                    const job = await queue.submit(String(id));
                    response.setHeader('Location', spec.servers[0].url + '/jobs/' + job.id);
                    json(response, 202, job_resource(job)); return;
                }
                case '/jobs':
                    json(response, 200, list_jobs(queue, url.searchParams)); return;
                case '/jobs/{job_id}': {
                    if (!canonical_uuid.test(parts[1])) { throw new HttpProblem('invalid_job_id', '任务 ID 无效'); }
                    const job = queue.get(parts[1]);
                    if (!job) { throw new HttpProblem('not_found', '任务不存在'); }
                    json(response, 200, job_resource(job)); return;
                }
            }
            throw new HttpProblem('not_found', '接口不存在');
        }
        const assets: Record<string, [string, string]> = {
            '/': ['src/service/web/index.html', 'text/html; charset=utf-8'],
            '/app.js': ['dist/service/web/app.js', 'text/javascript; charset=utf-8'],
            '/changelog.txt': ['CHANGELOG.txt', 'text/plain; charset=utf-8'],
            '/style.css': ['src/service/web/style.css', 'text/css; charset=utf-8'],
            '/viewer.css': ['src/shared/viewer.css', 'text/css; charset=utf-8'],
        };
        const asset = assets[path];
        if (!asset || (request.method !== 'GET' && request.method !== 'HEAD')) { throw new HttpProblem('not_found', '页面不存在'); }
        const file = join(project_dir, asset[0]);
        const content = request.method === 'GET' ? await readFile(file) : undefined;
        response.setHeader('Content-Length', content?.byteLength ?? (await stat(file)).size);
        response.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'");
        response.setHeader('Content-Type', asset[1]);
        response.end(content);
    }

    async function serve_backup(request: IncomingMessage, response: ServerResponse, id: string, resource?: string): Promise<void> {
        if (!canonical_uuid.test(id)) { throw new HttpProblem('invalid_backup_id', '备份 ID 无效'); }
        const job = queue.get(id);
        if (job?.status !== 'complete') { throw new HttpProblem('not_found', '备份不存在'); }
        if (!resource) {
            json(response, 200, { ...backup_summary(job), post_id: job.post_id, url: job.url }); return;
        }
        if (resource === 'snapshot') {
            json(response, 200, await read_snapshot(queue.directory(id))); return;
        }
        await queue.storage?.traffic?.check();
        response.setHeader('Vary', 'Accept-Encoding');
        const encoding = negotiate_encoding(request.headers['accept-encoding']);
        if (!encoding) { throw new HttpProblem('not_acceptable', '不支持请求指定的传输编码，可使用 gzip 或 identity'); }
        const is_post = resource === 'post';
        if (!is_post && job.archive) {
            if (!queue.storage) { throw new HttpProblem('storage_unavailable', '云存储未配置，暂时无法下载'); }
            const method = resource === 'archive' && request.method === 'HEAD' ? 'HEAD' : 'GET';
            const target = await queue.storage.url(job.archive, encoding, method, job.filename);
            if (resource === 'archive-url') { json(response, 200, { url: target }); return; }
            response.writeHead(302, { Location: target, 'Content-Length': 0 });
            response.end(); return;
        }
        if (resource === 'archive-url') {
            json(response, 200, { url: spec.servers[0].url + '/backups/' + id + '/archive' }); return;
        }
        const file = join(queue.directory(id), is_post ? 'post.json' : 'backup.tar');
        const sent_file = encoding === 'identity' ? file : await compressed_file(file, encoding);
        const info = await stat(sent_file);
        if (encoding !== 'identity') { response.setHeader('Content-Encoding', encoding); }
        if (!is_post) { response.setHeader('Content-Disposition', archive_disposition(job.filename)); }
        response.writeHead(200, { 'Content-Type': is_post ? json_type : 'application/x-tar', 'Content-Length': info.size });
        if (request.method === 'HEAD') { response.end(); return; }
        await pipeline(createReadStream(sent_file), response);
    }
}
