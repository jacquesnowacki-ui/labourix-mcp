/**
 * Full Labourix coverage from the chat: a searchable catalogue of the API (src/routes.json,
 * generated from labourix-api controllers by scripts/extract-routes.py) plus one read tool and
 * one write tool that call any catalogued route as the connected user.
 *
 * Safety: only catalogued routes; writes need confirm=true after a preview; a few irreversible
 * company-level operations are excluded; authorization stays in labourix-api (AccessGuard).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createRequire } from "node:module";
import { z } from "zod";
import { api } from "./labourix.js";
import { asError, asResult } from "./tools.js";

interface Route {
  method: string;
  path: string;
  op?: string;
  area: string;
  query?: string[];
  body?: string;
  bodyFields?: string[];
}

const require = createRequire(import.meta.url);
const ALL: Route[] = require("./routes.json");

/** Irreversible or platform-level operations that stay in the web app. */
const EXCLUDED: ((r: Route) => boolean)[] = [
  (r) => r.path.startsWith("/migration"),
  (r) => r.path.includes("/consolidate-into/"),
  (r) => r.method === "DELETE" && r.path === "/organizations/{orgId}",
  (r) => r.path.startsWith("/retention"),
  (r) => r.path.endsWith("/password") || r.path === "/me/change-password",
];
const ROUTES = ALL.filter((r) => !EXCLUDED.some((x) => x(r)));

const compiled = ROUTES.map((r) => ({
  route: r,
  re: new RegExp("^" + r.path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[^}]+\}/g, "[^/]+") + "$"),
}));

function match(method: string, path: string): Route | undefined {
  const clean = path.split("?")[0];
  return compiled.find((c) => c.route.method === method && c.re.test(clean))?.route;
}

function score(r: Route, words: string[]): number {
  const hay = `${r.method} ${r.path} ${r.op ?? ""} ${r.area} ${r.body ?? ""} ${(r.bodyFields ?? []).join(" ")}`.toLowerCase();
  return words.reduce((s, w) => s + (hay.includes(w) ? (r.path.toLowerCase().includes(w) ? 3 : 1) : 0), 0);
}

/** Dutch/Polish/French words people use for Labourix things → API vocabulary. */
const SYNONYMS: Record<string, string> = {
  werknemer: "members worker", arbeider: "members worker", pracownik: "members worker", ouvrier: "members worker",
  werf: "sites project", budowa: "sites project", chantier: "sites project",
  ploeg: "teams", brygada: "teams", équipe: "teams",
  uren: "work-sessions hours", godziny: "work-sessions hours", heures: "work-sessions hours",
  factuur: "invoices", faktura: "invoices", facture: "invoices",
  offerte: "quotes", oferta: "quotes", devis: "quotes",
  klant: "organizations client crm", klient: "organizations client crm", client: "organizations client crm",
  verlof: "leave", urlop: "leave", afwezigheid: "leave",
  huisvesting: "houses housing", woning: "houses housing", mieszkanie: "houses housing",
  wagen: "fleet vehicles", auto: "fleet vehicles", gereedschap: "fleet tools", narzędzia: "fleet tools",
  contract: "contracts legal", umowa: "contracts legal",
  melding: "issues", probleem: "issues", taak: "tasks", zadanie: "tasks",
  planning: "planning schedule", demo: "demo seed",
};

