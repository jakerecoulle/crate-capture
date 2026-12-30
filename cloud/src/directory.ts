// Directory: tiny deterministic Durable Objects, one per key, that the Worker uses for what a
// single Mac's Mailbox cannot answer. Keys (idFromName):
//   code:<CODE>      pairing code -> mac_id (unique across Macs), per-code try counter
//   tok:<sha256hex>  token hash -> mac_id (routing only; the Mailbox still authenticates)
//   rl:<bucket>:<key> fixed-window rate limit counter; <key> is a client hash (never a raw IP) or a UTC day
//   salt:<day>       that UTC day's random salt for client hashes; deleted 2 days later
// Instances with a lifetime (codes, rate limits) delete themselves with an alarm.
import { DurableObject } from 'cloudflare:workers';

type Row = { v: string };

export class Directory extends DurableObject {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    this.schema();
  }

  private schema() {
    this.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  }

  private get(k: string): string | null {
    const r = this.sql.exec<Row>('SELECT v FROM kv WHERE k = ?', k).toArray()[0];
    return r ? r.v : null;
  }
  private set(k: string, v: string | number) {
    this.sql.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v', k, String(v));
  }
  private async dieAt(t: number) {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur < t) await this.ctx.storage.setAlarm(t);
  }
  async alarm() {
    await this.ctx.storage.deleteAll();
    this.schema(); // the instance may stay in memory after deleteAll
  }

  // --- token routing ---
  async route(): Promise<string | null> {
    return this.get('mac_id');
  }
  async setRoute(macId: string): Promise<void> {
    this.set('mac_id', macId);
  }
  async dropRoute(): Promise<void> {
    this.sql.exec('DELETE FROM kv');
  }

  // --- pairing codes ---
  /** Reserves this code for a Mac until expiresAt. False if another live reservation holds it. */
  async reserve(macId: string, expiresAt: number, now: number): Promise<boolean> {
    const cur = this.get('mac_id');
    const exp = Number(this.get('expires_at') ?? 0);
    if (cur && exp > now && cur !== macId) return false;
    this.sql.exec('DELETE FROM kv');
    this.set('mac_id', macId);
    this.set('expires_at', expiresAt);
    this.set('tries', 0);
    await this.dieAt(expiresAt + 3600_000);
    return true;
  }

  /** One claim attempt on this code: counts it, then says where the code lives. */
  async attempt(maxTries: number, now: number): Promise<{ mac_id: string } | 'none' | 'limited'> {
    const tries = Number(this.get('tries') ?? 0) + 1;
    this.set('tries', tries);
    await this.dieAt(now + 3600_000);
    if (tries > maxTries) return 'limited';
    const mac = this.get('mac_id');
    const exp = Number(this.get('expires_at') ?? 0);
    if (!mac || exp <= now || this.get('used')) return 'none';
    return { mac_id: mac };
  }

  async markUsed(): Promise<void> {
    this.set('used', 1);
  }

  // --- rate limits ---
  /** Fixed window. Counts this hit; ok if it is within `limit`. A new window (when the last one has ended)
   *  ends at `resetAt`: now + window for a rolling bucket, the next UTC midnight for a daily one. */
  async hit(limit: number, resetAt: number, now: number): Promise<{ ok: boolean; reset_at: number }> {
    let end = Number(this.get('end') ?? 0);
    let n = Number(this.get('n') ?? 0);
    if (now >= end) {
      end = resetAt;
      n = 0;
    }
    n += 1;
    this.set('end', end);
    this.set('n', n);
    await this.dieAt(end);
    return { ok: n <= limit, reset_at: end };
  }

  // --- client-hash salt ---
  /** This instance's random salt (hex), made on first use. Lives two days, so yesterday's hashes stop linking. */
  async salt(now: number): Promise<string> {
    let s = this.get('salt');
    if (!s) {
      s = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
      this.set('salt', s);
      await this.dieAt(now + 2 * 24 * 3600_000);
    }
    return s;
  }
}
