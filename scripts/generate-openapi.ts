import { writeFile } from 'node:fs/promises';
import { create_openapi_spec } from '../src/service/openapi';

await writeFile(new URL('../docs/openapi.json', import.meta.url), JSON.stringify(create_openapi_spec(''), null, 2) + '\n');
