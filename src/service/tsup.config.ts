import { readFileSync } from 'node:fs';
import { defineConfig } from 'tsup';
import { parse_changelog } from './web/changelog';

// Validate the same plain-text file that the dialog reads at runtime.
parse_changelog(readFileSync('CHANGELOG.txt', 'utf8'));

export default defineConfig([
    {
        entry: { app: 'src/service/web/app.ts' },
        format: ['iife'], outDir: 'dist/service/web', target: 'es2020', clean: true,
        outExtension: () => ({ js: '.js' }),
    },
    {
        entry: { 'viewer-standalone': 'src/shared/viewer-standalone.ts' },
        format: ['iife'], outDir: 'dist/shared', target: 'es2020', clean: true,
        outExtension: () => ({ js: '.js' }),
    },
]);
