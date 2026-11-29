// Test harness: a fake Labourix API + the MCP server + a connected MCP client session.
import http from "node:http";
import { spawn } from "node:child_process";
import crypto from "node:crypto";

export async function startHarness(routes, { port = 9200 + Math.floor(Math.random() * 500) } = {}) {
  const apiPort = port + 1;
  const api = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x"); let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      const json = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
      if (u.pathname === "/desktop/v1/auth/configuration") return json({ authorizationEndpoint: `http://127.0.0.1:${apiPort}/desktop/authorize` });
      if (u.pathname === "/desktop/authorize") { res.writeHead(302, { location: `${u.searchParams.get("redirect_uri")}?code=C&state=${u.searchParams.get("state")}` }); return res.end(); }
      if (u.pathname === "/desktop/v1/auth/token") return json({ accessToken: "lbx", refreshToken: "lbr", expiresAt: new Date(Date.now() + 900e3).toISOString() });
      if (req.headers.authorization !== "Bearer lbx") return json({ message: "unauthorized" }, 401);
      const handler = routes[`${req.method} ${u.pathname}`];
      if (!handler) return json({ message: "not found" }, 404);
      const [status, body] = handler({ query: Object.fromEntries(u.searchParams), body: b ? JSON.parse(b) : undefined });
      json(body, status);
    });
  }).listen(apiPort);
  const env = { ...process.env, PORT: String(port), PUBLIC_URL: `http://127.0.0.1:${port}`, LABOURIX_API_URL: `http://127.0.0.1:${apiPort}`,
    TOKEN_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64"), DATABASE_URL: "" };
  const server = spawn("node", [new URL("../dist/server.js", import.meta.url).pathname], { env, stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) { try { await fetch(`${base}/health`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  const redirect = "https://claude.ai/api/mcp/auth_callback";
  const reg = await (await fetch(`${base}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect] }) })).json();
  const v = crypto.randomBytes(32).toString("base64url"); const ch = crypto.createHash("sha256").update(v).digest("base64url");
  let r = await fetch(`${base}/oauth/authorize?response_type=code&client_id=${reg.client_id}&redirect_uri=${encodeURIComponent(redirect)}&code_challenge=${ch}&code_challenge_method=S256&state=s`, { redirect: "manual" });
  r = await fetch(r.headers.get("location"), { redirect: "manual" });
  r = await fetch(r.headers.get("location"), { redirect: "manual" });
  const code = new URL(r.headers.get("location")).searchParams.get("code");
  const tok = await (await fetch(`${base}/oauth/token`, { method: "POST", body: new URLSearchParams({ grant_type: "authorization_code", code, code_verifier: v, client_id: reg.client_id, redirect_uri: redirect }) })).json();
  let id = 0;
  const rpc = async (method, params) => {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    const text = await res.text();
    const data = text.split("\n").find((l) => l.startsWith("data: "));
    return JSON.parse(data.slice(6));
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  const call = async (name, args) => {
    const out = await rpc("tools/call", { name, arguments: args });
    const text = out.result.content[0].text;
    let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { isError: !!out.result.isError, text, data: parsed };
  };
  return { call, rpc, close: () => { server.kill(); api.close(); } };
}
