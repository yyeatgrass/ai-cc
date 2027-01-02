import { OEM, PSM, createWorker, type LoggerMessage, type Worker } from 'tesseract.js';
import { TESSDATA_LANG_PATH } from '../lib/constants';
import type { RuntimeMessage } from '../types/protocol';

let activeWorker: Worker | null = null;
let activeLang = '';
let jobChain: Promise<unknown> = Promise.resolve();

function emitProgress(lang: string, info: LoggerMessage): void {
  const status = typeof info.status === 'string' ? info.status : '';
  // Only report initialization / language download stages (avoid spamming during every frame recognition)
  if (status === 'recognizing text') {
    return;
  }

  const rawProgress = typeof info.progress === 'number' && Number.isFinite(info.progress)
    ? info.progress
    : 0;
  const percent = Math.max(0, Math.min(100, Math.round(rawProgress * 100)));

  const msg: RuntimeMessage = {
    type: 'OFFSCREEN_OCR_PROGRESS',
    lang,
    status,
    progress: percent,
  };
  chrome.runtime.sendMessage(msg).catch(() => {
    // Background worker may be waking or session already stopped
  });
}

async function ensureWorker(lang: string): Promise<Worker> {
  const normalizedLang = lang.trim() || 'eng';
  if (activeWorker && activeLang === normalizedLang) {
    return activeWorker;
  }

  if (activeWorker) {
    try {
      await activeWorker.terminate();
    } catch {
      // Ignore cleanup errors on previous worker
    }
    activeWorker = null;
    activeLang = '';
  }

  const workerPath = chrome.runtime.getURL('assets/tesseract/worker.min.js');
  const corePath = chrome.runtime.getURL('assets/tesseract');

  const worker = await createWorker(normalizedLang, OEM.LSTM_ONLY, {
    workerPath,
    corePath,
    workerBlobURL: false,
    langPath: TESSDATA_LANG_PATH,
    logger: (info) => emitProgress(normalizedLang, info),
    errorHandler: (err) => {
      console.error('[AI CC Offscreen OCR] Worker error:', err);
    },
  });

  await worker.setParameters({
    tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
  });

  activeWorker = worker;
  activeLang = normalizedLang;
  return worker;
}

async function terminateActiveWorker(): Promise<void> {
  if (!activeWorker) return;
  const worker = activeWorker;
  activeWorker = null;
  activeLang = '';
  try {
    await worker.terminate();
  } catch {
    // Ignore termination errors
  }
}

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = jobChain.then(fn, fn);
  jobChain = next.catch(() => {
    // Keep queue alive after individual errors
  });
  return next;
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  if (!message || typeof message !== 'object' || !('target' in message) || message.target !== 'offscreen') {
    return false;
  }

  switch (message.type) {
    case 'OFFSCREEN_OCR_INIT': {
      void enqueue(async () => {
        await ensureWorker(message.lang);
        return { ok: true };
      })
        .then((res) => sendResponse(res))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return true;
    }

    case 'OFFSCREEN_OCR_RECOGNIZE': {
      void enqueue(async () => {
        const worker = await ensureWorker(message.lang);
        const result = await worker.recognize(message.imageDataUrl);
        return {
          ok: true,
          text: result?.data?.text ?? '',
          confidence: result?.data?.confidence ?? 0,
        };
      })
        .then((res) => sendResponse(res))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return true;
    }

    case 'OFFSCREEN_OCR_TERMINATE': {
      void enqueue(async () => {
        await terminateActiveWorker();
        return { ok: true };
      })
        .then((res) => sendResponse(res))
        .catch(() => sendResponse({ ok: true }));
      return true;
    }

    default:
      return false;
  }
});
