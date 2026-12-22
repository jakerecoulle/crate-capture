// /label page: loop clip.wav with a metronome on the analysed grid and a key drone, collect answers, POST
// review/1. All text is set with textContent (titles come from third-party pages: XSS, T47).
import {
  Tapper,
  bpmAnswer,
  bpmChoices,
  bpmResolves,
  buildReview,
  clicksInWindow,
  keyAnswer,
  keyChoices,
  KEYS,
  parseTypedBpm,
  relativeKey,
} from './core.mjs';

const $ = (id) => document.getElementById(id);
const LOOKAHEAD_S = 0.12;
const TICK_MS = 25;

const S = {
  items: [],
  idx: 0,
  nextCursor: null,
  total: 0,
  done: 0,
  item: null,
  answers: { bpm: null, key: null, downbeatOk: undefined },
  pending: null, // {json, id}: the last body we tried, so a retry reuses its review_id (T69)
  played: false,
  loading: false,
  saving: false,
  // audio
  ctx: null,
  buffer: null,
  bufferFor: null,
  src: null,
  loopGain: null,
  clickGain: null,
  start: 0,
  scheduledUntil: 0,
  timer: null,
  metroBpm: null,
  drone: null,
  wasPlaying: false,
  tapper: new Tapper(),
};

window.__label = S; // test hook (e2e reads counters; never used to submit)

function text(el, s) {
  el.textContent = s == null ? '' : String(s);
}

function button(label, onClick, attrs = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  text(b, label);
  for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v);
  b.addEventListener('click', onClick);
  return b;
}

function notice(msg) {
  const n = $('notice');
  text(n, msg);
  n.hidden = !msg;
}

function status(msg) {
  text($('status'), msg);
}

// ------------------------------------------------------------------------------------------- queue

