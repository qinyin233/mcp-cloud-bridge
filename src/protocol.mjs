import fs from 'node:fs';

export const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
export const taskVersion = '2026-07-28';
export const localVersions = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
export const remoteVersions = Object.freeze(['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26']);
