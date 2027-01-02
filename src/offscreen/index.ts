import { AudioChunker } from '../lib/audio';
import { CaptionStateManager } from '../lib/captions';
import { DEFAULT_SETTINGS } from '../lib/constants';
import { processTranscriptWithDeepSeek } from '../lib/deepseek';
import {
  formatSourceListeningMessage,
  formatSourceTranscribingMessage,
} from '../lib/source-controller';
import type {
  ExtensionSettings,
  RuntimeMessage,
  SessionStatus,
  WhisperWorkerRequest,
  WhisperWorkerResponse,
} from '../types/protocol';

const MAX_PENDING_CHUNKS = 2;

let activeTabId: number | null = null;
let currentSettings: ExtensionSettings = { ...DEFAULT_SETTINGS };
let isCapturing = false;

let mediaStream: MediaStream | null = null;
let audioContext: AudioContext | null = null;
let sourceNode: MediaStreamAudioSourceNode | null = null;
let workletNode: AudioWorkletNode | null = null;
let scriptProcessorNode: ScriptProcessorNode | null = null;
let silentGainNode: GainNode | null = null;

let chunker = new AudioChunker();
const captionState = new CaptionStateManager();

let worker: Worker | null = null;
let modelReady = false;
let isTranscribing = false;
let nextTranscribeId = 1;
const pendingChunks: Float32Array[] = [];
let sessionToken = 0;

function emitStatus(status: SessionStatus): void {
  const msg: RuntimeMessage = { type: 'STATUS_UPDATE', status };
  chrome.runtime.sendMessage(msg).catch(() => {
    // Background worker may be waking or popup closed
  });
}

function emitCaption(
  tabId: number,
  caption: NonNullable<ReturnType<CaptionStateManager['getLatest']>>,
): void {
  const msg: RuntimeMessage = { type: 'CAPTION_UPDATE', tabId, caption };
  chrome.runtime.sendMessage(msg).catch(() => {
    // Ignore transient messaging errors
  });
}

function ensureWorker(): Worker {
  if (worker) return worker;

  const instance = new Worker(chrome.runtime.getURL('whisper-worker.js'), {
    type: 'module',
  });

  instance.addEventListener('message', (event: MessageEvent<WhisperWorkerResponse>) => {
    void handleWorkerMessage(event.data);
  });

  instance.addEventListener('error', (event) => {
    isTranscribing = false;
    emitStatus({
      active: isCapturing,
      tabId: activeTabId,
      phase: 'error',
      source: 'speech',
      message: 'Whisper worker error',
      error: event.message || 'Unexpected Whisper worker error',
    });
  });

  worker = instance;
  return instance;
}

function postToWorker(msg: WhisperWorkerRequest, transfer?: Transferable[]): void {
  const instance = ensureWorker();
  if (transfer && transfer.length > 0) {
    instance.postMessage(msg, transfer);
  } else {
    instance.postMessage(msg);
  }
}