async function fetchQueue(cursor) {
  const q = new URLSearchParams({ limit: '50' });
  if (cursor) q.set('cursor', cursor);
  const focus = new URLSearchParams(location.search).get('capture_id');
  if (!cursor && focus) q.set('capture_id', focus);
  const r = await fetch(`/v1/label/queue?${q}`, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error(`queue: HTTP ${r.status}`);
  return r.json();
}

async function loadQueue() {
  try {
    const q = await fetchQueue(null);
    S.items = q.items;
    S.nextCursor = q.next_cursor;
    S.total = q.total;
    if (q.focus && q.focus.error) notice('That capture was not found. Showing the queue.');
    S.idx = 0;
    show();
  } catch (e) {
    text($('progress'), `Could not load the queue: ${e.message}`);
  }
}

async function nextItem() {
  S.idx += 1;
  if (S.idx >= S.items.length && S.nextCursor) {
    try {
      const q = await fetchQueue(S.nextCursor);
      S.items = S.items.concat(q.items);
      S.nextCursor = q.next_cursor;
    } catch (e) {
      status(`Could not load more: ${e.message}`);
    }
  }
  show();
}

// ------------------------------------------------------------------------------------------ render

function levelText(level) {
  return (level || 'unknown').toUpperCase();
}

function show() {
  stopDrone();
  const it = S.items[S.idx];
  S.item = it || null;
  S.answers = { bpm: null, key: null, downbeatOk: undefined };
  S.pending = null;
  S.played = false;
  S.tapper.reset();
  text($('tap-out'), '');
  $('bpm-typed').value = '';
  status('');
  if (!it) {
    stopLoop();
    $('item').hidden = true;
    text($('progress'), `Queue empty. ${S.done} saved this session.`);
    return;
  }
  $('item').hidden = false;
  text($('progress'), `Item ${S.idx + 1} of ${S.items.length}${S.nextCursor ? '+' : ''} · ${S.done} saved`);
  const who = [it.artist, it.title].filter(Boolean).join(' – ') || it.display.track_name || it.capture_id;
  text($('item-title'), who);
  const lv = $('level');
  text(lv, levelText(it.level));
  lv.className = `level ${it.level}`;
  text($('group'), { needs_review: 'needs review', audit: 'audit (1 in 5 greens)', unlabelled: 'unlabelled' }[it.group] || it.group);
  $('calibrating').hidden = !it.calibrating;
  text($('clip-name'), it.display.clip_name ? `Clip name: ${it.display.clip_name}` : '');
  const rs = Object.entries(it.reasons)
    .filter(([, v]) => v.length)
    .map(([d, v]) => `${d} ${levelText(it.levels[d])}: ${v.join(', ')}`);
  text($('reasons'), rs.length ? rs.join(' · ') : 'No reasons (all green)');
  $('audio-missing').hidden = it.audio.available;
  $('play').disabled = !it.audio.available;
  S.metroBpm = Number.isFinite(it.bpm.value) ? it.bpm.value : (it.bpm.candidates[0] ?? null);
  renderBpm();
  renderKey();
  renderMetro();
  renderDrone();
  renderPrefill();
  renderAnswers();
  if (S.wasPlaying && it.audio.available) play();
  else stopLoop();
}

function renderBpm() {
  const it = S.item;
  const box = $('bpm-buttons');
  box.replaceChildren();
  const shown = it.bpm.value;
  if (Number.isFinite(shown)) {
    box.append(
      button(`Correct (${shown}) C`, () => setBpm(bpmAnswer(shown, shown)), { 'data-v': 'correct' }),
      button(`x2 (${bpmResolves({ bpm_verdict: 'double' }, shown)}) D`, () => setBpm({ bpm_verdict: 'double' }), { 'data-v': 'double' }),
      button(`/2 (${bpmResolves({ bpm_verdict: 'half' }, shown)}) H`, () => setBpm({ bpm_verdict: 'half' }), { 'data-v': 'half' }),
    );
  } else {
    const p = document.createElement('span');
    text(p, 'No BPM was shown: tap, pick or type the tempo.');
    box.append(p);
  }
  for (const c of bpmChoices(shown, it.bpm.candidates).filter((c) => c.label === 'candidate')) {
    box.append(button(`Pick ${c.value}`, () => setBpm(bpmAnswer(c.value, shown))));
  }
}

function renderKey() {
  const it = S.item;
  const box = $('key-buttons');
  box.replaceChildren();
  const shown = it.key.value;
  if (shown) {
    box.append(
      button(`Correct (${shown}) K`, () => setKey({ key_verdict: 'correct' }), { 'data-v': 'correct' }),
      button(`Relative (${relativeKey(shown)}) R`, () => setKey({ key_verdict: 'relative' }), { 'data-v': 'relative' }),
    );
  } else {
    const p = document.createElement('span');
    text(p, 'No key was shown: pick one or "No key".');
    box.append(p);
  }
  for (const c of keyChoices(shown, it.key.candidates).filter((c) => c.label === 'candidate')) {
    box.append(button(`Pick ${c.name}`, () => setKey(keyAnswer(c.name, shown))));
  }
}

function renderMetro() {
  const it = S.item;
  const box = $('metro-choices');
  box.replaceChildren();
  const label = document.createElement('span');
  text(label, 'Click at:');
  box.append(label);
  for (const c of bpmChoices(it.bpm.value, it.bpm.candidates)) {
    const b = button(`${c.value}${c.label === 'shown' ? ' (shown)' : c.label === 'candidate' ? '' : ` (${c.label})`}`, () => {
      S.metroBpm = c.value;
      renderMetroPressed();
    });
    b.dataset.bpm = String(c.value);
    box.append(b);
  }
  renderMetroPressed();
}

function renderMetroPressed() {
  for (const b of $('metro-choices').querySelectorAll('button')) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.bpm) === S.metroBpm));
  }
}

function renderDrone() {
  const it = S.item;
  const box = $('drone-choices');
  box.replaceChildren();
  const label = document.createElement('span');
  text(label, 'Drone:');
  box.append(label);
  for (const c of keyChoices(it.key.value, it.key.candidates)) {
    const b = button(`${c.name}${c.label === 'candidate' ? '' : ` (${c.label})`}`, () => toggleDrone(c, b));
    b.dataset.key = c.name;
    b.setAttribute('aria-pressed', 'false');
    box.append(b);
  }
}