export function registerApiTools(server: McpServer, grantId: string) {
  server.registerTool(
    "find_labourix_actions",
    {
      title: "Find Labourix actions",
      description:
        "Search everything Labourix can do (≈370 API actions: workers, projects, sites, crews, hours, leave, planning, LIMOSA, documents, " +
        "contracts, quotes, invoices, CRM, fleet, housing, issues, reports, demo data…). Returns method, path, query parameters and body fields " +
        "('!' = required) to use with labourix_read / labourix_write. Use this whenever no dedicated tool fits.",
      inputSchema: {
        query: z.string().min(2).max(200).describe("What you want to do, e.g. 'add worker', 'approve hours', 'create invoice'"),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).optional(),
      },
      annotations: { title: "Find Labourix actions", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, method }) => {
      const raw = query.toLowerCase().split(/[^\p{L}\p{N}-]+/u).filter((w) => w.length > 2);
      const words = raw.flatMap((w) => [w, ...(SYNONYMS[w]?.split(" ") ?? [])]);
      const hits = ROUTES.filter((r) => !method || r.method === method)
        .map((r) => ({ r, s: score(r, words) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, 25)
        .map((x) => x.r);
      return asResult({ count: hits.length, actions: hits });
    },
  );

  server.registerTool(
    "labourix_read",
    {
      title: "Read from Labourix",
      description: "Call any GET action from find_labourix_actions, e.g. path '/projects/{id}/summary' with the id filled in.",
      inputSchema: {
        path: z.string().startsWith("/").max(300),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
      },
      annotations: { title: "Read from Labourix", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path, query }) => {
      if (!match("GET", path)) return { content: [{ type: "text" as const, text: `Unknown read action ${path}. Use find_labourix_actions first.` }], isError: true };
      try { return asResult(await api(grantId, "GET", path, query)); } catch (e) { return asError(e); }
    },
  );

  server.registerTool(
    "labourix_write",
    {
      title: "Change data in Labourix",
      description:
        "Call any POST/PUT/PATCH/DELETE action from find_labourix_actions (create, update, approve, assign, delete…). " +
        "Without confirm=true nothing happens and you get a preview: show it to the user in plain words and ask for approval. " +
        "Deleting always needs an explicit yes from the user for that exact item.",
      inputSchema: {
        method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
        path: z.string().startsWith("/").max(300),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
        body: z.record(z.string(), z.unknown()).optional(),
        confirm: z.boolean().optional().describe("Set true only after the user approved the preview"),
      },
      annotations: { title: "Change data in Labourix", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ method, path, query, body, confirm }) => {
      const route = match(method, path);
      if (!route) return { content: [{ type: "text" as const, text: `Unknown or excluded action ${method} ${path}. Use find_labourix_actions first.` }], isError: true };
      const missing = (route.bodyFields ?? [])
        .filter((f) => f.endsWith("!"))
        .map((f) => f.split(":")[0])
        .filter((name) => body?.[name] === undefined || body?.[name] === null || body?.[name] === "");
      if (missing.length) return { content: [{ type: "text" as const, text: `Not executed: missing required fields ${missing.join(", ")}` }], isError: true };
      if (!confirm) {
        return asResult({
          executed: false,
          preview: { action: `${method} ${path}`, what: route.op, area: route.area, query, body },
          next: method === "DELETE"
            ? "Nothing was deleted. Tell the user exactly what will be removed and that it may not be recoverable; call again with confirm=true only after an explicit yes."
            : "Nothing was changed. Show this to the user; if they approve, call again with the same arguments and confirm=true.",
        });
      }
      try { return asResult({ executed: true, result: await api(grantId, method, path, query, body) }); } catch (e) { return asError(e); }
    },
  );

  server.registerTool(
    "create_worker",
    {
      title: "Add worker",
      description:
        "Add a worker (or foreman/staff) to a company. Without an e-mail, Labourix generates a login. " +
        "Use list_organizations for orgId (the user's own company unless they hire for a subcontractor).",
      inputSchema: {
        orgId: z.string().uuid(),
        fullName: z.string().min(2).max(200),
        email: z.string().email().optional(),
        role: z.enum(["WORKER", "FOREMAN", "COORDINATOR", "ADMIN"]).default("WORKER"),
        language: z.enum(["en", "nl", "pl", "uk", "ro", "ru", "bg", "cs", "sk", "et", "lt", "es", "pt", "tr"]).optional(),
        workerType: z.string().max(60).optional().describe("e.g. EMPLOYEE, POSTED, SELF_EMPLOYED, as used in Labourix"),
        confirm: z.boolean().optional(),
      },
      annotations: { title: "Add worker", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (a) => {
      const body = {
        fullName: a.fullName,
        email: a.email,
        emailMode: a.email ? "OWN" : "GENERATED",
        role: a.role,
        defaultLanguage: a.language,
        workerType: a.workerType,
      };
      if (!a.confirm) return asResult({ executed: false, preview: { action: "Add worker", orgId: a.orgId, ...body }, next: "Show this to the user; call again with confirm=true after approval." });
      try {
        const member = await api(grantId, "POST", `/organizations/${a.orgId}/members`, undefined, body);
        return asResult({ executed: true, member, note: "Any temporary password is not shown in the chat; it is visible in the Labourix app." });
      } catch (e) { return asError(e); }
    },
  );
}
