# Required changes in labourix-api

Additive only. The protected `labourix-codex-local` connection (see
`labourix-api/docs/codex/LABOURIX_CODEX_PERSONAL_PLUGIN_V1.md`) is not touched.

1. **New registered client** — Flyway `V1xx__labourix_mcp_remote_client.sql`:
   extend the `client_id` check constraints with `labourix-mcp-remote` and bind it to the exact
   redirect URI `https://mcp.labourix.com/oauth/callback` (staging: its own host).
2. **`DesktopAuthConfiguration`**: `MCP_REMOTE_CLIENT_ID`, its redirect URI from config, and
   `enabled()` driven by a new flag `LABOURIX_MCP_AUTH_ENABLED` (default `false` in code).
3. **Route policy**: same client-bound policy as Codex (authenticated Labourix routes only; no
   browser-auth, public, portal-token, tracker-token, webhook, docs or health routes).
4. **No platform-admin elevation**: `AccessGuard` must never give `PLATFORM_ALL` to
   `labourix-mcp-remote`, also not for `ADMIN_EMAILS` accounts. Customers get their normal
   role and tenant rules only. Add a security test for this.
5. **Entitlement**: a plan flag (e.g. `aiConnector`) on the organization's subscription.
   Without it, routes called with an `labourix-mcp-remote` token return `402`.
   Expose it in `/assistant/v1/capabilities` (new field, schema version bump).
6. **Admin app**: `/desktop/authorize` must accept the new client and show a clear consent screen
   ("Claude / ChatGPT will access <company> as <user>").
7. Tests + staging verification per the Codex activation checklist, then flag on per environment.
