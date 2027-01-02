import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = resolve(rootDir, 'dist');
const releaseDir = resolve(rootDir, 'release');
const manifestPath = resolve(rootDir, 'public/manifest.json');

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const version = manifest.version?.trim() || '0.2.0';
const zipName = `ai-cc-v${version}.zip`;
const zipPath = resolve(releaseDir, zipName);
const shaPath = `${zipPath}.sha256`;

execFileSync(process.execPath, [resolve(__dirname, 'build.mjs')], {
  cwd: rootDir,
  stdio: 'inherit',
});

mkdirSync(releaseDir, { recursive: true });
rmSync(zipPath, { force: true });
rmSync(shaPath, { force: true });

execFileSync('zip', ['-r', '-q', zipPath, '.'], {
  cwd: distDir,
  stdio: 'inherit',
});

if (!existsSync(zipPath)) {
  throw new Error(`Failed to create release archive: ${zipPath}`);
}

const zipBuffer = readFileSync(zipPath);
const sha256 = createHash('sha256').update(zipBuffer).digest('hex');
writeFileSync(shaPath, `${sha256}  ${zipName}\n`, 'utf8');

const sizeKb = (statSync(zipPath).size / 1024).toFixed(1);
console.log(`\nPackaged Chrome extension binary: release/${zipName} (${sizeKb} kB)`);
console.log(`SHA-256: ${sha256}`);
