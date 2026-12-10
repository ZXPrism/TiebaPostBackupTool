import { resolve_component, type create_openapi_spec } from './openapi';

function escape_html(text: string): string {
    return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

export function render_openapi_docs(spec: ReturnType<typeof create_openapi_spec>): string {
    const code = (data: unknown) => '<pre><code>' + escape_html(JSON.stringify(data, null, 2)) + '</code></pre>';
    const details = (label: string, body: string) => '<details><summary>' + escape_html(label) + '</summary>' + body + '</details>';
    const routes = Object.entries(spec.paths).map(([path, item]) => {
        const op = item.post ?? item.get;
        if (!op) { return ''; }
        const inputs = item.parameters?.map(entry => {
            const param = resolve_component(entry, spec.components.parameters);
            return '<li><code>' + escape_html(param.name) + '</code> (' + escape_html(param.in) + ') — ' + escape_html(param.description) + '</li>';
        }).join('');
        const responses = Object.entries(op.responses).map(([status, entry]) => {
            const response = resolve_component(entry, spec.components.responses);
            const bodies = Object.entries(response.content ?? {}).map(([media, body]) =>
                details(media + ' schema', code(body.schema)) + (body.example === undefined ? '' : details('Example', code(body.example)))).join('');
            const headers = Object.entries(response.headers ?? {}).map(([name, h]) => '<li><code>' + escape_html(name)
                + '</code> — ' + escape_html(h.description) + '</li>').join('');
            return '<li><strong>' + escape_html(status) + '</strong> ' + escape_html(response.description) + (headers ? '<ul>' + headers + '</ul>' : '') + bodies + '</li>';
        }).join('');
        return '<section><h3><code>' + (item.post ? 'POST ' : 'GET / HEAD ') + escape_html(path) + '</code></h3><p>'
            + escape_html(op.summary) + '</p>' + (inputs ? '<h4>Parameters</h4><ul>' + inputs + '</ul>' : '')
            + '<h4>Responses</h4><ul>' + responses + '</ul></section>';
    }).join('');
    const schemas = Object.entries(spec.components.schemas).map(([name, schema]) => details(name, code(schema))).join('');
    const title = escape_html(spec.info.title);
    return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<title>' + title + '</title><style>:root{color-scheme:light dark}body{font:1rem/1.6 system-ui,sans-serif;max-width:56rem;margin:auto;padding:1.5rem}section{border-top:1px solid #888;padding:.75rem 0}h3,code{overflow-wrap:anywhere}summary{cursor:pointer}pre{overflow:auto;padding:1rem;background:#eee}li{margin:.35rem 0}@media(prefers-color-scheme:dark){pre{background:#242424}}</style>'
        + '<main><h1>' + title + '</h1><p>Version ' + escape_html(spec.info.version) + ' · Base URL <code>'
        + escape_html(spec.servers[0].url) + '</code> · <a href="./openapi.json">OpenAPI JSON</a></p><p>' + escape_html(spec.info.description)
        + '</p><h2>Endpoints</h2>' + routes + '<h2>Schemas</h2>' + schemas + '</main></html>';
}