function renderPrefill() {
  const p = S.item.prefill;
  const bp = $('bpm-prefill');
  const kp = $('key-prefill');
  bp.hidden = !(p && p.tempo != null);
  kp.hidden = !(p && p.key);
  if (!bp.hidden) text($('bpm-prefill-text'), `Samplette says ${p.tempo} BPM.`);
  if (!kp.hidden) text($('key-prefill-text'), `Samplette says ${p.key}.`);
}

function describeBpm(a) {
  if (!a) return 'none (skipped)';
  const v = bpmResolves(a, S.item.bpm.value);
  return a.bpm_verdict === 'wrong' ? `wrong, true BPM ${v}` : `${a.bpm_verdict} -> ${v}`;
}

function describeKey(a) {
  if (!a) return 'none (skipped)';
  if (a.atonal) return 'no key (atonal)';
  if (a.true_key) return `wrong, true key ${a.true_key}`;
  return a.key_verdict === 'relative' ? `relative -> ${relativeKey(S.item.key.value)}` : `correct -> ${S.item.key.value}`;
}

function renderAnswers() {
  const a = S.answers;
  text($('bpm-answer'), describeBpm(a.bpm));
  text($('key-answer'), describeKey(a.key));
  text($('db-answer'), a.downbeatOk === undefined ? 'none (skipped)' : a.downbeatOk ? 'OK' : 'wrong');
  for (const b of $('bpm-buttons').querySelectorAll('button[data-v]')) {
    b.setAttribute('aria-pressed', String(!!a.bpm && !a.bpm.true_bpm && a.bpm.bpm_verdict === b.dataset.v));
  }
  for (const b of $('key-buttons').querySelectorAll('button[data-v]')) {
    b.setAttribute('aria-pressed', String(!!a.key && !a.key.true_key && !a.key.atonal && a.key.key_verdict === b.dataset.v));
  }
  $('db-ok').setAttribute('aria-pressed', String(a.downbeatOk === true));
  $('db-bad').setAttribute('aria-pressed', String(a.downbeatOk === false));
  const any = !!a.bpm || !!a.key || typeof a.downbeatOk === 'boolean';
  const ok = any && S.played && S.item && S.item.audio.available && !S.saving;
  $('save').disabled = !ok;
  $('save').title = !S.played ? 'Play the clip first' : !any ? 'Answer at least one part' : '';
}

function setBpm(a) {
  if (!a) {
    status('That BPM is outside 20-400.');
    return;
  }
  S.answers.bpm = a;
  renderAnswers();
}

function setKey(a) {
  if (!a) return;
  S.answers.key = a;
  renderAnswers();
}

function setDownbeat(v) {
  S.answers.downbeatOk = v;
  renderAnswers();
}

// ------------------------------------------------------------------------------------------- audio

function ensureCtx() {
  if (!S.ctx) {
    S.ctx = new AudioContext();
    S.loopGain = S.ctx.createGain();
    S.clickGain = S.ctx.createGain();
    S.loopGain.connect(S.ctx.destination);
    S.clickGain.connect(S.ctx.destination);
    S.loopGain.gain.value = Number($('loop-vol').value);
    S.clickGain.gain.value = Number($('click-vol').value);
  }
  if (S.ctx.state === 'suspended') S.ctx.resume();
  return S.ctx;
}

async function loadBuffer(it) {
  if (S.bufferFor === it.capture_id && S.buffer) return S.buffer;
  const r = await fetch(it.audio.url);
  if (!r.ok) throw new Error(`audio HTTP ${r.status}`);
  const data = await r.arrayBuffer();
  const buf = await S.ctx.decodeAudioData(data);
  S.buffer = buf;
  S.bufferFor = it.capture_id;
  return buf;
}

