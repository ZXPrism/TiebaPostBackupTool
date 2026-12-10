import pkg from '../../package.json' with { type: 'json' };
import { failure_reasons, problems, statuses, uuid_pattern, type ErrorCode } from '../shared/service-contract';

type Schema = Record<string, unknown>;
const string = { type: 'string' };
const boolean = { type: 'boolean' };
const count = { type: 'integer', minimum: 0 };
const post_id = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const uuid = { type: 'string', pattern: uuid_pattern };
const timestamp = { type: 'string', format: 'date-time' };
const post_url = { type: 'string', pattern: '^https://tieba\\.baidu\\.com/p/[1-9][0-9]*$' };
const cursor = { type: 'string', pattern: '^[A-Za-z0-9_-]{82}$' };
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const array = (items: Schema) => ({ type: 'array', items });
const object = (properties: Record<string, Schema>, optional: string[] = []) => ({
    type: 'object', properties, required: Object.keys(properties).filter(key => !optional.includes(key)), additionalProperties: false,
});

const backup = { id: uuid, title: string, backup_date: timestamp, filename: string, floor_count: count, image_count: count };
const base = { id: uuid, post_id, url: post_url, created_at: timestamp, updated_at: timestamp };
const job_types = { queued: 'QueuedJob', running: 'RunningJob', complete: 'CompleteJob', failed: 'FailedJob' };
const comment = { author: string, date: string, content: string };
const schemas = {
    JobPhase: { type: 'string', enum: ['floors', 'replies', 'images', 'packaging', 'uploading'] },
    FailureReason: { type: 'string', enum: failure_reasons, description: 'Older failed jobs may report post_unavailable.' },
    ProgressCount: object({ current: count, total: count, complete: boolean }, ['total']),
    BackupSummary: object(backup),
    JobBase: object(base),
    QueuedJob: object({ ...base, status: { const: 'queued' } }),
    RunningJob: object({ ...base, status: { const: 'running' }, phase: ref('JobPhase'),
        overall: { ...count, maximum: 99 }, progress: ref('ProgressCount'), remaining_seconds: count }, ['progress', 'remaining_seconds']),
    CompleteJob: object({ ...base, status: { const: 'complete' }, backup: ref('BackupSummary') }),
    FailedJob: object({ ...base, status: { const: 'failed' }, failure_reason: ref('FailureReason') }, ['failure_reason']),
    ActiveJob: { oneOf: [ref('QueuedJob'), ref('RunningJob')] },
    Job: { oneOf: Object.values(job_types).map(ref), discriminator: { propertyName: 'status',
        mapping: Object.fromEntries(Object.entries(job_types).map(([key, name]) => [key, ref(name).$ref])) } },
    JobList: object({ items: array(ref('Job')), next_cursor: cursor }, ['next_cursor']),
    PostBackups: object({ post_id, url: post_url, backups: array(ref('BackupSummary')), active_job: ref('ActiveJob'),
        last_attempt_failed: boolean, failure_reason: ref('FailureReason') }, ['active_job', 'failure_reason']),
    HealthStatus: object({ status: { const: 'ok' }, version: string, queue: object({ running: boolean, queued: count, max_pending: count }) }),
    BackupDetail: object({ ...backup, post_id, url: post_url }),
    SnapshotFloor: object({ index: count, ...comment }),
    Snapshot: object({ floors: { ...array(ref('SnapshotFloor')), maxItems: 5 } }),
    Comment: object({ ...comment, is_guest: boolean, ip_location: string, avatar_url: string, homepage_url: string,
        reply_to_author: string, reply_to_homepage_url: string }, ['is_guest', 'ip_location', 'avatar_url', 'homepage_url', 'reply_to_author', 'reply_to_homepage_url']),
    Floor: object({ index: count, comment: ref('Comment'), sub_comment_list: array(ref('Comment')) }, ['sub_comment_list']),
    ImageMap: { type: 'object', additionalProperties: string },
    ExportedPost: object({ id: post_id, title: string, tieba_name: string, tieba_url: string, page_cnt: count,
        comment_cnt: count, floor_list: array(ref('Floor')), image_map: ref('ImageMap'), backup_date: timestamp }, ['image_map']),
    ArchiveUrl: object({ url: { type: 'string', format: 'uri-reference' } }),
    ErrorCode: { type: 'string', enum: Object.keys(problems) },
    ProblemDetails: object({ type: { type: 'string', format: 'uri' }, title: string, status: { type: 'integer' },
        detail: string, code: ref('ErrorCode') }),
};

const example_id = '550e8400-e29b-41d4-a716-446655440001';
const example_time = '2026-12-08T12:05:00.000Z';
const example_job = { id: example_id, post_id: 123, url: 'https://tieba.baidu.com/p/123', status: 'queued',
    created_at: example_time, updated_at: example_time };
