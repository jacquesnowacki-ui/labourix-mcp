/**
 * Token and client storage.
 *
 * v0.1 keeps everything in memory: a restart signs every user out. Before the directory
 * submission this must move to Postgres (Railway) behind the same interface.
 * Only hashes of our own tokens are kept; Labourix refresh tokens are AES-GCM encrypted.
 */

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
  expiresAt: number;
}

/** A Labourix session held on behalf of one user who connected Claude or ChatGPT. */
export interface Grant {
  grantId: string;
  clientId: string;
  labourixAccessToken: string; // short-lived (≤15 min), kept in memory only
  labourixAccessExpiresAt: number;
  labourixRefreshTokenSealed: string;
}

export interface IssuedCode {
  grantId: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  expiresAt: number;
}

export interface IssuedToken {
  grantId: string;
  clientId: string;
  expiresAt: number;
}

class TtlMap<V extends { expiresAt: number }> {
  private map = new Map<string, V>();
  set(k: string, v: V) { this.map.set(k, v); }
  get(k: string): V | undefined {
    const v = this.map.get(k);
    if (v && v.expiresAt < Date.now()) { this.map.delete(k); return undefined; }
    return v;
  }
  take(k: string): V | undefined { const v = this.get(k); this.map.delete(k); return v; }
  deleteWhere(pred: (v: V) => boolean) { for (const [k, v] of this.map) if (pred(v)) this.map.delete(k); }
}

export const store = {
  clients: new Map<string, RegisteredClient>(),
  pending: new TtlMap<PendingAuthorization>(),   // key: our state towards Labourix
  codes: new TtlMap<IssuedCode>(),               // key: sha256(code)
  accessTokens: new TtlMap<IssuedToken>(),       // key: sha256(token)
  refreshTokens: new TtlMap<IssuedToken>(),      // key: sha256(token)
  grants: new Map<string, Grant>(),

  revokeGrant(grantId: string) {
    this.grants.delete(grantId);
    this.accessTokens.deleteWhere((t) => t.grantId === grantId);
    this.refreshTokens.deleteWhere((t) => t.grantId === grantId);
  },
};
