/**
 * Durable storage for OAuth state, Labourix grants and idempotency.
 *
 * With DATABASE_URL set it uses Postgres (one table, created on start), so deploys and restarts
 * keep users connected. Without it, an in-memory map (local development and tests only).
 * Only hashes of our own tokens are stored as keys; Labourix tokens are AES-GCM encrypted.
 */
import pg from "pg";

export interface RegisteredClient {
  clientId: string;
  clientName?: string;
  redirectUris: string[];
  createdAt: number;
}

/** A pending browser login: the MCP client's request plus our PKCE pair towards Labourix. */
export interface PendingAuthorization {
  clientId: string;
  redirectUri: string;
  clientState?: string;
  clientCodeChallenge: string;
  labourixVerifier: string;
}

/** A Labourix session held on behalf of one user who connected Claude or ChatGPT. */
export interface Grant {
  grantId: string;
  clientId: string;
  labourixAccessTokenSealed: string;
  labourixAccessExpiresAt: number;
  labourixRefreshTokenSealed: string;
}

export interface IssuedCode {
  grantId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
}

export interface IssuedToken {
  grantId: string;
  clientId: string;
}

type Kind = "client" | "pending" | "code" | "access" | "refresh" | "grant" | "idem";

interface Backend {
  put(kind: Kind, key: string, value: unknown, ttlMs: number, grantId?: string): Promise<void>;
  get<T>(kind: Kind, key: string): Promise<T | undefined>;
  take<T>(kind: Kind, key: string): Promise<T | undefined>;
  del(kind: Kind, key: string): Promise<void>;
  deleteGrant(grantId: string): Promise<void>;
  count(kind: Kind): Promise<number>;
  describe(): string;
}

class MemoryBackend implements Backend {
  private map = new Map<string, { value: unknown; expiresAt: number; grantId?: string }>();
  private k(kind: Kind, key: string) { return `${kind}:${key}`; }
  async put(kind: Kind, key: string, value: unknown, ttlMs: number, grantId?: string) {
    this.map.set(this.k(kind, key), { value, expiresAt: Date.now() + ttlMs, grantId });
  }
  async get<T>(kind: Kind, key: string) {
    const hit = this.map.get(this.k(kind, key));
    if (!hit) return undefined;
    if (hit.expiresAt < Date.now()) { this.map.delete(this.k(kind, key)); return undefined; }
    return hit.value as T;
  }
  async take<T>(kind: Kind, key: string) {
    const v = await this.get<T>(kind, key);
    this.map.delete(this.k(kind, key));
    return v;
  }
  async del(kind: Kind, key: string) { this.map.delete(this.k(kind, key)); }
  async deleteGrant(grantId: string) {
    for (const [k, v] of this.map) if (v.grantId === grantId) this.map.delete(k);
  }
  async count(kind: Kind) { return [...this.map.keys()].filter((k) => k.startsWith(`${kind}:`)).length; }
  describe() { return "memory"; }
}

