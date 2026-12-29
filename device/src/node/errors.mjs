// Error codes of contracts/drop-v2.md ("Error codes" table). Every error body is {id, code, message, fix}.
export const ERRORS = {
  SILENT: [422, "That was silent — nothing was added to Live.", "Check the tab is playing, then record again."],
  DISK: [507, "Couldn't save the audio on this Mac (disk full?).", "Free some disk space, then Retry."],
  LIVE_BUSY: [503, "Live didn't answer.", "Close any open dialog in Live, then Retry."],
  WARP_STUCK: [500, "Placed, but Live warped it.", "Turn Warp off in the clip."],
  CLIP_CREATE_FAILED: [500, "Live couldn't place the clip", "The empty track is flagged \"? capture failed\"; delete it, then Retry."],
  TRACKS_CHANGED: [500, "Something unexpected changed in your set.", "Check Undo in Live."],
  BAD_REQUEST: [400, "Missing or bad request headers.", "Update the extension."],
  FORBIDDEN: [403, "Wrong Host or Origin.", "Only the Crate Capture extension can send."],
  NOT_FOUND: [404, "Unknown drop id.", "Send the drop again."],
  TOO_LARGE: [413, "The audio is over 200 MB.", "Record a shorter clip."],
  TOO_LONG: [413, "Longer than 5:00 — nothing was added.", "Record a shorter clip."],
  BAD_AUDIO: [415, "Couldn't read that audio.", "Record again; if it repeats, report it."],
  LIVE_ERROR: [500, "Live refused the insert", "Retry; if it repeats, report it."],
  RECORDING_TOO_LONG: [503, "Live was recording for over an hour — nothing was added.", "Stop recording in Live, then Retry."],
};

// Leader ruling (retry storage): only outcomes with the clip in Live are stored and replayed: placed, duplicate,
// WARP_STUCK. Every other error re-runs on a retry with the same X-Drop-Id.
export const FINAL_ERRORS = new Set(["WARP_STUCK"]);

export function errorBody(id, code, detail, extra = {}) {
  const [http, message, fix] = ERRORS[code] ?? ERRORS.LIVE_ERROR;
  const msg = detail && (code === "CLIP_CREATE_FAILED" || code === "LIVE_ERROR") ? `${message}: ${detail}.` : message;
  return { http, body: { id, code: ERRORS[code] ? code : "LIVE_ERROR", message: msg, fix, ...extra } };
}
