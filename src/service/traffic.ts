import { monitor } from 'tencentcloud-sdk-nodejs-monitor';
import { setTimeout as delay } from 'node:timers/promises';
import type { GetMonitorDataResponse } from 'tencentcloud-sdk-nodejs-monitor/tencentcloud/services/monitor/v20180724/monitor_models';
import type { CosConfig } from './storage';
import type { ServiceConfig } from './config';

const failure_ttl_ms = 15000;

export class TrafficLimitError extends Error {
    constructor() { super('服务器日流量已达限额'); }
}
export class TrafficUnavailableError extends Error {
    constructor(readonly retry_after_ms = failure_ttl_ms) { super('暂时无法核实服务器流量，请稍后再试'); }
}
export interface TrafficGate {
    check(): Promise<void>;
    /** Check the quota and bound a new link to the monitoring window and Beijing day. */
    expires_seconds(requested: number): Promise<number>;
}

const day_ms = 86400000;
const offset_ms = 8 * 3600000;
export function traffic_day(now: number): number {
    return Math.floor((now + offset_ms) / day_ms) * day_ms - offset_ms;
}

type UsageReader = (start: number, end: number) => Promise<number>;
type Log = (level: 'info' | 'error', event: string, detail: unknown) => Promise<void>;
type Usage = { day: number; bytes: number; failed: boolean };

/** Read-on-demand, shared by admission and downloads; no monitoring calls when idle. */
export class DailyTrafficGate implements TrafficGate {
    private cached?: Usage & { checked_at: number };
    private pending?: Promise<Usage>;
    constructor(private readonly limit: number, private readonly interval: number,
        private readonly read: UsageReader, private readonly log: Log, private readonly now = Date.now,
        private readonly sleep: (ms: number) => Promise<void> = delay) {}

    async check(): Promise<void> { await this.check_window(); }

    expires_seconds(requested: number): Promise<number> { return this.check_window(requested); }

    private async check_window(requested?: number): Promise<number> {
        let now = this.now();
        for (;;) {
            const day = traffic_day(now);
            const until_midnight = day + day_ms - now;
            const cached = this.cached;
            const ttl = cached?.failed ? Math.min(this.interval, failure_ttl_ms) : this.interval;
            if (cached && cached.day === day && now >= cached.checked_at && now - cached.checked_at < ttl) {
                const remaining = Math.min(cached.checked_at + ttl - now, until_midnight);
                if (cached.failed) { throw new TrafficUnavailableError(remaining); }
                if (cached.bytes >= this.limit) { throw new TrafficLimitError(); }
                if (requested === undefined) { return 0; }
                const seconds = Math.floor(remaining / 1000);
                if (seconds >= 1) { return Math.min(requested, seconds); }
            }
            if (requested !== undefined && until_midnight < 1000) {
                // Refreshing today's quota cannot extend a URL past midnight.
                await this.sleep(until_midnight);
                now = this.now();
                continue;
            }
            const pending = this.pending ??= this.refresh(day, now);
            try {
                const usage = await pending;
                now = this.now();
                // Publish once and use the same instant to evaluate even a one-second window.
                if (this.pending === pending) { this.cached = { ...usage, checked_at: now }; }
            } finally {
                if (this.pending === pending) { this.pending = undefined; }
            }
        }
    }

    private async refresh(day: number, checked_at: number): Promise<Usage> {
        let bytes = this.cached?.day === day ? this.cached.bytes : 0;
        try {
            const observed = await this.read(day, checked_at);
            if (!Number.isFinite(observed) || observed < 0) { throw new Error('无效流量数据'); }
            bytes = Math.max(bytes, observed);
            await this.log('info', 'cos_daily_traffic', { bytes, limit: this.limit,
                day: new Date(day + offset_ms).toISOString().slice(0, 10), limited: bytes >= this.limit });
            return { day, bytes, failed: false };
        } catch (error) {
            // Never log raw SDK errors: they may carry credentials or signed headers.
            const code = (error as { code?: unknown })?.code;
            await this.log('error', 'cos_traffic_unavailable', {
                code: typeof code === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(code) ? code : 'Unknown',
            });
            return { day, bytes, failed: true };
        }
    }
}

export function sum_traffic(data: GetMonitorDataResponse, bucket: string, start: number, end: number): number {
    if (data.MetricName !== 'InternetTraffic' || data.Period !== 300 || !Array.isArray(data.DataPoints)) {
        throw new Error('无效 COS 监控响应');
    }
    // A successful empty response means no published samples yet (including an idle bucket).
    if (data.DataPoints.length === 0) { return 0; }
    if (data.DataPoints.length !== 1) { throw new Error('COS 监控实例不匹配'); }
    const point = data.DataPoints[0];
    if (!point.Dimensions?.some(value => value.Name === 'bucket' && value.Value === bucket)
        || !Array.isArray(point.Timestamps) || !Array.isArray(point.Values)
        || point.Timestamps.length !== point.Values.length) { throw new Error('无效 COS 监控数据点'); }
    let total = 0;
    const seen = new Set<number>();
    for (let index = 0; index < point.Timestamps.length; index++) {
        const timestamp = point.Timestamps[index];
        const value = point.Values[index];
        if (!Number.isFinite(timestamp) || !Number.isFinite(value) || value < 0 || seen.has(timestamp)) {
            throw new Error('无效 COS 监控数值');
        }
        seen.add(timestamp);
        if (timestamp * 1000 >= start && timestamp * 1000 <= end) { total += value; }
    }
    return total;
}

export function create_traffic_gate(options: CosConfig, settings: ServiceConfig['cos'], log: Log): DailyTrafficGate {
    const client = new monitor.v20180724.Client({
        credential: { secretId: options.secret_id, secretKey: options.secret_key },
        // COS monitoring is centralized in Guangzhou regardless of the bucket's region.
        region: 'ap-guangzhou', profile: { httpProfile: { reqTimeout: Math.min(10, settings.request_timeout_ms / 1000) } },
    });
    return new DailyTrafficGate(settings.daily_traffic_limit_bytes, settings.traffic_check_interval_ms, async (start, end) => {
        const data = await client.GetMonitorData({ Namespace: 'QCE/COS', MetricName: 'InternetTraffic', Period: 300,
            Instances: [{ Dimensions: [{ Name: 'bucket', Value: options.bucket }] }],
            StartTime: new Date(start).toISOString(), EndTime: new Date(end).toISOString(),
        });
        return sum_traffic(data, options.bucket, start, end);
    }, log);
}