async function handleWorkerMessage(msg: WhisperWorkerResponse): Promise<void> {
  if (!isCapturing || activeTabId === null) {
    if (msg.type === 'MODEL_READY') {
      modelReady = true;
    }
    return;
  }

  if (msg.type === 'MODEL_PROGRESS') {
    modelReady = false;
    emitStatus({
      active: true,
      tabId: activeTabId,
      phase: 'loading_model',
      source: 'speech',
      message: `Loading ${msg.modelId.replace('Xenova/', '')} (${msg.progress}%) — Speech / Whisper`,
      modelProgress: msg.progress,
      modelFile: msg.file,
    });
    return;
  }

  if (msg.type === 'MODEL_READY') {
    modelReady = true;
    emitStatus({
      active: true,
      tabId: activeTabId,
      phase: 'listening',
      source: 'speech',
      message: formatSourceListeningMessage('speech'),
      modelProgress: 100,
    });
    pumpTranscriptionQueue();
    return;
  }

  if (msg.type === 'ERROR') {
    isTranscribing = false;
    emitStatus({
      active: true,
      tabId: activeTabId,
      phase: 'error',
      source: 'speech',
      message: 'Whisper inference error',
      error: msg.error,
    });
    pumpTranscriptionQueue();
    return;
  }

  if (msg.type === 'TRANSCRIPT') {
    const tokenAtStart = sessionToken;
    const tabId = activeTabId;
    isTranscribing = false;

    const acceptedRaw = captionState.acceptRawTranscript(msg.text);
    if (acceptedRaw && tabId !== null) {
      const modeAtCall = currentSettings.captionMode;
      const processed = await processTranscriptWithDeepSeek({
        rawTranscript: acceptedRaw,
        apiKey: currentSettings.deepseekApiKey,
        mode: modeAtCall,
        sourceLanguage: currentSettings.sourceLanguage,
        targetLanguage: currentSettings.targetLanguage,
        inputSource: 'speech',
        recentContext: captionState.getRecentContext(),
      });

      // Ignore results if capture was stopped or restarted while awaiting DeepSeek
      if (!isCapturing || tokenAtStart !== sessionToken || activeTabId !== tabId) {
        return;
      }

      const caption = captionState.commit(
        acceptedRaw,
        modeAtCall,
        processed,
        Date.now(),
        'speech',
      );
      emitCaption(tabId, caption);

      emitStatus({
        active: true,
        tabId,
        phase: pendingChunks.length > 0 ? 'transcribing' : 'listening',
        source: 'speech',
        message:
          pendingChunks.length > 0
            ? formatSourceTranscribingMessage()
            : formatSourceListeningMessage('speech'),
        warning: caption.isFallback ? caption.note : undefined,
      });
    } else if (isCapturing && activeTabId !== null) {
      emitStatus({
        active: true,
        tabId: activeTabId,
        phase: 'listening',
        source: 'speech',
        message: formatSourceListeningMessage('speech'),
      });
    }

    pumpTranscriptionQueue();
  }
}

function enqueueAudioChunk(samples: Float32Array): void {
  if (!isCapturing) return;

  // Keep latency bounded in real time by dropping oldest stale chunks if Whisper falls behind.
  while (pendingChunks.length >= MAX_PENDING_CHUNKS) {
    pendingChunks.shift();
  }
  pendingChunks.push(samples);
  pumpTranscriptionQueue();
}

function pumpTranscriptionQueue(): void {
  if (!isCapturing || !modelReady || isTranscribing || pendingChunks.length === 0) {
    return;
  }

  const nextAudio = pendingChunks.shift();
  if (!nextAudio) return;

  isTranscribing = true;
  if (activeTabId !== null) {
    emitStatus({
      active: true,
      tabId: activeTabId,
      phase: 'transcribing',
      source: 'speech',
      message: formatSourceTranscribingMessage(),
    });
  }

  const id = nextTranscribeId++;
  postToWorker(
    {
      type: 'TRANSCRIBE',
      id,
      audio: nextAudio,
      modelId: currentSettings.whisperModel,
      sourceLanguage: currentSettings.sourceLanguage,
    },
    [nextAudio.buffer],
  );
}

async function setupAudioGraph(stream: MediaStream): Promise<void> {
  const ctx = new AudioContext();
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }

  const source = ctx.createMediaStreamSource(stream);
  // Keep tab audio audible to the user's speakers so tabCapture never mutes playback.
  source.connect(ctx.destination);

  const silentGain = ctx.createGain();
  silentGain.gain.value = 0;
  silentGain.connect(ctx.destination);

  audioContext = ctx;
  sourceNode = source;
  silentGainNode = silentGain;

  const handlePcm = (pcm: Float32Array) => {
    const emitted = chunker.push(pcm, ctx.sampleRate);
    for (const chunk of emitted) {
      enqueueAudioChunk(chunk.samples);
    }
  };

  if (ctx.audioWorklet) {
    try {
      await ctx.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet.js'));
      const node = new AudioWorkletNode(ctx, 'pcm-capture-processor');
      node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (event.data instanceof Float32Array) {
          handlePcm(event.data);
        }
      };
      source.connect(node);
      node.connect(silentGain);
      workletNode = node;
      return;
    } catch {
      // Fall through to ScriptProcessorNode fallback if worklet loading fails
    }
  }

  const processor = ctx.createScriptProcessor(4096, 2, 1);
  processor.onaudioprocess = (event) => {
    const ch0 = event.inputBuffer.getChannelData(0);
    const ch1 = event.inputBuffer.numberOfChannels > 1 ? event.inputBuffer.getChannelData(1) : null;
    const mono = new Float32Array(ch0.length);
    if (ch1) {
      for (let i = 0; i < ch0.length; i++) {
        mono[i] = (ch0[i] + ch1[i]) * 0.5;
      }
    } else {
      mono.set(ch0);
    }
    handlePcm(mono);
  };
  source.connect(processor);
  processor.connect(silentGain);
  scriptProcessorNode = processor;
}

