import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api, LabourixError, Query } from "./labourix.js";
import { registerWriteTools } from "./writeTools.js";
import { registerApiTools } from "./apiTools.js";

/** Fields that never leave Labourix through a chat client (GDPR data minimisation). */
const REDACTED_WORDS = ["passport", "nationalnumber", "rijksregister", "pesel", "ssn", "insz", "iban", "bic", "swift",
  "password", "secret", "token", "birth", "birthdate", "dateofbirth", "dob", "bsn", "nir"];
const MAX_ITEMS = 100;

/** Splits camelCase/snake_case keys into words so 'isPublic' is not caught by 'bic'. */
function redacted(key: string): boolean {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const joined = words.join("");
  return words.some((w) => REDACTED_WORDS.includes(w)) || ["dateofbirth", "nationalnumber", "passportnumber", "rijksregisternummer"].some((x) => joined.includes(x));
}
const MAX_CHARS = 60_000;

function minimise(value: unknown, depth = 0): unknown {
  if (depth > 8) return "…";
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ITEMS).map((v) => minimise(v, depth + 1));
    return value.length > MAX_ITEMS ? [...items, `… ${value.length - MAX_ITEMS} more (total ${value.length}) — narrow the request`] : items;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([k]) => !redacted(k))
      .map(([k, v]) => [k, minimise(v, depth + 1)]));
  }
  return value;
}

export function asResult(data: unknown) {
  let text = JSON.stringify(minimise(data), null, 1);
  if (text.length > MAX_CHARS) text = `${text.slice(0, MAX_CHARS)}\n… truncated — narrow the request`;
  return { content: [{ type: "text" as const, text }] };
}

