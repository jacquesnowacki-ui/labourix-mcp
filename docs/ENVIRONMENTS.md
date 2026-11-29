# Which backend does the MCP use? (demo test 29/11 #16)

The MCP server calls exactly one Labourix API, set by `LABOURIX_API_URL`, and signs users in
through the browser login that API publishes (`/desktop/v1/auth/configuration`).

| Environment (Railway project `labourix-api`) | MCP URL (connector) | API it uses | Login page | Data |
|---|---|---|---|---|
| production | `https://labourix-mcp-production.up.railway.app/mcp` | `https://api.labourix.com` | app.labourix.com | live customers — connector only works once `LABOURIX_MCP_AUTH_ENABLED=true` on the API |
| Staging | `https://mcp-staging-staging-fd0964ef.up.railway.app/mcp` | `https://api-staging-staging-14e43057.up.railway.app` | admin-staging-staging-10da033d.up.railway.app | isolated test database, demo data allowed |

Note: `staging.labourix.com` / `labourix-api-staging.up.railway.app` (used in the 29/11 demo
test) is a **different** staging, not wired to an MCP server. To test the MCP against it, run a
third MCP instance with the settings below and register its callback on that API.

## Point an MCP at a staging API

```bash
cp .env.staging.example .env
# fill TOKEN_ENCRYPTION_KEY and DATABASE_URL, then
npm run build && node --env-file=.env dist/server.js
```

The API must:
1. run the branch with client `labourix-mcp-remote` (V110+) and `LABOURIX_MCP_AUTH_ENABLED=true`,
2. have the MCP callback `<PUBLIC_URL>/oauth/callback` in
   `DesktopAuthConfiguration.MCP_REMOTE_REDIRECT_URIS` and migration V110 (exact match),
3. set `LABOURIX_MCP_AUTH_REDIRECT_URI` to that callback and
   `LABOURIX_FLOW_AUTHORIZATION_ENDPOINT` / `..._ALLOWED_AUTHORIZATION_ENDPOINTS` to the admin
   app's `/desktop/authorize` of the same environment.

Add the connector in Claude: Settings → Connectors → Add custom connector → `<PUBLIC_URL>/mcp`.
`GET <PUBLIC_URL>/health` shows the storage in use; the logs show `LABOURIX_API_URL` at start.
