// The extension's alert code list (UPPER_SNAKE, like the service's reason codes). Every code the extension
// raises as an alert condition or a dead-letter notification is listed here; tests/unit/uploader/alert-codes.test.ts
// scans the source and fails on an unlisted code. Extension-local: the service never sees these.
export const ALERT_CODES = {
  // capture path (F3): cleared by a re-arm or a good capture
  CAPTURE_SAVE_FAILED: 'the capture could not be written to the outbox',
  STORAGE_QUOTA: 'browser storage is full; the capture was not saved',
  CAPTURE_STREAM_ENDED: 'tab capture stopped; the tab is disarmed',
  CAPTURE_STALLED: 'the ring buffer stopped advancing',
  CAPTURE_FAILED: 'a hotkey command failed',
  SILENT_CAPTURE: 'the marked region is digital silence (badge SIL)',
  CAPTURE_NO_INPUT: 'armed, but the capture input is absent or silent >= 3 s while Chrome reports sound (F3b)',
  // service (F9): cleared only by real recovery
  SERVICE_UNREACHABLE: '/health or uploads failed 3 times in a row',
  STATUS_UNAVAILABLE: '/status failed 3 times in a row while /health answers; review counts are stale',
  OUTBOX_FAILED: 'the outbox could not be read or updated 3 drain runs in a row',
  ALERT_FAILED: 'a desktop notification could not be shown; cleared by the next one that is (test-plan R10)',
  // dead letters (F9): notification + N! badge; the code is the service error code or one of these
  AUDIO_MISSING: 'the WAV of a queued capture is gone from IndexedDB',
  UPLOAD_REJECTED: 'a final rejection with no error code in the body',
} as const;

export type AlertCode = keyof typeof ALERT_CODES;
export const ALERT_CODE_PATTERN = /^[A-Z][A-Z0-9_]+$/;
