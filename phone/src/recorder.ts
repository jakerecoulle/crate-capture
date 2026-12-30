// Recording with MediaRecorder: audio/mp4 on iOS, webm/opus elsewhere (relay.md §6).

export function isIOS(ua: string, maxTouchPoints = 0): boolean {
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1); // iPadOS says "Macintosh"
}

/** The MediaRecorder mimeType to ask for, or '' to let the browser choose. */
export function pickMime(supported: (t: string) => boolean, ios: boolean): string {
  const order = ios
    ? ['audio/mp4', 'audio/mp4;codecs=mp4a.40.2', 'audio/webm;codecs=opus', 'audio/webm']
    : ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4'];
  return order.find((t) => {
    try {
      return supported(t);
    } catch {
      return false;
    }
  }) ?? '';
}

/** "audio/webm;codecs=opus" → "audio/webm" (what goes in the encrypted meta). */
export const baseMime = (t: string): string => (t.split(';')[0] || 'application/octet-stream').trim().toLowerCase();

export const extFor = (mime: string): string =>
  ({ 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/wav': 'wav',
     'audio/x-wav': 'wav', 'audio/mpeg': 'mp3', 'audio/aac': 'aac', 'audio/x-caf': 'caf' } as Record<string, string>)[baseMime(mime)] ?? 'audio';

/** Guess a mime type from a file name when the picker gives none (Files on iOS sometimes does). */
export function mimeFromName(name: string): string {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  return ({ m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', caf: 'audio/x-caf', wav: 'audio/wav', mp3: 'audio/mpeg',
    webm: 'audio/webm', ogg: 'audio/ogg', aif: 'audio/aiff', aiff: 'audio/aiff', flac: 'audio/flac' } as Record<string, string>)[ext]
    ?? 'application/octet-stream';
}

export interface Recording {
  stop(): Promise<Blob>;
  cancel(): void;
  mime: string;
  startedAt: number;
}

export async function startRecording(): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
  const mime = pickMime((t) => MediaRecorder.isTypeSupported(t), isIOS(navigator.userAgent, navigator.maxTouchPoints));
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const parts: Blob[] = [];
  rec.ondataavailable = (e) => { if (e.data.size) parts.push(e.data); };
  const release = () => stream.getTracks().forEach((t) => t.stop());
  rec.start(1000);
  return {
    mime: rec.mimeType || mime,
    startedAt: Date.now(),
    stop: () => new Promise<Blob>((resolve) => {
      rec.onstop = () => {
        release();
        resolve(new Blob(parts, { type: baseMime(rec.mimeType || mime || 'audio/webm') }));
      };
      rec.stop();
    }),
    cancel: () => { try { rec.stop(); } catch { /* already stopped */ } release(); },
  };
}

export function fmtClock(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}
