/**
 * OAuth 2.1 authorization server for MCP clients (Claude, ChatGPT).
 *
 * Pattern: third-party authorization. Claude/ChatGPT authorize against this server; the user
 * signs in on app.labourix.com through the existing Labourix browser-PKCE rail with the
 * registered client `labourix-mcp-remote`. We hold the Labourix tokens server-side and give
 * the MCP client only our own opaque tokens.
 */
import express, { Request, Response, Router } from "express";
import { randomUUID } from "node:crypto";
import { config, labourixCallbackUrl } from "./config.js";
import { random256, sha256, verifyPkce } from "./crypto.js";
import { authorizationEndpoint, exchangeCode, grantFromTokens, revokeAtLabourix } from "./labourix.js";
import { store } from "./store.js";

const TEN_MIN = 10 * 60 * 1000;

function redirectAllowed(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.username || u.password || u.hash) return false;
  const local = u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
  if (local) return config.allowLocalhostRedirects;
  return u.protocol === "https:" && config.allowedRedirectPrefixes.some((p) => uri === p || uri.startsWith(p.endsWith("/") ? p : `${p}/`));
}

/** Small fixed-window limiter per IP for the OAuth endpoints (abuse protection, not accounting). */
const hits = new Map<string, { n: number; reset: number }>();
function limited(req: Request, bucket: string, max: number): boolean {
  const key = `${bucket}:${req.ip}`;
  const now = Date.now();
  const h = hits.get(key);
  if (!h || h.reset < now) { hits.set(key, { n: 1, reset: now + 60_000 }); if (hits.size > 10_000) hits.clear(); return false; }
  h.n += 1;
  return h.n > max;
}

function oauthError(res: Response, status: number, error: string, description?: string) {
  res.status(status).json({ error, ...(description ? { error_description: description } : {}) });
}

