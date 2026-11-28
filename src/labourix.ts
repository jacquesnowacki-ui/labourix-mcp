import { config, labourixCallbackUrl } from "./config.js";
import { decrypt, encrypt } from "./crypto.js";
import { Grant, store } from "./store.js";

interface LabourixTokenResponse {
  accessToken: string;
  refreshToken: string;
  tokenType?: string;
  expiresAt: string; // ISO instant
}

export class LabourixError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function postForm(path: string, form: Record<string, string>): Promise<LabourixTokenResponse> {
  const res = await fetch(`${config.apiUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
  });
  if (!res.ok) throw new LabourixError(res.status, `Labourix auth ${path} failed (${res.status})`);
  return (await res.json()) as LabourixTokenResponse;
}

/** Browser authorization endpoint published by Labourix for our registered client. */
export async function authorizationEndpoint(): Promise<string> {
  const res = await fetch(`${config.apiUrl}/desktop/v1/auth/configuration?client_id=${encodeURIComponent(config.labourixClientId)}`);
  if (!res.ok) throw new LabourixError(res.status, "Labourix remote connector is not enabled");
  const body = (await res.json()) as { authorizationEndpoint: string };
  return body.authorizationEndpoint;
}

export async function exchangeCode(code: string, verifier: string) {
  return postForm("/desktop/v1/auth/token", {
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: labourixCallbackUrl(),
    client_id: config.labourixClientId,
  });
}

export function grantFromTokens(grantId: string, clientId: string, t: LabourixTokenResponse): Grant {
  return {
    grantId,
    clientId,
    labourixAccessToken: t.accessToken,
    labourixAccessExpiresAt: Date.parse(t.expiresAt),
    labourixRefreshTokenSealed: encrypt(t.refreshToken),
  };
}

const refreshing = new Map<string, Promise<Grant>>();

/** Labourix refresh tokens rotate and are one-time: serialize refreshes per grant. */
async function freshGrant(grant: Grant): Promise<Grant> {
  if (grant.labourixAccessExpiresAt - Date.now() > 60_000) return grant;
  const inFlight = refreshing.get(grant.grantId);
  if (inFlight) return inFlight;
  const p = (async () => {
    try {
      const t = await postForm("/desktop/v1/auth/refresh", {
        grant_type: "refresh_token",
        refresh_token: decrypt(grant.labourixRefreshTokenSealed),
        client_id: config.labourixClientId,
      });
      const next = grantFromTokens(grant.grantId, grant.clientId, t);
      store.grants.set(grant.grantId, next);
      return next;
    } catch (e) {
      // Reused/revoked family or deactivated account: drop the whole grant (fail closed).
      store.revokeGrant(grant.grantId);
      throw new LabourixError(401, "Labourix session ended — reconnect Labourix");
    } finally {
      refreshing.delete(grant.grantId);
    }
  })();
  refreshing.set(grant.grantId, p);
  return p;
}

export async function revokeAtLabourix(grant: Grant) {
  await fetch(`${config.apiUrl}/desktop/v1/auth/revoke`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ refresh_token: decrypt(grant.labourixRefreshTokenSealed), client_id: config.labourixClientId }),
  }).catch(() => undefined);
}

export type Query = Record<string, string | number | boolean | undefined>;

/** Calls the Labourix API as the connected user. All authorization stays server-side (AccessGuard). */
export async function api(grantId: string, method: string, path: string, query?: Query, body?: unknown): Promise<unknown> {
  const stored = store.grants.get(grantId);
  if (!stored) throw new LabourixError(401, "Labourix session ended — reconnect Labourix");
  const grant = await freshGrant(stored);
  const url = new URL(`${config.apiUrl}${path}`);
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  const res = await fetch(url, {
    method,
    headers: {
      authorization: `Bearer ${grant.labourixAccessToken}`,
      accept: "application/json",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return { ok: true };
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 300);
    try { message = (JSON.parse(text).message as string) ?? message; } catch { /* keep text */ }
    throw new LabourixError(res.status, message || `Labourix API returned ${res.status}`);
  }
  try { return JSON.parse(text); } catch { return text; }
}
