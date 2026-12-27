import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const distDir = resolve(rootDir, 'dist');

async function runBuild() {
  rmSync(distDir, { recursive: true, force: true });
  mkdirSync(distDir, { recursive: true });

  // 1. Build HTML extension pages (popup, offscreen), background service worker, and Whisper module worker
  await build({
    root: rootDir,
    publicDir: resolve(rootDir, 'public'),
    base: './',
    build: {
      outDir: distDir,
      emptyOutDir: false,
      target: 'es2022',
      sourcemap: false,
      chunkSizeWarningLimit: 1200,
      rollupOptions: {
        input: {
          popup: resolve(rootDir, 'popup.html'),
          offscreen: resolve(rootDir, 'offscreen.html'),
          background: resolve(rootDir, 'src/background/index.ts'),
          'whisper-worker': resolve(rootDir, 'src/offscreen/whisper.worker.ts'),
        },
        output: {
          format: 'es',
          entryFileNames: '[name].js',
          chunkFileNames: 'chunks/[name]-[hash].js',
          assetFileNames: (assetInfo) => {
            if (assetInfo.names?.some((n) => n.endsWith('.wasm'))) {
              return 'assets/ort/[name][extname]';
            }
            return 'assets/[name]-[hash][extname]';
          },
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

  // 3. Ensure local ONNX Runtime Web WASM & JS glue assets exist in dist/assets/ort/
  const ortTargetDir = resolve(distDir, 'assets/ort');
  mkdirSync(ortTargetDir, { recursive: true });

  const ortFiles = [
    'ort-wasm-simd-threaded.jsep.mjs',
    'ort-wasm-simd-threaded.jsep.wasm',
  ];

  const searchDirs = [
    resolve(rootDir, 'node_modules/@huggingface/transformers/dist'),
    resolve(rootDir, 'node_modules/onnxruntime-web/dist'),
  ];

  for (const filename of ortFiles) {
    const dest = resolve(ortTargetDir, filename);
    if (existsSync(dest)) continue;

    let copied = false;
    for (const dir of searchDirs) {
      const src = resolve(dir, filename);
      if (existsSync(src)) {
        cpSync(src, dest);
        copied = true;
        break;
      }
    }
    if (!copied) {
      throw new Error(`Missing required ONNX Runtime asset: ${filename}`);
    }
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
    'whisper-worker.js',
    'pcm-worklet.js',
    'icons/icon16.png',
    'icons/icon48.png',
    'icons/icon128.png',
    'assets/ort/ort-wasm-simd-threaded.jsep.mjs',
    'assets/ort/ort-wasm-simd-threaded.jsep.wasm',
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
