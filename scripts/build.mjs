import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = resolve(rootDir, 'dist');

async function runBuild() {
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  // 1. Build popup HTML/JS/CSS and background service worker
  await build({
    root: rootDir,
    publicDir: resolve(rootDir, 'public'),
    base: './',
    build: {
      outDir: distDir,
      emptyOutDir: false,
      target: 'es2022',
      sourcemap: false,
      rollupOptions: {
        input: {
          popup: resolve(rootDir, 'popup.html'),
          background: resolve(rootDir, 'src/background/index.ts'),
        },
        output: {
          format: 'es',
          entryFileNames: '[name].js',
          chunkFileNames: 'chunks/[name]-[hash].js',
          assetFileNames: 'assets/[name]-[hash][extname]',
        },
      },
    },
  });

  // 2. Build content script as a self-contained IIFE so chrome.scripting.executeScript works reliably on any page
  await build({
    root: rootDir,
    publicDir: false,
    base: './',
    build: {
      outDir: distDir,
      emptyOutDir: false,
      target: 'es2022',
      sourcemap: false,
      lib: {
        entry: resolve(rootDir, 'src/content/index.ts'),
        name: 'AiCcContent',
        formats: ['iife'],
        fileName: () => 'content.js',
      },
      rollupOptions: {
        output: {
          inlineDynamicImports: true,
        },
      },
    },
  });

  // 3. Verify all required extension artifacts exist
  const requiredOutputs = [
    'manifest.json',
    'background.js',
    'content.js',
    'popup.html',
    'popup.js',
    'icons/icon16.png',
    'icons/icon48.png',
    'icons/icon128.png',
  ];

  for (const rel of requiredOutputs) {
    if (!existsSync(resolve(distDir, rel))) {
      throw new Error(`Build verification failed: missing dist/${rel}`);
    }
  }

  console.log('\nAI CC extension built and verified successfully into dist/');
}

runBuild().catch((err) => {
  console.error(err);
  process.exit(1);
});
