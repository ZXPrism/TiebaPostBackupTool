import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { data_dir, config } from '../src/service/config';
import { create_runner } from '../src/service/worker';
import { live_regression_report } from '../src/shared/regression';
import { parse_post_url, type Job } from '../src/service/model';
import type { Post } from '../src/shared/types';

const args = process.argv.slice(2);
if (args.some(arg => arg.startsWith('--') && !['--normalize-images', '--strict'].includes(arg))
    || args.filter(arg => !arg.startsWith('--')).length > 1) {
    throw new Error('用法: npm run regression:live -- [tests/regression/post.json] [--normalize-images] [--strict]');
}
const baseline_path = args.find(arg => !arg.startsWith('--'));
const baseline = JSON.parse(await readFile(baseline_path ?? 'tests/regression/post.json', 'utf8')) as Post;
if (!baseline_path) {
    // The historical plugin export predates galleries. Compare live runs to the same
    // floor baseline plus the independently verified slide index for this thread.
    const supplement = JSON.parse(await readFile('tests/regression/live-gallery.json', 'utf8')) as Pick<Post, 'image_map' | 'gallery'>;
    baseline.gallery = supplement.gallery;
    baseline.image_map = { ...baseline.image_map, ...supplement.image_map };
}
const post = parse_post_url(String(baseline.id));
const now = new Date().toISOString();
const id = randomUUID();
const directory = join(data_dir, 'regression', id);
await mkdir(directory, { recursive: true });
const job: Job = {
    id, post_id: post.id, url: post.url, status: 'running',
    created_at: now, updated_at: now, progress: { stage: '开始回归' },
};
const controller = new AbortController();
const timer = setTimeout(() => controller.abort(new Error(`回归运行超过 ${config.job_timeout_ms / 60000} 分钟，已中止`)), config.job_timeout_ms);
const interrupt = () => controller.abort(new Error('回归收到终端中断信号，已中止'));
process.once('SIGINT', interrupt);
process.once('SIGTERM', interrupt);
try {
    console.log('采集后端: API');
    await create_runner()(job, directory, async progress => {
        console.log(progress.stage, progress.total ? `${progress.current}/${progress.total}` : '');
    }, controller.signal);
    const actual = JSON.parse(await readFile(join(directory, 'post.json'), 'utf8')) as Post;
    const report = live_regression_report(baseline, actual, { normalize_images: args.includes('--normalize-images'), strict: args.includes('--strict') });
    const { differences } = report;
    await writeFile(join(directory, 'diff.json'), JSON.stringify(differences, null, 2));
    await writeFile(join(directory, 'regression.json'), JSON.stringify(report, null, 2));
    console.log(`严格差异 ${report.strict_differences.length} 处；接受正文连续空格差异 ${report.accepted_space_differences.length} 处`);
    console.log(`接受备份时间差异 ${report.accepted_backup_date_differences.length} 处（详见 regression.json）`);
    console.log(`接受 URL 时间参数差异 ${report.accepted_url_time_differences.length} 处（详见 regression.json）`);
    console.log(`含 IP 属地的楼层：基线 ${report.ip_location_counts.expected} 楼，本次 ${report.ip_location_counts.actual} 楼；接受属地差异 ${report.accepted_ip_location_differences.length} 处`);
    console.log(`采集结果与差异报告: ${directory}`);
    if (report.all_ip_locations_lost) { console.error('基线中有 IP 属地，本次所有楼层均缺少 IP 属地。'); }
    if (report.all_ip_locations_lost || differences.length) {
        console.error(`回归未通过: ${differences.length} 处 JSON 差异`);
        process.exitCode = 1;
    } else { console.log('真实采集回归通过：所有字段符合比较规则，图片下载无失败。'); }
} finally {
    clearTimeout(timer);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
}