export function asError(e: unknown) {
  const message = e instanceof LabourixError
    ? (e.status === 401 ? "Labourix session ended. Reconnect Labourix in the connector settings."
      : e.status === 403 ? `No access in Labourix: ${e.message}`
      : e.status === 503 ? "Labourix is unreachable right now. Try again in a moment."
      : e.status === 402 ? `This Labourix plan does not include the AI connector. Upgrade at https://app.labourix.com/billing`
      : `Labourix error ${e.status}: ${e.message}`)
    : "Labourix is unreachable right now. Try again in a moment.";
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

const uuid = z.string().uuid();
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

type ToolDef = {
  name: string;
  title: string;
  description: string;
  input: z.ZodRawShape;
  path: (a: Record<string, any>) => string;
  query?: (a: Record<string, any>) => Query;
};

/** v0.1: read-only tools on top of existing Labourix routes. Writes follow once confirm-flow and annotations are reviewed. */
const READ_TOOLS: ToolDef[] = [
  {
    name: "get_account",
    title: "Account and workspace",
    description: "Who is connected: user, company (workspace), role and what this connection may do. Call first if unsure which company the data belongs to.",
    input: {},
    path: () => "/assistant/v1/capabilities",
  },
  {
    name: "list_projects",
    title: "List projects",
    description: "Active construction projects (werven) of the connected company. Set archived=true for archived projects.",
    input: { archived: z.boolean().optional().describe("Return archived projects instead of active ones") },
    path: (a) => (a.archived ? "/projects/archived" : "/projects"),
  },
  {
    name: "get_project",
    title: "Project details",
    description: "One project: client, address, dates, crew, status and summary (people on site, hours, open issues, documents needing attention).",
    input: { projectId: uuid, summaryOnly: z.boolean().optional().describe("Only the compact summary") },
    path: (a) => (a.summaryOnly ? `/projects/${a.projectId}/summary` : `/projects/${a.projectId}`),
  },
  {
    name: "get_project_workflow",
    title: "Project tasks and handover status",
    description: "Task/workflow items of a project, used to check whether work is complete before handover (oplevering).",
    input: { projectId: uuid },
    path: (a) => `/projects/${a.projectId}/workflow`,
  },
  {
    name: "get_planning_summary",
    title: "Planning overview",
    description: "Planning across projects: people and hours per day, meetings and goals.",
    input: {},
    path: () => "/projects/planning-summary",
  },
  {
    name: "list_open_issues",
    title: "Open issues",
    description: "Open site issues (meldingen) across projects, with priority and assignee.",
    input: {},
    path: () => "/issues/open",
  },
  {
    name: "list_work_sessions",
    title: "Hours / work sessions",
    description: "Registered hours. scope=pending: waiting for approval per team; scope=all: all sessions the user may see.",
    input: { scope: z.enum(["pending", "all"]).default("pending") },
    path: (a) => (a.scope === "all" ? "/work-sessions/all" : "/work-sessions/pending-by-team"),
  },
  {
    name: "prepare_limosa_declaration",
    title: "Prepare LIMOSA declaration",
    description: "Prepared LIMOSA declaration data for one worker on one project (field mapping for limosa.be). Does NOT submit anything to the Belgian authorities.",
    input: { workerUserId: uuid, projectId: uuid, type: z.string().optional().describe("Declaration type, if not the default") },
    path: () => "/limosa/declaration",
    query: (a) => ({ workerUserId: a.workerUserId, projectId: a.projectId, type: a.type }),
  },
  {
    name: "list_invoices",
    title: "Invoices",
    description: "Invoices of the connected company with status (draft, sent via Peppol/KSeF, paid).",
    input: {},
    path: () => "/invoices",
  },
  {
    name: "list_housing",
    title: "Worker housing",
    description: "Houses for posted workers with occupancy. summary=true for totals only.",
    input: { summary: z.boolean().optional() },
    path: (a) => (a.summary ? "/houses/summary" : "/houses"),
  },
  {
    name: "list_contract_reviews",
    title: "Contract reviews",
    description: "AI contract reviews (risky clauses, fraud signals) for the connected company.",
    input: {},
    path: () => "/legal/reviews",
  },
  {
    name: "list_camera_scans",
    title: "Site camera events",
    description: "Recent AI site-camera scans: check-ins, deliveries, safety and theft events.",
    input: {},
    path: () => "/cameras/scans",
  },
  {
    name: "list_organizations",
    title: "Companies, clients and subcontractors",
    description: "The user's own company plus its clients and subcontractors (ids needed for create_project and list_members).",
    input: {},
    path: () => "/organizations",
  },
  {
    name: "list_members",
    title: "People in a company",
    description: "Members (workers, staff) of one organization, with their user ids for assign_crew.",
    input: { orgId: uuid },
    path: (a) => `/organizations/${a.orgId}/members`,
  },
  {
    name: "list_sites",
    title: "Project sites",
    description: "Sites (werven) of a project: address, coordinates, geofence and locationMissing.",
    input: { projectId: uuid },
    path: (a) => `/projects/${a.projectId}/sites`,
  },
  {
    name: "list_teams",
    title: "Project crews",
    description: "Crews (ploegen) assigned to a project. Use list_members on a team via assign_crew results for its people.",
    input: { projectId: uuid },
    path: (a) => `/projects/${a.projectId}/teams`,
  },
];

export function buildServer(grantId: string): McpServer {
  const server = new McpServer(
    { name: "labourix", version: "0.1.0" },
    {
      instructions:
        "Labourix: construction operations and Belgian posted-worker compliance (LIMOSA/A1). " +
        "All data belongs to the user's own company; never guess IDs — list first. " +
        "For anything without a dedicated tool, use find_labourix_actions, then labourix_read or labourix_write. " +
        "prepare_limosa_declaration prepares data only; filing on limosa.be stays outside the chat. " +
        "Tools that change data first return a preview: show it to the user and call again with confirm=true only after they agree.",
    },
  );
  for (const t of READ_TOOLS) {
    server.registerTool(
      t.name,
      { title: t.title, description: t.description, inputSchema: t.input, annotations: { title: t.title, ...READ } },
      async (args: Record<string, any>) => {
        try { return asResult(await api(grantId, "GET", t.path(args), t.query?.(args))); }
        catch (e) { return asError(e); }
      },
    );
  }
  server.registerTool(
    "check_limosa_compliance",
    {
      title: "LIMOSA compliance check",
      description:
        "Per worker on all crews of a project (assigned or planned in the next 60 days): is LIMOSA required, is the declaration data complete, " +
        "what is missing, and the A1 status (missing/expired = blocking, expiring during the posting = warning). Use before a start date on a Belgian site.",
      inputSchema: { projectId: uuid },
      annotations: { title: "LIMOSA compliance check", ...READ },
    },
    async ({ projectId }) => {
      try {
        const batch = (await api(grantId, "GET", "/limosa/batch", { projectId })) as {
          workers?: { workerUserId: string; name: string; required?: boolean; complete?: boolean; missing?: string[]; reason?: string;
            window?: number; a1?: { status?: string; blocking?: boolean; expiryDate?: string; warning?: string }; warnings?: string[]; alreadyDeclared?: boolean }[];
        };
        const workers = Array.isArray(batch.workers) ? batch.workers : [];
        const rows = workers.map((w) => ({
          workerUserId: w.workerUserId,
          name: w.name,
          required: w.required !== false,
          complete: w.complete === true,
          missing: w.missing ?? [],
          a1: w.a1 ?? null,
          warnings: w.warnings ?? [],
          window: w.window,
          alreadyDeclared: w.alreadyDeclared === true,
          reason: w.reason,
        }));
        const required = rows.filter((r) => r.required);
        const blocking = required.filter((r) => !r.complete);
        return asResult({
          projectId,
          verdict: workers.length === 0 ? "NO_WORKERS_ON_PROJECT"
            : required.length === 0 ? "NO_POSTED_WORKERS"
            : blocking.length > 0 ? "NOT_READY" : required.some((r) => r.warnings.length) ? "READY_WITH_WARNINGS" : "READY",
          summary: { workers: rows.length, postingRequired: required.length, incomplete: blocking.length,
            a1Blocking: required.filter((r) => r.a1?.blocking).length, withWarnings: required.filter((r) => r.warnings.length).length },
          workers: rows,
        });
      } catch (e) {
        return asError(e);
      }
    },
  );
  registerWriteTools(server, grantId);
  registerApiTools(server, grantId);
  return server;
}
