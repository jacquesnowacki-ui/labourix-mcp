function required(name: string): string {
  const value = process.env[name];
  if (!value || !value.trim()) throw new Error(`Missing required env var ${name}`);
  return value.trim();
}

function stripSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

export const config = {
  port: Number(process.env.PORT ?? 8080),
  /** Public origin of this MCP server, e.g. https://mcp.labourix.com */
  publicUrl: stripSlash(required("PUBLIC_URL")),
  /** Labourix API origin, e.g. https://api.labourix.com */
  apiUrl: stripSlash(required("LABOURIX_API_URL")),
  /** Registered Labourix client for this remote server (new client, see docs/API_CHANGES.md). */
  labourixClientId: process.env.LABOURIX_CLIENT_ID ?? "labourix-mcp-remote",
  /** 32-byte key, base64. Encrypts stored Labourix refresh tokens. */
  tokenEncryptionKey: required("TOKEN_ENCRYPTION_KEY"),
  /** Redirect URIs a client may register (Claude, ChatGPT). Comma-separated prefixes. */
  allowedRedirectPrefixes: (process.env.ALLOWED_REDIRECT_PREFIXES ??
    "https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback,https://chatgpt.com/connector_platform_oauth_redirect")
    .split(",").map((s) => s.trim()).filter(Boolean),
  /** Local MCP Inspector / dev clients only. Never enable in production. */
  allowLocalhostRedirects: process.env.ALLOW_LOCALHOST_REDIRECTS === "true",
  accessTokenTtlSeconds: 3600,
  refreshTokenTtlSeconds: 60 * 60 * 24 * 30,
};

export const labourixCallbackUrl = () => `${config.publicUrl}/oauth/callback`;
