// Mailbox: one Durable Object per mac_id (contracts/relay-v1.md). Holds the Mac's secret hash,
// the pairing code, the phones, the drops and their encrypted chunks in SQLite, and the Mac's
// single WebSocket (hibernation API). The server never sees plaintext audio, titles or keys.
import { DurableObject } from 'cloudflare:workers';
import type { Directory } from './directory';
import {
  BYTES_PER_MAC_DAY, DROPS_PER_HOUR, DROPS_PER_MAC_DAY, E, Err, HOUR, IDLE_MS, KEEP_MS, MAX_CT_CHUNK, MAX_PENDING_BYTES,
  REDELIVER_MS, Res, bearer, dayStart, iso, newId, newToken, nextMidnight, ok, sameHash, secsUntil, sha256hex,
} from './util';

export type DropRow = {
  drop_id: string; phone_id: string; state: string; n: number; bytes: number; meta: string | null;
  created_at: number; expires_at: number; pushed_at: number | null; result: string | null; held: number;
};
type PhoneRow = { phone_id: string; phone_name: string; token_hash: string; paired_at: number; last_used_at: number | null };
type Who = { kind: 'mac' } | { kind: 'phone'; phone_id: string };
type Attach = { hello: boolean; at: number };

const PENDING = "('uploading','uploaded','delivering','waiting')";
/** Rows that still hold audio: pending ones, and retryable failures (leader ruling 1). */
const HOLDS = `(state IN ${PENDING} OR (state = 'failed' AND held = 1))`;
const FINAL = new Set(['placed', 'duplicate', 'failed']);
/** A socket with no ping or message for this long is treated as dead when a new one arrives. */
export const STALE_SOCKET_MS = 90_000;