const param = (name: string, location: 'path' | 'query' | 'header', schema: Schema, description: string) => ({
    name, in: location, required: location === 'path', schema, description,
});
const parameters = {
    post_id: param('post_id', 'path', post_id, 'Decimal integer from 1 to 9007199254740991, without leading zeros.'),
    backup_id: param('backup_id', 'path', uuid, 'UUID of a completed job.'),
    AcceptEncoding: param('Accept-Encoding', 'header', string, 'Supported representations are gzip and identity.'),
};
const parameter_ref = (name: keyof typeof parameters) => ({ $ref: '#/components/parameters/' + name });
const filters = [
    { ...param('status', 'query', { ...array({ type: 'string', enum: statuses }), minItems: 1 }, 'Comma-separated statuses. Empty segments are invalid.'), style: 'form', explode: false },
    { ...parameters.post_id, in: 'query' as const, required: false },
    param('limit', 'query', { type: 'integer', minimum: 1, maximum: 100, default: 50 }, 'Page size from 1 to 100, without leading zeros. Defaults to 50.'),
    param('cursor', 'query', cursor, 'Use next_cursor from the previous page with the same filters.'),
];
interface ApiResponse {
    description: string;
    content?: Record<string, { schema: Schema; example?: unknown }>;
    headers?: Record<string, { schema: Schema; description: string }>;
}
const header = (description: string, schema: Schema = string) => ({ description, schema });
const varies = { Vary: header('Accept-Encoding') };
const location = { Location: header('URL of the target resource.') };
const content = (schema: Schema, example?: unknown, media = 'application/json') => ({ [media]: { schema, example } });

function problem_response(code: ErrorCode, ...others: ErrorCode[]): ApiResponse {
    const [status, title] = problems[code];
    const codes = [code, ...others];
    const response: ApiResponse = {
        description: codes.map(key => `${key} (${problems[key][1]})`).join('; '),
        content: content(ref('ProblemDetails'), { type: 'urn:tieba-backup:error:' + code, status, title, code, detail: title }, 'application/problem+json'),
    };
    if (codes.includes('traffic_unavailable')) { response.headers = { 'Retry-After': header('Seconds until traffic monitoring can be retried.', count) }; }
    return response;
}

const method_not_allowed = (allow: string): ApiResponse => ({ ...problem_response('method_not_allowed'), headers: { Allow: header(allow) } });
const response_components = {
    InternalError: problem_response('internal_error'),
    ReadMethodNotAllowed: method_not_allowed('GET, HEAD'),
    InvalidBackupId: problem_response('invalid_backup_id'),
    NotFound: problem_response('not_found'),
    NotAcceptable: { ...problem_response('not_acceptable'), headers: varies },
    ArchiveUnavailable: problem_response('traffic_limit', 'traffic_unavailable', 'storage_unavailable'),
};
const response_ref = (name: keyof typeof response_components) => ({ $ref: '#/components/responses/' + name });
type Reference = { $ref: string };
export function resolve_component<T extends object>(entry: T | Reference, components: Record<string, T>): T {
    if (!('$ref' in entry)) { return entry; }
    return components[entry.$ref.slice(entry.$ref.lastIndexOf('/') + 1)];
}
type Responses = Record<string, ApiResponse | Reference>;
interface Operation {
    operationId: string;
    summary: string;
    responses: Responses;
}
type Parameter = ReturnType<typeof param> | Reference;
type PathItem = { parameters?: Parameter[]; get?: Operation; head?: Operation; post?: Operation; options: Operation };
function endpoint(id: string, summary: string, success: ApiResponse, errors: Responses = {},
    params: Parameter[] = [], method: 'get' | 'post' = 'get', redirect?: ApiResponse): PathItem {
    const responses: Responses = { [method === 'post' ? 202 : 200]: success, ...errors,
        405: method === 'get' ? response_ref('ReadMethodNotAllowed') : method_not_allowed('POST'), 500: response_ref('InternalError') };
    if (redirect) { responses[302] = redirect; }
    const operation = { operationId: id, summary, responses };
    const item: PathItem = { parameters: params.length ? params : undefined,
        options: { operationId: id + 'Options', summary: 'CORS preflight', responses: { 204: { description: 'Public cross-origin access allowed.' } } } };
    if (method === 'post') { item.post = operation; }
    else {
        item.get = operation;
        item.head = { ...operation, operationId: id + 'Head', responses: Object.fromEntries(Object.entries(responses).map(([status, entry]) => {
            const { description, headers } = resolve_component(entry, response_components);
            return [status, { description, headers }];
        })) };
    }
    return item;
}

