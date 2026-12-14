import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const folder = resolve('backups');
const output = resolve(folder, `school-platform-${stamp}.sql`);
mkdirSync(folder, { recursive: true });
console.log('Exporting the remote school-platform D1 database.');
console.log('The export may contain sensitive school and financial records. Keep it private.');
execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['wrangler', 'd1', 'export', 'school-platform', '--remote', '--output', output], { stdio: 'inherit', shell: process.platform === 'win32' });
console.log(`Backup saved to ${output}`);
