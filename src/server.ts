import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config } from "./config.js";
import { initStore, store } from "./store.js";
import { authenticate, oauthRouter } from "./oauth.js";
import { buildServer } from "./tools.js";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

app.get("/health", (_req, res) => res.json({ ok: true, store: store.describe(), api: config.apiUrl }));
app.use(oauthRouter());

// Stateless Streamable HTTP: one server per request, bound to the caller's Labourix grant.
app.post("/mcp", express.json({ limit: "1mb" }), async (req, res) => {
  const grantId = await authenticate(req, res).catch(() => undefined);
  if (!grantId) { if (!res.headersSent) res.status(503).json({ error: "temporarily_unavailable" }); return; }
  const started = Date.now();
  const rpc = req.body?.method === "tools/call" ? `tools/call ${req.body?.params?.name}` : req.body?.method;
  const server = buildServer(grantId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close(); server.close();
    // One line per call, no arguments or results (they can hold personal data).
    if (rpc) console.log(JSON.stringify({ rpc, grant: grantId.slice(0, 8), status: res.statusCode, ms: Date.now() - started }));
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch {
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
});
app.all("/mcp", (_req, res) => res.status(405).set("allow", "POST").end());

initStore()
  .then((kind) => app.listen(config.port, () => console.log(`labourix-mcp listening on :${config.port} (${config.publicUrl}) -> API ${config.apiUrl}, store=${kind}`)))
  .catch((e) => { console.error("Store initialisation failed", e); process.exit(1); });
