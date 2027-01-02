import {
  env,
  pipeline,
  type AutomaticSpeechRecognitionPipeline,
} from '@huggingface/transformers';
import { getWhisperLanguage } from '../lib/constants';
import type {
  WhisperModelId,
  WhisperWorkerRequest,
  WhisperWorkerResponse,
} from '../types/protocol';

// Force ONNX Runtime Web to load bundled local WASM/JS assets inside the extension
// so Chrome MV3 CSP never blocks remote script execution.
env.allowLocalModels = false;
env.allowRemoteModels = true;
env.useBrowserCache = true;

if (env.backends.onnx?.wasm) {
  env.backends.onnx.wasm.wasmPaths = new URL('/assets/ort/', self.location.origin).href;
  env.backends.onnx.wasm.numThreads = 1;
  env.backends.onnx.wasm.proxy = false;
}

let activeModelId: WhisperModelId | null = null;
let transcriber: AutomaticSpeechRecognitionPipeline | null = null;
let loadingPromise: Promise<AutomaticSpeechRecognitionPipeline> | null = null;

function post(message: WhisperWorkerResponse): void {
  self.postMessage(message);
}

interface TransformersProgressEvent {
  status?: string;
  file?: string;
  progress?: number;
  loaded?: number;
  total?: number;
}

async function ensureModel(modelId: WhisperModelId): Promise<AutomaticSpeechRecognitionPipeline> {
  if (transcriber && activeModelId === modelId) {
    return transcriber;
  }

  if (loadingPromise && activeModelId === modelId) {
    return loadingPromise;
  }

  if (transcriber && activeModelId !== modelId) {
    try {
      await transcriber.dispose();
    } catch {
      // Best-effort disposal before loading the new model
    }
    transcriber = null;
  }

  activeModelId = modelId;

  const fileProgress = new Map<string, { loaded: number; total: number }>();

  const loadTask = (async () => {
    const loaded = (await pipeline('automatic-speech-recognition', modelId, {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: (event: TransformersProgressEvent) => {
        const file = event.file ?? 'model';
        let percent = typeof event.progress === 'number' ? event.progress : 0;

        if (
          typeof event.loaded === 'number' &&
          typeof event.total === 'number' &&
          event.total > 0
        ) {
          fileProgress.set(file, { loaded: event.loaded, total: event.total });
          let sumLoaded = 0;
          let sumTotal = 0;
          for (const entry of fileProgress.values()) {
            sumLoaded += entry.loaded;
            sumTotal += entry.total;
          }
          if (sumTotal > 0) {
            percent = (sumLoaded / sumTotal) * 100;
          }
        }

        post({
          type: 'MODEL_PROGRESS',
          modelId,
          progress: Math.max(0, Math.min(100, Math.round(percent))),
          file: event.file,
          status: event.status ?? 'downloading',
        });
      },
    })) as unknown as AutomaticSpeechRecognitionPipeline;

    transcriber = loaded;
    post({ type: 'MODEL_READY', modelId });
    return loaded;
  })();

  loadingPromise = loadTask;
  try {
    return await loadTask;
  } catch (err) {
    if (activeModelId === modelId) {
      activeModelId = null;
      transcriber = null;
    }
    throw err;
  } finally {
    if (loadingPromise === loadTask) {
      loadingPromise = null;
    }
  }
}

self.addEventListener('message', async (event: MessageEvent<WhisperWorkerRequest>) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'LOAD_MODEL') {
    try {
      await ensureModel(msg.modelId);
    } catch (err) {
      post({
        type: 'ERROR',
        error: err instanceof Error ? err.message : 'Failed to load Whisper model.',
      });
    }
    return;
  }

  if (msg.type === 'TRANSCRIBE') {
    try {
      const asr = await ensureModel(msg.modelId);
      const isEnglishOnly = msg.modelId.endsWith('.en');
      const whisperLang = isEnglishOnly ? undefined : getWhisperLanguage(msg.sourceLanguage);
      const result = await asr(
        msg.audio,
        isEnglishOnly
          ? { return_timestamps: false }
          : {
              task: 'transcribe',
              return_timestamps: false,
              ...(whisperLang ? { language: whisperLang } : {}),
            },
      );

      const text = Array.isArray(result)
        ? result.map((item) => item.text).join(' ')
        : (result?.text ?? '');

      post({ type: 'TRANSCRIPT', id: msg.id, text });
    } catch (err) {
      post({
        type: 'ERROR',
        id: msg.id,
        error: err instanceof Error ? err.message : 'Whisper transcription failed.',
      });
    }
  }
});