export function create_openapi_spec(base_path: string) {
    const json = (schema: keyof typeof schemas, description: string, example?: unknown): ApiResponse => ({ description, content: content(ref(schema), example) });
    const backup_errors = { 400: response_ref('InvalidBackupId'), 404: response_ref('NotFound') };
    const gated_errors = { ...backup_errors, 406: response_ref('NotAcceptable'), 503: problem_response('traffic_limit', 'traffic_unavailable') };
    const archive_errors = { ...gated_errors, 503: response_ref('ArchiveUnavailable') };
    const backup_id = [parameter_ref('backup_id')];
    const gated = [...backup_id, parameter_ref('AcceptEncoding')];
    const paths: Record<string, PathItem> = {
        '/health': endpoint('health', 'Check service health and queue occupancy', json('HealthStatus', 'Service is running. Queue counts exclude terminal jobs.',
            { status: 'ok', version: pkg.version, queue: { running: false, queued: 0, max_pending: 20 } }), { 503: problem_response('service_unavailable') }),
        '/openapi.json': endpoint('openapi', 'Read the OpenAPI 3.1.0 contract', { description: 'Deployment-specific OpenAPI document.', content: content({ type: 'object' }) }),
        '/docs': endpoint('docs', 'Browse the API documentation', { description: 'Self-contained HTML reference.', content: content(string, undefined, 'text/html') }),
        '/posts/{post_id}': endpoint('getPost', 'Find completed backups and the active job', json('PostBackups',
            'Backups ordered by backup_date descending. last_attempt_failed is false while a job is active.'), { 400: problem_response('invalid_post_id') }, [parameter_ref('post_id')]),
        '/posts/{post_id}/jobs': endpoint('submitJob', 'Submit an empty request to start or join a backup job',
            { ...json('Job', 'Poll the job at Location. While the queue is open, submissions for the same post reuse its active job.', example_job), headers: location },
            { 400: problem_response('invalid_post_id', 'unexpected_body'), 413: problem_response('payload_too_large'),
                503: problem_response('service_unavailable', 'queue_full', 'disk_space', 'traffic_limit', 'traffic_unavailable') }, [parameter_ref('post_id')], 'post'),
        '/jobs': endpoint('listJobs', 'List jobs newest first, ordered by creation time and UUID', json('JobList', 'Use next_cursor for the next page.'),
            { 400: problem_response('invalid_post_id', 'invalid_status', 'invalid_limit', 'invalid_cursor') }, filters),
        '/jobs/{job_id}': endpoint('getJob', 'Poll a job by ID', json('Job', 'Current state of the job.', example_job),
            { 400: problem_response('invalid_job_id'), 404: response_ref('NotFound') }, [param('job_id', 'path', uuid, 'Canonical lowercase job UUID.')]),
        '/backups/{backup_id}': endpoint('getBackup', 'Read completed backup metadata', json('BackupDetail', 'Completed backup.'), backup_errors, backup_id),
        '/backups/{backup_id}/snapshot': endpoint('getSnapshot', 'Preview up to five main floors', json('Snapshot', 'Floor content contains HTML with archive-local image references.'), backup_errors, backup_id),
        '/backups/{backup_id}/post': endpoint('getExportedPost', 'Read the archived post as JSON',
            { ...json('ExportedPost', 'Same structured post as post.json inside the archive.'), headers: { ...varies, 'Content-Encoding': header('gzip when compressed.') } }, gated_errors, gated),
        '/backups/{backup_id}/archive': endpoint('getArchive', 'Download the TAR archive', { description: 'Local archive stream.',
            content: content({}, undefined, 'application/x-tar'), headers: { ...varies, 'Content-Disposition': header('Attachment with suggested filename.'), 'Content-Encoding': header('gzip when compressed.') } },
            archive_errors, gated, 'get', { description: 'Redirect to a short-lived signed COS URL for this HTTP method.', headers: { ...location, ...varies } }),
        '/backups/{backup_id}/archive-url': endpoint('getArchiveUrl', 'Resolve the archive download URL',
            { ...json('ArchiveUrl', 'Local archive path or short-lived signed COS GET URL.'), headers: varies }, archive_errors, gated),
    };
    return { openapi: '3.1.0', info: { title: 'Tieba Post Backup Tool API', version: pkg.version,
        description: 'Public API with wildcard CORS. Submit a post ID with an empty POST, then poll Location until the job is complete or failed. Use a completed job’s backup ID to preview or download the result. Errors use RFC 9457 problem details. OPTIONS returns 204 throughout the API.' },
        servers: [{ url: base_path + '/api/v1' }], paths, components: { schemas, parameters, responses: response_components } };
}