async function play() {
  const it = S.item;
  if (!it || !it.audio.available) return;
  ensureCtx();
  stopLoop(true);
  let buf;
  S.loading = true;
  try {
    buf = await loadBuffer(it);
  } catch (e) {
    S.loading = false;
    status(`Could not play: ${e.message}`);
    it.audio.available = false;
    $('audio-missing').hidden = false;
    renderAnswers();
    return;
  }
  S.loading = false;
  if (S.item !== it) return;
  const src = S.ctx.createBufferSource();
  src.buffer = buf;
  src.loop = true;
  src.connect(S.loopGain);
  S.start = S.ctx.currentTime + 0.05;
  src.start(S.start);
  S.src = src;
  S.scheduledUntil = S.start;
  S.timer = setInterval(scheduleClicks, TICK_MS);
  S.played = true;
  S.wasPlaying = true;
  text($('play'), 'Stop (Space)');
  renderAnswers();
}

function stopLoop(keepFlag = false) {
  if (S.src) {
    try {
      S.src.stop();
    } catch {
      /* already stopped */
    }
    S.src.disconnect();
    S.src = null;
  }
  if (S.timer) clearInterval(S.timer);
  S.timer = null;
  if (!keepFlag) S.wasPlaying = false;
  text($('play'), 'Play loop (Space)');
}

function scheduleClicks() {
  if (!S.src || !S.item) return;
  const now = S.ctx.currentTime;
  const t0 = Math.max(S.scheduledUntil, now);
  const t1 = now + LOOKAHEAD_S;
  if (t1 <= t0) return;
  S.scheduledUntil = t1;
  if (!$('click-on').checked || !S.metroBpm) return;
  const anchor = Number.isFinite(S.item.downbeat.anchor_s) ? S.item.downbeat.anchor_s : 0;
  const clicks = clicksInWindow(
    { start: S.start, len: S.buffer.duration, anchor, bpm: S.metroBpm, beatsPerBar: S.item.downbeat.beats_per_bar || 4 },
    t0,
    t1,
  );
  for (const c of clicks) {
    const o = S.ctx.createOscillator();
    const g = S.ctx.createGain();
    o.frequency.value = c.accent ? 1760 : 1100;
    g.gain.setValueAtTime(c.accent ? 1 : 0.6, c.time);
    g.gain.exponentialRampToValueAtTime(0.001, c.time + 0.04);
    o.connect(g).connect(S.clickGain);
    o.start(c.time);
    o.stop(c.time + 0.05);
  }
}

function toggleDrone(choice, btn) {
  const was = S.drone && S.drone.name === choice.name;
  stopDrone();
  if (was) return;
  ensureCtx();
  const o = S.ctx.createOscillator();
  const g = S.ctx.createGain();
  o.type = 'sine';
  o.frequency.value = choice.hz;
  g.gain.value = 0.15;
  o.connect(g).connect(S.ctx.destination);
  o.start();
  S.drone = { name: choice.name, o, g };
  btn.setAttribute('aria-pressed', 'true');
  status(`Drone: ${choice.name} (${choice.mode}) tonic ${choice.hz.toFixed(1)} Hz`);
}

function stopDrone() {
  if (S.drone) {
    try {
      S.drone.o.stop();
    } catch {
      /* stopped */
    }
    S.drone.o.disconnect();
    S.drone = null;
  }
  for (const b of $('drone-choices').querySelectorAll('button')) b.setAttribute('aria-pressed', 'false');
}

// -------------------------------------------------------------------------------------------- save

async function save() {
  const it = S.item;
  if (!it || $('save').disabled || S.saving) return;
  const a = S.answers;
  const draft = buildReview({
    reviewId: 'x',
    captureId: it.capture_id,
    bpm: a.bpm,
    key: a.key,
    downbeatOk: a.downbeatOk,
    group: it.group,
  });
  if (!draft) return;
  const json = JSON.stringify({ ...draft, review_id: undefined });
  const id = S.pending && S.pending.json === json ? S.pending.id : crypto.randomUUID();
  S.pending = { json, id };
  const body = { ...draft, review_id: id };
  S.saving = true;
  renderAnswers();
  status('Saving...');
  try {
    const r = await fetch('/v1/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (r.status !== 201) {
      let msg = `HTTP ${r.status}`;
      try {
        const e = await r.json();
        msg = `${e.error.code}: ${e.error.message}`;
      } catch {
        /* not JSON */
      }
      throw new Error(msg);
    }
  } catch (e) {
    S.saving = false;
    status(`Not saved (${e.message}). Nothing was lost: fix or press Save again.`);
    renderAnswers();
    return;
  }
  S.saving = false;
  S.done += 1;
  await nextItem();
}

