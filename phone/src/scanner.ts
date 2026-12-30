// In-app QR scanner (#165): rear camera via getUserMedia, decoded with BarcodeDetector where the
// browser has it (Android Chrome), else jsQR (Apache-2.0, bundled, loaded only when needed; licence in
// public/licenses/). Nothing leaves the phone: frames are read locally and the stream is stopped after.

interface Detector { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> }
type DetectorCtor = { new(o: { formats: string[] }): Detector; getSupportedFormats?: () => Promise<string[]> };

async function nativeDetector(): Promise<Detector | null> {
  const BD = (window as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;
  if (!BD) return null;
  try {
    const formats = (await BD.getSupportedFormats?.()) ?? ['qr_code'];
    return formats.includes('qr_code') ? new BD({ formats: ['qr_code'] }) : null;
  } catch {
    return null;
  }
}

export interface Scanner { stop(): void }

/**
 * Start the camera in `video` and call `onText` with every decoded QR string until stop().
 * Rejects if the camera can't be opened.
 */
export async function startScanner(video: HTMLVideoElement, onText: (t: string) => void): Promise<Scanner> {
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    audio: false,
  });
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play().catch(() => {});
  const native = await nativeDetector();
  const jsQR = native ? null : (await import('jsqr')).default;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  let stopped = false;
  let timer: number | undefined;

  const tick = async () => {
    if (stopped) return;
    try {
      if (video.readyState >= 2 && video.videoWidth) {
        if (native) {
          for (const c of await native.detect(video)) onText(c.rawValue);
        } else if (jsQR) {
          // Scale down: jsQR is fast enough at ~640 px and the phone stays cool.
          const s = Math.min(1, 640 / Math.max(video.videoWidth, video.videoHeight));
          canvas.width = Math.round(video.videoWidth * s);
          canvas.height = Math.round(video.videoHeight * s);
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const r = jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' });
          if (r?.data) onText(r.data);
        }
      }
    } catch { /* a bad frame: try the next one */ }
    if (!stopped) timer = window.setTimeout(tick, 150);
  };
  void tick();
  return {
    stop() {
      stopped = true;
      window.clearTimeout(timer);
      stream.getTracks().forEach((t) => t.stop());
      video.srcObject = null;
    },
  };
}
