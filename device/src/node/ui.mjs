// B4: the device's small status panel. It mirrors the popup states of draft-pragmatist.md §4 (D10 copy).
// createPanel(out) -> {onListening, onPortInUse, onSong, onState, render}; out(widget, text) sends
// "ui <widget> <text>" to the patcher, which routes each widget to a text box.
// Widgets: status (Live/port line), activity (the current or last drop), waiting (stale drops), phone.
import { barOf } from "./ingest.mjs";

export const WIDGETS = ["status", "activity", "waiting", "phone"];
export const PLACED_HOLD_MS = 4000;

export function activityText(e) {
  switch (e.state) {
    case "saving": return "Receiving audio…";
    case "placing": return "Placing in Live…";
    case "waiting_for_recording": return "Live is recording — it drops in when you stop";
    case "waiting": return "Waiting for Drop in";
    case "done": {
      const b = e.body ?? {};
      const name = e.title ? ` · ${e.title}` : "";
      if (b.state === "placed") return `On track ${b.track_number} at bar ${b.bar}${name}${b.arranger_visible === false ? " (press Tab to see it)" : ""}`;
      if (b.state === "duplicate") return `Already in Live on track ${b.track_number}${name}`;
      if (b.state === "waiting") return "Waiting for Drop in";
      if (b.code) return `${b.message} ${b.fix ?? ""}`.trim();
      return "";
    }
    default: return "";
  }
}

/** "Update available: v2.3.0" (#193), or "" when there is no newer release. */
export function updateText(u) { return u?.latest ? `Update available: v${u.latest}` : ""; }

export function statusText({ listening, portError, song, update }) {
  const base = statusBase({ listening, portError, song });
  const up = updateText(update);
  return up ? `${base} · ${up}` : base;
}

function statusBase({ listening, portError, song }) {
  if (portError) return portError;
  if (!listening) return "Starting…";
  if (!song) return "Listening on 127.0.0.1:" + listening + " · waiting for Live…";
  const bar = Number.isFinite(song.song_beats) ? barOf(song.song_beats, song.sig) : null;
  const tempo = Number.isFinite(song.tempo) ? `${Math.round(song.tempo * 100) / 100} BPM` : "";
  return ["Live is listening", tempo, bar ? `bar ${bar}` : "", song.record_mode === 1 && song.playing ? "recording" : ""].filter(Boolean).join(" · ");
}

// The Phone row (relay.mjs status()). A "paired" toast wins for TOAST_MS.
export const TOAST_MS = 5000;
export function phoneText(r) {
  switch (r?.relay) {
    case "unsupported": return "Phone: needs a newer Max (Node 22)";
    case "unpaired": return "Phone: tap Pair a phone";
    case "offline": return "Phone: offline (retrying)";
    case "in_use": return "Phone: linked to another Crate Capture (retrying)";
    case "limited": return "Phone: the relay is busy. Try Pair a phone later";
    case "paused": return "Phone: the shared relay is paused. Try later";
    case "connected": return `Phone: connected · ${r.phones} phone${r.phones === 1 ? "" : "s"}`;
    default: return "Phone: not set up";
  }
}

export function createPanel(out, { now = () => Date.now(), setTimer = setTimeout } = {}) {
  const st = { listening: null, portError: null, song: null, update: null, activity: "", waiting: 0, relay: null, toast: "", lastSent: {} };
  const send = (w, text) => { if (st.lastSent[w] !== text) { st.lastSent[w] = text; out(w, text || " "); } };
  const render = () => {
    send("status", statusText(st));
    send("activity", st.activity);
    send("waiting", st.waiting ? `${st.waiting} clip${st.waiting > 1 ? "s" : ""} waiting · click Drop in` : "No clips waiting");
    send("phone", st.toast || phoneText(st.relay));
  };
  let clearAt = 0, toastAt = 0;
  return {
    onListening(port) { st.listening = port; st.portError = null; render(); },
    onPortInUse(msg) { st.portError = msg; render(); },
    onSong(song) { st.song = song; render(); },
    onWaiting(n) { st.waiting = n; render(); },
    onRelay(r) { st.relay = r; render(); },
    onUpdate(u) { st.update = u ?? null; render(); },
    onPhonePaired(name) {
      st.toast = `Phone: ${name} paired ✓`;
      toastAt = now() + TOAST_MS;
      setTimer(() => { if (now() >= toastAt) { st.toast = ""; render(); } }, TOAST_MS);
      render();
    },
    onState(e) {
      const t = activityText(e);
      if (t) st.activity = t;
      if (e.state === "done" && e.body?.state === "placed") {
        clearAt = now() + PLACED_HOLD_MS;
        setTimer(() => { if (now() >= clearAt) { st.activity = ""; render(); } }, PLACED_HOLD_MS);
      }
      render();
    },
    render,
    state: () => ({ ...st, lastSent: { ...st.lastSent } }),
  };
}
