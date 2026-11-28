import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { config } from "./config.js";
import { authenticate, oauthRouter } from "./oauth.js";
import { buildServer } from "./tools.js";

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);

app.get("/health", (_req, res) => res.json({ ok: true }));
app.use(oauthRouter());

// Stateless Streamable HTTP: one server per request, bound to the caller's Labourix grant.
app.post("/mcp", express.json({ limit: "1mb" }), async (req, res) => {
  const grantId = authenticate(req, res);
  if (!grantId) return;
  const server = buildServer(grantId);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch {
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
});
app.all("/mcp", (_req, res) => res.status(405).set("allow", "POST").end());

app.listen(config.port, () => console.log(`labourix-mcp listening on :${config.port} (${config.publicUrl})`));
