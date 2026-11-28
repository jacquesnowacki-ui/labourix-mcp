# labourix-mcp

Remote MCP server that makes Labourix available as an app inside **Claude** (Connectors Directory)
and **ChatGPT** (plugin/app directory). Customers connect with their own Labourix account; every
call runs as that user, so tenant and role checks stay in `labourix-api` (`AccessGuard`).

```
Claude / ChatGPT ──MCP + OAuth 2.1──▶ mcp.labourix.com ──Bearer (user)──▶ api.labourix.com
```

## How auth works

1. Claude/ChatGPT discovers `/.well-known/oauth-protected-resource/mcp`, registers itself
   (`/oauth/register`, public client, PKCE) and opens `/oauth/authorize`.
2. We redirect the user to the Labourix browser login (`/desktop/authorize`) with the registered
   client `labourix-mcp-remote` and our own PKCE pair.
3. Labourix redirects to `/oauth/callback`; we exchange the code, keep the Labourix tokens
   server-side (refresh token AES-GCM encrypted) and give the MCP client only our opaque tokens.
4. Labourix access tokens (≤15 min) are refreshed on demand; a failed refresh drops the grant
   (fail closed). `/oauth/revoke` also revokes at Labourix.

Requires the API-side changes in [docs/API_CHANGES.md](docs/API_CHANGES.md).

## Tools

`get_account`, `list_projects`, `get_project`, `get_project_workflow`, `get_planning_summary`,
`list_open_issues`, `list_work_sessions`, `check_limosa_compliance`, `prepare_limosa_declaration`,
`list_invoices`, `list_housing`, `list_contract_reviews`, `list_camera_scans`, `list_organizations`,
`list_members`, `list_sites`, `list_teams`, `get_weather_forecast` (by projectId or lat/lng).

Write tools (preview first; nothing changes without `confirm=true`): `create_project` (with first site,
address geocoded by the API, `requestId` for idempotent retries), `update_project`, `update_site`, `assign_crew`.
Full coverage: `find_labourix_actions` searches a catalogue of ~370 API actions (`src/routes.json`,
regenerate with `npm run routes`), `labourix_read` calls any GET, `labourix_write` any POST/PUT/PATCH/DELETE
(preview + `confirm=true`). Excluded: org migration/consolidation/deletion, retention, password routes.
`create_worker` adds workers (generated login when no e-mail).

Input checks: end date ≥ start date, postal code per country, amounts > 0 — the API enforces the same.

Read tools carry `readOnlyHint`. Responses are capped (50 items / 60k chars) and fields such as passport,
national number, IBAN, birth date and tokens are stripped before they reach the chat.
`prepare_limosa_declaration` never files on limosa.be.

## Storage

With `DATABASE_URL` set, OAuth clients, Labourix grants (tokens AES-GCM encrypted), our token hashes
and idempotency keys live in Postgres (`mcp.mcp_kv`, schema via `MCP_DB_SCHEMA`), so deploys keep users
connected. Without it: in memory (development only). `/health` reports which.

## Run

```bash
cp .env.example .env   # fill TOKEN_ENCRYPTION_KEY: openssl rand -base64 32; ALLOW_LOCALHOST_REDIRECTS=true for MCP Inspector
npm ci
npm run dev
```

Test: add `https://<host>/mcp` as a custom connector in Claude, or in ChatGPT developer mode;
or use MCP Inspector (`npx @modelcontextprotocol/inspector`).

## Before directory submission

- [ ] Next write tools: create_quote, create_invoice, create_worker
- [ ] Entitlement: plan without AI connector → API answers 402, tool shows upgrade link
- [ ] Rate limiting per grant, structured audit log (no payloads)
- [ ] Widgets (compliance, planning, handover) via MCP Apps / Apps SDK
- [ ] Privacy policy + DPA updated, demo tenant and reviewer account, screenshots