async function teardownAudioGraph(): Promise<void> {
  if (workletNode) {
    workletNode.port.onmessage = null;
    workletNode.disconnect();
    workletNode = null;
  }
  if (scriptProcessorNode) {
    scriptProcessorNode.onaudioprocess = null;
    scriptProcessorNode.disconnect();
    scriptProcessorNode = null;
  }
  if (sourceNode) {
    sourceNode.disconnect();
    sourceNode = null;
  }
  if (silentGainNode) {
    silentGainNode.disconnect();
    silentGainNode = null;
  }
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      track.stop();
    }
    mediaStream = null;
  }
  if (audioContext) {
    try {
      await audioContext.close();
    } catch {
      // Ignore close errors
    }
    audioContext = null;
  }
}

async function startCapture(
  tabId: number,
  streamId: string,
  settings: ExtensionSettings,
): Promise<void> {
  await stopCapture(false);

  sessionToken++;
  activeTabId = tabId;
  currentSettings = { ...settings };
  isCapturing = true;
  isTranscribing = false;
  pendingChunks.length = 0;
  chunker = new AudioChunker();
  captionState.reset();

  emitStatus({
    active: true,
    tabId,
    phase: 'starting',
    source: 'speech',
    message: 'Starting Speech / Whisper capture…',
  });

  try {
    const constraints = {
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    } as unknown as MediaStreamConstraints;

    const stream = await navigator.mediaDevices.getUserMedia(constraints);
    mediaStream = stream;

    // Stop cleanly if the tab's captured audio track ends unexpectedly.
    for (const track of stream.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (isCapturing && activeTabId === tabId) {
          void stopCapture(true);
        }
      });
    }

    await setupAudioGraph(stream);

    emitStatus({
      active: true,
      tabId,
      phase: modelReady ? 'listening' : 'loading_model',
      source: 'speech',
      message: modelReady
        ? formatSourceListeningMessage('speech')
        : `Loading ${settings.whisperModel.replace('Xenova/', '')} — Speech / Whisper…`,
      modelProgress: modelReady ? 100 : 0,
    });

    postToWorker({ type: 'LOAD_MODEL', modelId: settings.whisperModel });
  } catch (err) {
    await stopCapture(false);
    const errorMessage =
      err instanceof Error ? err.message : 'Failed to capture active tab audio.';
    emitStatus({
      active: false,
      tabId: null,
      phase: 'error',
      source: 'speech',
      message: 'Audio capture failed',
      error: errorMessage,
    });
  }
}

async function stopCapture(notifyIdle: boolean): Promise<void> {
  sessionToken++;
  isCapturing = false;
  isTranscribing = false;
  pendingChunks.length = 0;
  chunker.reset();
  captionState.reset();
  activeTabId = null;

  await teardownAudioGraph();

  if (notifyIdle) {
    emitStatus({
      active: false,
      tabId: null,
      phase: 'idle',
      message: 'Captions stopped',
    });
  }
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'OFFSCREEN_START') {
    void startCapture(message.tabId, message.streamId, message.settings).then(() => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'OFFSCREEN_STOP') {
    void stopCapture(false).then(() => {
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'OFFSCREEN_UPDATE_SETTINGS') {
    const modelChanged = message.settings.whisperModel !== currentSettings.whisperModel;
    currentSettings = { ...message.settings };
    if (isCapturing && modelChanged) {
      modelReady = false;
      postToWorker({ type: 'LOAD_MODEL', modelId: currentSettings.whisperModel });
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