// ------------------------------------------------------------------------------------------ wiring

function wire() {
  $('play').addEventListener('click', () => (S.src ? stopLoop() : play()));
  $('loop-vol').addEventListener('input', (e) => S.loopGain && (S.loopGain.gain.value = Number(e.target.value)));
  $('click-vol').addEventListener('input', (e) => S.clickGain && (S.clickGain.gain.value = Number(e.target.value)));
  $('tap').addEventListener('click', tap);
  $('bpm-typed-use').addEventListener('click', () => {
    const v = parseTypedBpm($('bpm-typed').value);
    if (v == null) return status('Type a BPM between 20 and 400, e.g. 87.5');
    setBpm(bpmAnswer(v, S.item.bpm.value));
  });
  $('bpm-prefill-use').addEventListener('click', () => setBpm(bpmAnswer(S.item.prefill.tempo, S.item.bpm.value)));
  $('key-prefill-use').addEventListener('click', () => setKey(keyAnswer(S.item.prefill.key, S.item.key.value)));
  const sel = $('key-select');
  for (const k of KEYS) {
    const o = document.createElement('option');
    o.value = k;
    text(o, k);
    sel.append(o);
  }
  $('key-select-use').addEventListener('click', () => sel.value && setKey(keyAnswer(sel.value, S.item.key.value)));
  $('key-none').addEventListener('click', () => setKey(keyAnswer('none', S.item.key.value)));
  $('db-ok').addEventListener('click', () => setDownbeat(true));
  $('db-bad').addEventListener('click', () => setDownbeat(false));
  $('clear').addEventListener('click', () => {
    S.answers = { bpm: null, key: null, downbeatOk: undefined };
    renderAnswers();
  });
  $('skip').addEventListener('click', () => nextItem());
  // Enter or Space on a focused Save button synthesises a click with detail 0: ignored (T07). Use S or a mouse.
  $('save').addEventListener('click', (e) => {
    if (e.detail === 0) return status('Press S (or click) to save.');
    save();
  });
  document.addEventListener('keydown', onKey);
}

function tap() {
  const v = S.tapper.tap(performance.now());
  text($('tap-out'), v == null ? `${S.tapper.taps.length} tap(s): keep tapping (4+)` : `Tap: ${v}`);
  if (v != null) {
    const out = $('tap-out');
    out.replaceChildren();
    const s = document.createElement('span');
    text(s, `Tap: ${v} `);
    out.append(s, button('Use tap', () => setBpm(bpmAnswer(v, S.item.bpm.value))));
  }
}

function onKey(e) {
  if (!S.item || e.metaKey || e.ctrlKey || e.altKey) return;
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  // A focused button keeps its native Space/Enter (accessibility); Save ignores those synthesised clicks.
  if (tag === 'BUTTON' && (e.key === ' ' || e.key === 'Enter')) return;
  const shown = S.item.bpm.value;
  const map = {
    ' ': () => (S.src ? stopLoop() : play()),
    c: () => Number.isFinite(shown) && setBpm(bpmAnswer(shown, shown)),
    d: () => Number.isFinite(shown) && setBpm({ bpm_verdict: 'double' }),
    h: () => Number.isFinite(shown) && setBpm({ bpm_verdict: 'half' }),
    t: tap,
    k: () => S.item.key.value && setKey({ key_verdict: 'correct' }),
    r: () => S.item.key.value && setKey({ key_verdict: 'relative' }),
    n: () => setKey(keyAnswer('none', S.item.key.value)),
    o: () => setDownbeat(true),
    x: () => setDownbeat(false),
    s: () => save(),
    ArrowRight: () => nextItem(),
    Enter: () => {}, // never submits
  };
  const fn = map[e.key.length === 1 ? e.key.toLowerCase() : e.key];
  if (fn) {
    e.preventDefault();
    fn();
  }
}

wire();
loadQueue();
