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
  try { new URL(uri); } catch { return false; }
  return config.allowedRedirectPrefixes.some((p) => uri === p || uri.startsWith(p.endsWith("/") ? p : `${p}/`) || uri.startsWith(`${p}:`));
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
  r.post("/oauth/register", (req: Request, res: Response) => {
    const uris: unknown = req.body?.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string" && redirectAllowed(u)))
      return oauthError(res, 400, "invalid_redirect_uri", "Redirect URI not allowed for Labourix");
    const client = {
      clientId: `mcp_${randomUUID()}`,
      clientName: typeof req.body.client_name === "string" ? req.body.client_name.slice(0, 100) : undefined,
      redirectUris: uris as string[],
      createdAt: Date.now(),
    };
    store.clients.set(client.clientId, client);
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
    const client = q.client_id ? store.clients.get(q.client_id) : undefined;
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
    store.pending.set(labourixState, {
      clientId: client.clientId,
      redirectUri: q.redirect_uri,
      clientState: q.state,
      clientCodeChallenge: q.code_challenge,
      labourixVerifier,
      expiresAt: Date.now() + TEN_MIN,
    });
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
    const pending = state ? store.pending.take(state) : undefined;
    if (!pending) return res.status(400).send("Login expired. Start the Labourix connection again from Claude or ChatGPT.");
    const back = new URL(pending.redirectUri);
    if (pending.clientState) back.searchParams.set("state", pending.clientState);
    if (error || !code) { back.searchParams.set("error", "access_denied"); return res.redirect(back.toString()); }
    try {
      const tokens = await exchangeCode(code, pending.labourixVerifier);
      const grantId = randomUUID();
      store.grants.set(grantId, grantFromTokens(grantId, pending.clientId, tokens));
      const ourCode = random256();
      store.codes.set(sha256(ourCode), {
        grantId,
        clientId: pending.clientId,
        redirectUri: pending.redirectUri,
        codeChallenge: pending.clientCodeChallenge,
        expiresAt: Date.now() + 60_000,
      });
      back.searchParams.set("code", ourCode);
    } catch {
      back.searchParams.set("error", "server_error");
    }
    res.redirect(back.toString());
  });

  function issueTokens(grantId: string, clientId: string) {
    const access = random256();
    const refresh = random256();
    const now = Date.now();
    store.accessTokens.set(sha256(access), { grantId, clientId, expiresAt: now + config.accessTokenTtlSeconds * 1000 });
    store.refreshTokens.set(sha256(refresh), { grantId, clientId, expiresAt: now + config.refreshTokenTtlSeconds * 1000 });
    return { access_token: access, token_type: "Bearer", expires_in: config.accessTokenTtlSeconds, refresh_token: refresh, scope: "labourix" };
  }

  r.post("/oauth/token", (req: Request, res: Response) => {
    const b = req.body as Record<string, string | undefined>;
    res.setHeader("cache-control", "no-store");
    if (b.grant_type === "authorization_code") {
      const issued = b.code ? store.codes.take(sha256(b.code)) : undefined;
      if (!issued || issued.clientId !== b.client_id || issued.redirectUri !== b.redirect_uri)
        return oauthError(res, 400, "invalid_grant");
      if (!b.code_verifier || !verifyPkce(b.code_verifier, issued.codeChallenge))
        return oauthError(res, 400, "invalid_grant", "PKCE verification failed");
      if (!store.grants.has(issued.grantId)) return oauthError(res, 400, "invalid_grant");
      return res.json(issueTokens(issued.grantId, issued.clientId));
    }
    if (b.grant_type === "refresh_token") {
      // Rotating: the presented refresh token is consumed.
      const issued = b.refresh_token ? store.refreshTokens.take(sha256(b.refresh_token)) : undefined;
      if (!issued || issued.clientId !== b.client_id || !store.grants.has(issued.grantId))
        return oauthError(res, 400, "invalid_grant");
      return res.json(issueTokens(issued.grantId, issued.clientId));
    }
    return oauthError(res, 400, "unsupported_grant_type");
  });

  r.post("/oauth/revoke", async (req: Request, res: Response) => {
    const token = (req.body?.token as string | undefined) ?? "";
    const hit = store.refreshTokens.get(sha256(token)) ?? store.accessTokens.get(sha256(token));
    if (hit) {
      const grant = store.grants.get(hit.grantId);
      if (grant) await revokeAtLabourix(grant);
      store.revokeGrant(hit.grantId);
    }
    res.status(200).end();
  });

  return r;
}

/** Bearer check for /mcp. Returns the grant id, or answers 401 with the discovery hint. */
export function authenticate(req: Request, res: Response): string | undefined {
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  const issued = token ? store.accessTokens.get(sha256(token)) : undefined;
  if (!issued || !store.grants.has(issued.grantId)) {
    res.setHeader("WWW-Authenticate",
      `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp"`);
    res.status(401).json({ error: "invalid_token" });
    return undefined;
  }
  return issued.grantId;
}
