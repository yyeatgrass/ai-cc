import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = resolve(rootDir, 'dist');
const tesseractDistDir = resolve(distDir, 'assets', 'tesseract');

const TESSERACT_ASSET_COPIES = [
  {
    src: resolve(rootDir, 'node_modules/tesseract.js/dist/worker.min.js'),
    dest: resolve(tesseractDistDir, 'worker.min.js'),
    rel: 'assets/tesseract/worker.min.js',
  },
  {
    src: resolve(rootDir, 'node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js'),
    dest: resolve(tesseractDistDir, 'tesseract-core-lstm.wasm.js'),
    rel: 'assets/tesseract/tesseract-core-lstm.wasm.js',
  },
  {
    src: resolve(rootDir, 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js'),
    dest: resolve(tesseractDistDir, 'tesseract-core-simd-lstm.wasm.js'),
    rel: 'assets/tesseract/tesseract-core-simd-lstm.wasm.js',
  },
  {
    src: resolve(
      rootDir,
      'node_modules/tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js',
    ),
    dest: resolve(tesseractDistDir, 'tesseract-core-relaxedsimd-lstm.wasm.js'),
    rel: 'assets/tesseract/tesseract-core-relaxedsimd-lstm.wasm.js',
  },
];

async function runBuild() {
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  // 1. Build popup HTML/JS/CSS, offscreen HTML/JS, and background service worker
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
          offscreen: resolve(rootDir, 'offscreen.html'),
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

  // 3. Bundle local Tesseract.js worker and LSTM WASM core assets so zero remote JS is loaded (MV3 CSP compliant)
  mkdirSync(tesseractDistDir, { recursive: true });
  for (const asset of TESSERACT_ASSET_COPIES) {
    if (!existsSync(asset.src)) {
      throw new Error(`Missing Tesseract.js source asset: ${asset.src}`);
    }
    copyFileSync(asset.src, asset.dest);
  }

  // 4. Verify all required extension artifacts exist
  const requiredOutputs = [
    'manifest.json',
    'background.js',
    'content.js',
    'popup.html',
    'popup.js',
    'offscreen.html',
    'offscreen.js',
    'icons/icon16.png',
    'icons/icon48.png',
    'icons/icon128.png',
    ...TESSERACT_ASSET_COPIES.map((a) => a.rel),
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