export function authorizationServerMetadata() {
  const base = config.publicUrl;
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    revocation_endpoint: `${base}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["labourix"],
  };
}

export function protectedResourceMetadata() {
  return {
    resource: `${config.publicUrl}/mcp`,
    authorization_servers: [config.publicUrl],
    scopes_supported: ["labourix"],
    bearer_methods_supported: ["header"],
    resource_name: "Labourix",
    resource_documentation: "https://labourix.com",
  };
}

export function oauthRouter(): Router {
  const r = Router();
  r.use(express.urlencoded({ extended: false }));
  r.use(express.json());

  r.get("/.well-known/oauth-authorization-server", (_req, res) => res.json(authorizationServerMetadata()));
  r.get(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"], (_req, res) =>
    res.json(protectedResourceMetadata()));

  // Dynamic client registration (RFC 7591), public clients only.
  r.post("/oauth/register", async (req: Request, res: Response) => {
    if (limited(req, "register", 10)) return oauthError(res, 429, "slow_down");
    if ((await store.countClients()) > 50_000) return oauthError(res, 503, "temporarily_unavailable");
    const uris: unknown = req.body?.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string" && redirectAllowed(u)))
      return oauthError(res, 400, "invalid_redirect_uri", "Redirect URI not allowed for Labourix");
    const client = {
      clientId: `mcp_${randomUUID()}`,
      clientName: typeof req.body.client_name === "string" ? req.body.client_name.slice(0, 100) : undefined,
      redirectUris: uris as string[],
      createdAt: Date.now(),
    };
    await store.putClient(client);
    res.status(201).json({
      client_id: client.clientId,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: Math.floor(client.createdAt / 1000),
    });
  });

  // Step 1: MCP client → us → Labourix browser login.
  r.get("/oauth/authorize", async (req: Request, res: Response) => {
    const q = req.query as Record<string, string | undefined>;
    if (limited(req, "authorize", 30)) return oauthError(res, 429, "slow_down");
    const client = q.client_id ? await store.getClient(q.client_id) : undefined;
    if (!client || !q.redirect_uri || !client.redirectUris.includes(q.redirect_uri))
      return oauthError(res, 400, "invalid_request", "Unknown client or redirect_uri");
    const back = new URL(q.redirect_uri);
    const fail = (error: string) => {
      back.searchParams.set("error", error);
      if (q.state) back.searchParams.set("state", q.state);
      res.redirect(back.toString());
    };
    if (q.response_type !== "code") return fail("unsupported_response_type");
    if (!q.code_challenge || q.code_challenge_method !== "S256") return fail("invalid_request");

    let endpoint: string;
    try { endpoint = await authorizationEndpoint(); } catch { return fail("temporarily_unavailable"); }

    const labourixState = random256();
    const labourixVerifier = random256();
    await store.putPending(labourixState, {
      clientId: client.clientId,
      redirectUri: q.redirect_uri,
      clientState: q.state,
      clientCodeChallenge: q.code_challenge,
      labourixVerifier,
    }, TEN_MIN);
    const login = new URL(endpoint);
    login.searchParams.set("response_type", "code");
    login.searchParams.set("client_id", config.labourixClientId);
    login.searchParams.set("redirect_uri", labourixCallbackUrl());
    login.searchParams.set("code_challenge", sha256(labourixVerifier));
    login.searchParams.set("code_challenge_method", "S256");
    login.searchParams.set("state", labourixState);
    login.searchParams.set("nonce", random256());
    res.redirect(login.toString());
  });

  // Step 2: Labourix → us, with a Labourix code. Exchange it and hand the MCP client our own code.
  r.get("/oauth/callback", async (req: Request, res: Response) => {
    const { code, state, error } = req.query as Record<string, string | undefined>;
    const pending = state ? await store.takePending(state) : undefined;
    if (!pending) return res.status(400).send("Login expired. Start the Labourix connection again from Claude or ChatGPT.");
    const back = new URL(pending.redirectUri);
    if (pending.clientState) back.searchParams.set("state", pending.clientState);
    if (error || !code) { back.searchParams.set("error", "access_denied"); return res.redirect(back.toString()); }
    try {
      const tokens = await exchangeCode(code, pending.labourixVerifier);
      const grantId = randomUUID();
      await store.putGrant(grantFromTokens(grantId, pending.clientId, tokens));
      const ourCode = random256();
      await store.putCode(sha256(ourCode), {
        grantId,
        clientId: pending.clientId,
        redirectUri: pending.redirectUri,
        codeChallenge: pending.clientCodeChallenge,
      }, 60_000);
      back.searchParams.set("code", ourCode);
    } catch {
      back.searchParams.set("error", "server_error");
    }
    res.redirect(back.toString());
  });

  async function issueTokens(grantId: string, clientId: string) {
    const access = random256();
    const refresh = random256();
    await store.putAccess(sha256(access), { grantId, clientId }, config.accessTokenTtlSeconds * 1000);
    await store.putRefresh(sha256(refresh), { grantId, clientId }, config.refreshTokenTtlSeconds * 1000);
    return { access_token: access, token_type: "Bearer", expires_in: config.accessTokenTtlSeconds, refresh_token: refresh, scope: "labourix" };
  }

  r.post("/oauth/token", async (req: Request, res: Response) => {
    if (limited(req, "token", 60)) return oauthError(res, 429, "slow_down");
    const b = req.body as Record<string, string | undefined>;
    res.setHeader("cache-control", "no-store");
    if (b.grant_type === "authorization_code") {
      const issued = b.code ? await store.takeCode(sha256(b.code)) : undefined;
      if (!issued || issued.clientId !== b.client_id || issued.redirectUri !== b.redirect_uri)
        return oauthError(res, 400, "invalid_grant");
      if (!b.code_verifier || !verifyPkce(b.code_verifier, issued.codeChallenge))
        return oauthError(res, 400, "invalid_grant", "PKCE verification failed");
      if (!(await store.getGrant(issued.grantId))) return oauthError(res, 400, "invalid_grant");
      return res.json(await issueTokens(issued.grantId, issued.clientId));
    }
    if (b.grant_type === "refresh_token") {
      // Rotating: the presented refresh token is consumed.
      const issued = b.refresh_token ? await store.takeRefresh(sha256(b.refresh_token)) : undefined;
      if (!issued || (b.client_id && issued.clientId !== b.client_id) || !(await store.getGrant(issued.grantId)))
        return oauthError(res, 400, "invalid_grant");
      return res.json(await issueTokens(issued.grantId, issued.clientId));
    }
    return oauthError(res, 400, "unsupported_grant_type");
  });

  r.post("/oauth/revoke", async (req: Request, res: Response) => {
    const token = (req.body?.token as string | undefined) ?? "";
    const hit = (await store.getRefresh(sha256(token))) ?? (await store.getAccess(sha256(token)));
    if (hit) {
      const grant = await store.getGrant(hit.grantId);
      if (grant) await revokeAtLabourix(grant);
      await store.revokeGrant(hit.grantId);
    }
    res.status(200).end();
  });

  return r;
}

/** Bearer check for /mcp. Returns the grant id, or answers 401 with the discovery hint. */
export async function authenticate(req: Request, res: Response): Promise<string | undefined> {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const issued = token ? await store.getAccess(sha256(token)) : undefined;
  if (!issued || !(await store.getGrant(issued.grantId))) {
    res.setHeader("WWW-Authenticate",
      `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp"`);
    res.status(401).json({ error: "invalid_token" });
    return undefined;
  }
  return issued.grantId;
}
