import { problems, type ErrorCode, type ProblemDetails } from '../shared/service-contract';
import { DiskSpaceError, QueueFullError, ServiceUnavailableError } from './queue';
import { TrafficLimitError, TrafficUnavailableError } from './traffic';

export class HttpProblem extends Error {
    constructor(readonly code: ErrorCode, detail: string, readonly headers: Record<string, string> = {}) { super(detail); }

    body(): ProblemDetails {
        const [status, title] = problems[this.code];
        return { type: 'urn:tieba-backup:error:' + this.code, title, status, detail: this.message, code: this.code };
    }
}

export function public_problem(error: unknown): HttpProblem {
    if (error instanceof HttpProblem) { return error; }
    if (error instanceof QueueFullError) { return new HttpProblem('queue_full', error.message); }
    if (error instanceof DiskSpaceError) { return new HttpProblem('disk_space', error.message); }
    if (error instanceof ServiceUnavailableError) { return new HttpProblem('service_unavailable', error.message); }
    if (error instanceof TrafficLimitError) { return new HttpProblem('traffic_limit', error.message); }
    if (error instanceof TrafficUnavailableError) {
        return new HttpProblem('traffic_unavailable', error.message, {
            'Retry-After': String(Math.max(1, Math.ceil(error.retry_after_ms / 1000))),
        });
    }
    return new HttpProblem('internal_error', '暂时无法完成请求，请稍后再试');
}