export class Mailbox extends DurableObject {
  private sql: SqlStorage;
  private directory?: DurableObjectNamespace<Directory>;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    this.directory = (env as { DIRECTORY?: DurableObjectNamespace<Directory> } | undefined)?.DIRECTORY;
    this.schema();
    // Answered by the runtime without waking the object: free keep-alives.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
  }

  private schema() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pairing (code TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS phones (phone_id TEXT PRIMARY KEY, phone_name TEXT NOT NULL, token_hash TEXT NOT NULL,
        paired_at INTEGER NOT NULL, last_used_at INTEGER);
      CREATE TABLE IF NOT EXISTS drops (drop_id TEXT PRIMARY KEY, phone_id TEXT NOT NULL, state TEXT NOT NULL,
        n INTEGER NOT NULL, bytes INTEGER NOT NULL, meta TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        pushed_at INTEGER, result TEXT, held INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS drops_state ON drops(state);
      CREATE TABLE IF NOT EXISTS chunks (drop_id TEXT NOT NULL, i INTEGER NOT NULL, body BLOB NOT NULL, PRIMARY KEY (drop_id, i));
    `);
  }

  // ---------- small helpers ----------
  private metaGet(k: string): string | null {
    const r = this.sql.exec<{ v: string }>('SELECT v FROM meta WHERE k = ?', k).toArray()[0];
    return r ? r.v : null;
  }
  private metaSet(k: string, v: string) {
    this.sql.exec('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, v);
  }
  private drop(id: string): DropRow | null {
    return this.sql.exec<DropRow>('SELECT * FROM drops WHERE drop_id = ?', id).toArray()[0] ?? null;
  }
  private have(id: string): number[] {
    return this.sql.exec<{ i: number }>('SELECT i FROM chunks WHERE drop_id = ? ORDER BY i', id).toArray().map((r) => r.i);
  }
  private haveCount(id: string): number {
    return this.sql.exec<{ c: number }>('SELECT count(*) AS c FROM chunks WHERE drop_id = ?', id).one().c;
  }

  /** Authenticates a bearer token against the Mac secret and every phone, each compare in constant time. */
  private async who(token: string | null, now = Date.now()): Promise<Who | null> {
    if (!token) return null;
    const secret = this.metaGet('secret_hash');
    if (!secret) return null;
    const h = await sha256hex(token);
    let found: Who | null = sameHash(h, secret) ? { kind: 'mac' } : null;
    for (const p of this.sql.exec<PhoneRow>('SELECT phone_id, token_hash FROM phones').toArray()) {
      if (sameHash(h, p.token_hash) && !found) found = { kind: 'phone', phone_id: p.phone_id };
    }
    if (found?.kind === 'phone') this.sql.exec('UPDATE phones SET last_used_at = ? WHERE phone_id = ?', now, found.phone_id);
    return found;
  }
  private async mac(token: string | null): Promise<boolean> {
    return (await this.who(token))?.kind === 'mac';
  }

  /** The Mac's socket once it has said hello. */
  private socket(): WebSocket | null {
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() as Attach | null)?.hello) return ws;
    }
    return null;
  }
  private send(ws: WebSocket, msg: unknown) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      /* closed under us: redelivery covers it */
    }
  }
  private frame(d: DropRow) {
    return { t: 'drop', drop_id: d.drop_id, n: d.n, bytes: d.bytes, meta: d.meta, created_at: iso(d.created_at) };
  }
  private pushDrop(ws: WebSocket, d: DropRow, now: number) {
    this.send(ws, this.frame(d));
    this.sql.exec("UPDATE drops SET state = 'delivering', pushed_at = ? WHERE drop_id = ?", now, d.drop_id);
  }

  /** When this Mac's device last opened its socket (or the Mac was made). Macs from before the hardening
   *  have none: the first schedule() stamps now, so they get the full 60 days from then. */
  private lastSeen(now: number): number | null {
    if (!this.metaGet('mac_id')) return null;
    const v = this.metaGet('last_seen');
    if (v !== null) return Number(v);
    this.metaSet('last_seen', String(now));
    return now;
  }

  /** One alarm covers redelivery (60 s), expiry of undelivered audio and of status rows (7 days), and the
   *  idle-Mac cleanup (60 days without a socket). */
  private async schedule() {
    const t: number[] = [];
    const seen = this.lastSeen(Date.now());
    if (seen !== null) t.push(seen + IDLE_MS);
    const exp = this.sql.exec<{ t: number | null }>('SELECT min(expires_at) AS t FROM drops').one().t;
    if (exp !== null) t.push(exp);
    const pair = this.sql.exec<{ t: number | null }>('SELECT min(expires_at) AS t FROM pairing').one().t;
    if (pair !== null) t.push(pair);
    if (this.socket()) {
      const p = this.sql.exec<{ t: number | null }>("SELECT min(pushed_at) AS t FROM drops WHERE state = 'delivering'").one().t;
      if (p !== null) t.push(p + REDELIVER_MS);
    }
    if (t.length) await this.ctx.storage.setAlarm(Math.max(Math.min(...t), Date.now() + 1000));
    else await this.ctx.storage.deleteAlarm();
  }

  async alarm() {
    const now = Date.now();
    const seen = this.lastSeen(now);
    if (seen !== null && now >= seen + IDLE_MS) {
      if (this.ctx.getWebSockets().length) this.metaSet('last_seen', String(now)); // a socket held open all along
      else return this.forget();
    }
    // Undelivered audio past 7 days: delete chunks, keep an `expired` status row for 7 more days.
    const due = this.sql.exec<{ drop_id: string }>(`SELECT drop_id FROM drops WHERE ${HOLDS} AND expires_at <= ?`, now).toArray();
    for (const { drop_id } of due) {
      this.sql.exec('DELETE FROM chunks WHERE drop_id = ?', drop_id);
      this.sql.exec("UPDATE drops SET state = 'expired', meta = NULL, result = NULL, pushed_at = NULL, held = 0, expires_at = ? WHERE drop_id = ?",
        now + KEEP_MS, drop_id);
    }
    // Status rows past their 7 days.
    this.sql.exec(`DELETE FROM drops WHERE NOT ${HOLDS} AND expires_at <= ?`, now);
    this.sql.exec('DELETE FROM pairing WHERE expires_at <= ?', now);
    // Redelivery: pushed but not acked within 60 s.
    const ws = this.socket();
    if (ws) {
      const late = this.sql.exec<DropRow>("SELECT * FROM drops WHERE state = 'delivering' AND pushed_at <= ? ORDER BY created_at",
        now - REDELIVER_MS).toArray();
      for (const d of late) this.pushDrop(ws, d, now);
    }
    await this.schedule();
  }

  /** Idle cleanup: drop the Directory routes for the Mac and every phone, then every row. If a route call
   *  throws, the alarm is retried and nothing is lost. */
  private async forget() {
    const phones = this.sql.exec<{ token_hash: string }>('SELECT token_hash FROM phones').toArray().map((p) => p.token_hash);
    const secret = this.metaGet('secret_hash');
    const hashes = secret ? [secret, ...phones] : phones;
    const dir = this.directory;
    if (dir) await Promise.all(hashes.map((h) => dir.get(dir.idFromName(`tok:${h}`)).dropRoute()));
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schema();
  }

  // ---------- Mac ----------
  async init(macId: string, macName: string, secretHash: string): Promise<void> {
    this.metaSet('mac_id', macId);
    this.metaSet('mac_name', macName);
    this.metaSet('secret_hash', secretHash);
    this.metaSet('last_seen', String(Date.now()));
    await this.schedule();
  }

  async checkMac(token: string): Promise<boolean> {
    return this.mac(token);
  }

  /** Stores a new pairing code, replacing any previous one. */
  async setPairing(token: string, code: string, expiresAt: number): Promise<boolean> {
    if (!(await this.mac(token))) return false;
    this.sql.exec('DELETE FROM pairing');
    this.sql.exec('INSERT INTO pairing (code, expires_at) VALUES (?, ?)', code, expiresAt);
    await this.schedule();
    return true;
  }

  async listPhones(token: string): Promise<Res<{ phones: unknown[] }>> {
    if (!(await this.mac(token))) return E.unauth();
    const phones = this.sql.exec<PhoneRow>('SELECT phone_id, phone_name, paired_at, last_used_at FROM phones ORDER BY paired_at').toArray()
      .map((p) => ({ phone_id: p.phone_id, phone_name: p.phone_name, paired_at: iso(p.paired_at), last_used_at: p.last_used_at === null ? null : iso(p.last_used_at) }));
    return ok({ phones });
  }

  /** Revokes a phone. Returns its token hash so the Worker can drop the routing entry. */
  async revokePhone(token: string, phoneId: string): Promise<Res<string>> {
    if (!(await this.mac(token))) return E.unauth();
    const p = this.sql.exec<{ token_hash: string }>('SELECT token_hash FROM phones WHERE phone_id = ?', phoneId).toArray()[0];
    if (!p) return E.notFound();
    this.sql.exec('DELETE FROM phones WHERE phone_id = ?', phoneId);
    return ok(p.token_hash);
  }

  /** Reset cloud link: wipes everything. Returns every token hash for routing cleanup. */
  async wipe(token: string): Promise<Res<string[]>> {
    if (!(await this.mac(token))) return E.unauth();
    const phones = this.sql.exec<{ token_hash: string }>('SELECT token_hash FROM phones').toArray().map((p) => p.token_hash);
    const hashes = [this.metaGet('secret_hash')!, ...phones];
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4001, 'RESET');
      } catch {
        /* already closed */
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.schema(); // the instance may stay in memory: keep later calls answering 401, not 500
    return ok(hashes);
  }

  // ---------- pairing ----------
  async claim(code: string, phoneName: string): Promise<Res<{ phone_id: string; phone_token: string; mac_id: string; mac_name: string; token_hash: string }>> {
    const now = Date.now();
    const p = this.sql.exec<{ code: string; expires_at: number }>('SELECT * FROM pairing').toArray()[0];
    if (!p || !sameHash(p.code, code) || p.expires_at <= now) return E.pairCode();
    this.sql.exec('DELETE FROM pairing'); // single use
    const phone_id = newId();
    const phone_token = newToken();
    const token_hash = await sha256hex(phone_token);
    this.sql.exec('INSERT INTO phones (phone_id, phone_name, token_hash, paired_at) VALUES (?, ?, ?, ?)', phone_id, phoneName, token_hash, now);
    const ws = this.socket();
    if (ws) this.send(ws, { t: 'phone_paired', phone_id, phone_name: phoneName });
    return ok({ phone_id, phone_token, mac_id: this.metaGet('mac_id')!, mac_name: this.metaGet('mac_name')!, token_hash });
  }

  // ---------- drops ----------
  async putDrop(token: string, dropId: string, meta: string, n: number, bytes: number): Promise<Res<{ state: string; have: number[] }>> {
    const now = Date.now();
    const who = await this.who(token, now);
    if (who?.kind !== 'phone') return E.unauth();
    const d = this.drop(dropId);
    if (d) {
      if (d.phone_id !== who.phone_id) return E.conflict('That drop id is taken');
      if (d.n !== n || d.bytes !== bytes) return E.conflict('Drop size does not match the first upload');
      if (d.state === 'uploading') {
        return ok({ state: 'uploading', have: this.have(dropId) });
      }
      // Complete (or finished): nothing left to send.
      const all = Array.from({ length: d.n }, (_, k) => k);
      return ok({ state: d.state, have: d.state === 'expired' ? [] : all });
    }
    const recent = this.sql.exec<{ c: number; t: number | null }>('SELECT count(*) AS c, min(created_at) AS t FROM drops WHERE phone_id = ? AND created_at > ?',
      who.phone_id, now - HOUR).one();
    if (recent.c >= DROPS_PER_HOUR) return E.rate('60 drops per hour per phone', secsUntil((recent.t ?? now) + HOUR, now));
    // Hardening: per Mac per UTC day (every phone together), counted from the drop rows (kept >= 7 days).
    const today = this.sql.exec<{ c: number; s: number | null }>('SELECT count(*) AS c, sum(bytes) AS s FROM drops WHERE created_at >= ?', dayStart(now)).one();
    const wait = secsUntil(nextMidnight(now), now);
    if (today.c >= DROPS_PER_MAC_DAY) return E.daily(`${DROPS_PER_MAC_DAY} drops a day per Mac`, wait);
    if ((today.s ?? 0) + bytes > BYTES_PER_MAC_DAY) return E.daily('2 GB a day per Mac', wait);
    const pending = this.sql.exec<{ s: number | null }>(`SELECT sum(bytes) AS s FROM drops WHERE ${HOLDS}`).one().s ?? 0;
    // Pending audio drains as soon as the device is online; otherwise suggest an hour.
    if (pending + bytes > MAX_PENDING_BYTES) return E.full(this.socket() ? 60 : 3600);
    this.sql.exec("INSERT INTO drops (drop_id, phone_id, state, n, bytes, meta, created_at, expires_at) VALUES (?, ?, 'uploading', ?, ?, ?, ?, ?)",
      dropId, who.phone_id, n, bytes, meta, now, now + KEEP_MS);
    await this.schedule();
    return ok({ state: 'uploading', have: [] });
  }

  async putChunk(token: string, dropId: string, i: number, body: ArrayBuffer): Promise<Res<{ have_count: number }>> {
    const now = Date.now();
    const who = await this.who(token, now);
    if (who?.kind !== 'phone') return E.unauth();
    const d = this.drop(dropId);
    if (!d || d.phone_id !== who.phone_id) return E.notFound();
    if (i >= d.n) return E.bad('Chunk index out of range');
    if (d.state !== 'uploading') {
      if (d.state === 'expired' || FINAL.has(d.state)) return E.conflict(`Drop is ${d.state}`);
      return ok({ have_count: d.n }); // already complete: idempotent
    }
    // Every chunk but the last is exactly 1 MiB of plaintext; the last carries the rest of X-Bytes.
    const want = i < d.n - 1 ? MAX_CT_CHUNK : d.bytes - (d.n - 1) * MAX_CT_CHUNK;
    if (body.byteLength !== want) return E.bad(`Chunk ${i} must be ${want} bytes`);
    this.sql.exec('INSERT OR IGNORE INTO chunks (drop_id, i, body) VALUES (?, ?, ?)', dropId, i, body);
    const have_count = this.haveCount(dropId);
    if (have_count === d.n) {
      this.sql.exec("UPDATE drops SET state = 'uploaded' WHERE drop_id = ?", dropId);
      const ws = this.socket();
      if (ws) this.pushDrop(ws, this.drop(dropId)!, now);
      await this.schedule();
    }
    return ok({ have_count });
  }

  async getDrop(token: string, dropId: string): Promise<Res<{ drop_id: string; state: string; result?: unknown; mac_online: boolean }>> {
    const who = await this.who(token);
    if (!who) return E.unauth();
    const d = this.drop(dropId);
    if (!d || (who.kind === 'phone' && d.phone_id !== who.phone_id)) return E.notFound();
    const out: { drop_id: string; state: string; result?: unknown; mac_online: boolean } = {
      drop_id: d.drop_id, state: d.state, mac_online: this.socket() !== null,
    };
    if (d.result) out.result = JSON.parse(d.result);
    return ok(out);
  }

  async getChunk(token: string, dropId: string, i: number): Promise<Res<ArrayBuffer>> {
    if (!(await this.mac(token))) return E.unauth();
    const r = this.sql.exec<{ body: ArrayBuffer }>('SELECT body FROM chunks WHERE drop_id = ? AND i = ?', dropId, i).toArray()[0];
    if (!r) return E.notFound();
    return ok(r.body);
  }

  /** Phone's Retry (leader ruling 1): a retryable failure still holds its chunks, so it goes back to
   *  `uploaded` and is pushed again; a non-retryable one has no audio left and answers 409. */
  async retry(token: string, dropId: string): Promise<Res<{ state: string; have: number[] }>> {
    const now = Date.now();
    const who = await this.who(token, now);
    if (who?.kind !== 'phone') return E.unauth();
    const d = this.drop(dropId);
    if (!d || d.phone_id !== who.phone_id) return E.notFound();
    if (d.state !== 'failed' || !d.held) {
      return E.conflict(d.state === 'failed' ? 'This drop cannot be retried: send it again' : `Only a failed drop can be retried (this one is ${d.state})`);
    }
    this.sql.exec("UPDATE drops SET state = 'uploaded', result = NULL, held = 0, pushed_at = NULL WHERE drop_id = ?", dropId);
    const ws = this.socket();
    if (ws) this.pushDrop(ws, this.drop(dropId)!, now);
    await this.schedule();
    return ok({ state: this.drop(dropId)!.state, have: Array.from({ length: d.n }, (_, k) => k) });
  }

  // ---------- WebSocket ----------
  async fetch(req: Request): Promise<Response> {
    if (req.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return json(E.bad('Expected a WebSocket upgrade'));
    if (!(await this.mac(bearer(req)))) return json(E.unauth());
    const now = Date.now();
    this.metaSet('last_seen', String(now)); // the device is alive: restarts the 60-day idle clock
    await this.schedule();
    for (const old of this.ctx.getWebSockets()) {
      const a = old.deserializeAttachment() as Attach | null;
      const seen = Math.max(a?.at ?? 0, this.ctx.getWebSocketAutoResponseTimestamp(old)?.getTime() ?? 0);
      if (now - seen > STALE_SOCKET_MS) {
        try {
          old.close(4008, 'STALE'); // half-open socket from a crashed device: let the new one in
        } catch {
          /* already closed */
        }
        continue;
      }
      // One socket per Mac: the second one is told why and closed.
      const [client, server] = Object.values(new WebSocketPair());
      server.accept();
      server.send(JSON.stringify({ t: 'error', code: 'ALREADY_CONNECTED', message: 'Another device is connected for this Mac' }));
      server.close(4009, 'ALREADY_CONNECTED');
      return new Response(null, { status: 101, webSocket: client });
    }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ hello: false, at: now } satisfies Attach);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    const now = Date.now();
    const a = (ws.deserializeAttachment() as Attach | null) ?? { hello: false, at: now };
    ws.serializeAttachment({ ...a, at: now });
    if (typeof raw !== 'string' || raw.length > 8192) return;
    let m: { t?: unknown; drop_id?: unknown; result?: unknown };
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.t === 'hello') {
      ws.serializeAttachment({ hello: true, at: now } satisfies Attach);
      this.send(ws, { t: 'welcome', mac_name: this.metaGet('mac_name') });
      const pending = this.sql.exec<DropRow>("SELECT * FROM drops WHERE state IN ('uploaded','delivering','waiting') ORDER BY created_at").toArray();
      for (const d of pending) {
        // Ruling 6: held drops are re-sent so a restarted device can hold them again. They stay
        // `waiting` (the phone keeps "press Drop in") and are not on the 60 s redelivery clock.
        if (d.state === 'waiting') this.send(ws, this.frame(d));
        else this.pushDrop(ws, d, now);
      }
      await this.schedule();
    } else if (m.t === 'ack' && typeof m.drop_id === 'string' && m.result && typeof m.result === 'object') {
      this.ack(m.drop_id, m.result as Record<string, unknown>, now);
      await this.schedule();
    }
  }

  private ack(dropId: string, r: Record<string, unknown>, now: number) {
    const d = this.drop(dropId);
    if (!d || !['uploaded', 'delivering', 'waiting'].includes(d.state)) return;
    const status = r.status;
    if (status !== 'waiting' && !(typeof status === 'string' && FINAL.has(status))) return;
    // Status rows keep no names: track_name is dropped, the message is clipped.
    const result: Record<string, unknown> = { status };
    if (Number.isInteger(r.track_number)) result.track_number = r.track_number;
    if (typeof r.bar === 'number' && Number.isFinite(r.bar)) result.bar = r.bar;
    if (typeof r.code === 'string') result.code = r.code.slice(0, 40);
    if (typeof r.message === 'string') result.message = r.message.slice(0, 200);
    if (status === 'failed') result.retryable = r.retryable === true;
    if (status === 'waiting') {
      this.sql.exec("UPDATE drops SET state = 'waiting', result = ?, pushed_at = NULL WHERE drop_id = ?", JSON.stringify(result), dropId);
      return;
    }
    if (status === 'failed' && result.retryable) {
      // Retryable: keep chunks and meta until the drop's own 7-day expiry, so Retry can re-push.
      this.sql.exec("UPDATE drops SET state = 'failed', result = ?, held = 1, pushed_at = NULL WHERE drop_id = ?", JSON.stringify(result), dropId);
      return;
    }
    this.sql.exec('DELETE FROM chunks WHERE drop_id = ?', dropId);
    this.sql.exec('UPDATE drops SET state = ?, result = ?, meta = NULL, pushed_at = NULL, held = 0, expires_at = ? WHERE drop_id = ?',
      status, JSON.stringify(result), now + KEEP_MS, dropId);
  }

  async webSocketClose(ws: WebSocket, code: number) {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, 'bye');
    } catch {
      /* already closed */
    }
  }
}

export function json(r: Err | { ok: true; v: unknown }, status = 200): Response {
  if (!r.ok) {
    if (r.retry_after === undefined) return Response.json({ code: r.code, message: r.message }, { status: r.status });
    return Response.json({ code: r.code, message: r.message, retry_after: r.retry_after },
      { status: r.status, headers: { 'Retry-After': String(r.retry_after) } });
  }
  return Response.json(r.v, { status });
}