class PostgresBackend implements Backend {
  private t: string;
  constructor(private pool: pg.Pool, schema: string) { this.t = `${schema}.mcp_kv`; }
  static async open(url: string) {
    const pool = new pg.Pool({ connectionString: url, max: 5, ssl: url.includes("sslmode=require") ? { rejectUnauthorized: false } : undefined });
    // Own schema, so the MCP never touches tables of the database it shares.
    const schema = (process.env.MCP_DB_SCHEMA ?? "mcp").replace(/[^a-z0-9_]/gi, "");
    await pool.query(`create schema if not exists ${schema}`);
    await pool.query(`create table if not exists ${schema}.mcp_kv (
      kind text not null,
      key text not null,
      value jsonb not null,
      grant_id text,
      expires_at timestamptz not null,
      primary key (kind, key))`);
    await pool.query(`create index if not exists mcp_kv_grant on ${schema}.mcp_kv (grant_id)`);
    await pool.query(`create index if not exists mcp_kv_expires on ${schema}.mcp_kv (expires_at)`);
    const backend = new PostgresBackend(pool, schema);
    setInterval(() => { pool.query(`delete from ${schema}.mcp_kv where expires_at < now()`).catch(() => undefined); }, 10 * 60_000).unref();
    return backend;
  }
  async put(kind: Kind, key: string, value: unknown, ttlMs: number, grantId?: string) {
    await this.pool.query(
      `insert into ${this.t} (kind, key, value, grant_id, expires_at) values ($1, $2, $3, $4, now() + ($5 || ' milliseconds')::interval)
       on conflict (kind, key) do update set value = excluded.value, grant_id = excluded.grant_id, expires_at = excluded.expires_at`,
      [kind, key, JSON.stringify(value), grantId ?? null, String(ttlMs)]);
  }
  async get<T>(kind: Kind, key: string) {
    const r = await this.pool.query(`select value from ${this.t} where kind = $1 and key = $2 and expires_at > now()`, [kind, key]);
    return r.rows[0]?.value as T | undefined;
  }
  async take<T>(kind: Kind, key: string) {
    const r = await this.pool.query(`delete from ${this.t} where kind = $1 and key = $2 returning value, expires_at > now() as live`, [kind, key]);
    return r.rows[0]?.live ? (r.rows[0].value as T) : undefined;
  }
  async del(kind: Kind, key: string) { await this.pool.query(`delete from ${this.t} where kind = $1 and key = $2`, [kind, key]); }
  async deleteGrant(grantId: string) {
    await this.pool.query(`delete from ${this.t} where grant_id = $1 or (kind = 'grant' and key = $1)`, [grantId]);
  }
  async count(kind: Kind) {
    const r = await this.pool.query(`select count(*)::int as n from ${this.t} where kind = $1 and expires_at > now()`, [kind]);
    return r.rows[0].n as number;
  }
  describe() { return "postgres"; }
}

let backend: Backend = new MemoryBackend();

export async function initStore() {
  const url = process.env.DATABASE_URL;
  if (url) backend = await PostgresBackend.open(url);
  else if (process.env.NODE_ENV === "production") console.warn("DATABASE_URL not set: sessions are kept in memory and lost on restart");
  return backend.describe();
}

const DAY = 24 * 3600_000;

export const store = {
  describe: () => backend.describe(),

  putClient: (c: RegisteredClient) => backend.put("client", c.clientId, c, 365 * DAY),
  getClient: (id: string) => backend.get<RegisteredClient>("client", id),
  countClients: () => backend.count("client"),

  putPending: (state: string, p: PendingAuthorization, ttlMs: number) => backend.put("pending", state, p, ttlMs),
  takePending: (state: string) => backend.take<PendingAuthorization>("pending", state),

  putCode: (hash: string, c: IssuedCode, ttlMs: number) => backend.put("code", hash, c, ttlMs, c.grantId),
  takeCode: (hash: string) => backend.take<IssuedCode>("code", hash),

  putAccess: (hash: string, t: IssuedToken, ttlMs: number) => backend.put("access", hash, t, ttlMs, t.grantId),
  getAccess: (hash: string) => backend.get<IssuedToken>("access", hash),
  putRefresh: (hash: string, t: IssuedToken, ttlMs: number) => backend.put("refresh", hash, t, ttlMs, t.grantId),
  getRefresh: (hash: string) => backend.get<IssuedToken>("refresh", hash),
  takeRefresh: (hash: string) => backend.take<IssuedToken>("refresh", hash),

  putGrant: (g: Grant) => backend.put("grant", g.grantId, g, 90 * DAY, g.grantId),
  getGrant: (id: string) => backend.get<Grant>("grant", id),
  revokeGrant: (id: string) => backend.deleteGrant(id),

  putIdem: (key: string, result: unknown, grantId: string) => backend.put("idem", key, result, DAY, grantId),
  getIdem: (key: string) => backend.get<unknown>("idem", key),
};
