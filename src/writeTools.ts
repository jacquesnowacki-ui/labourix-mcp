/**
 * Tools that change Labourix data. Contract (same as the Codex plugin):
 * without confirm=true nothing is written; the tool returns a preview the assistant must show
 * to the user. Authorization stays in labourix-api (AccessGuard, the user's own role).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api, LabourixError } from "./labourix.js";
import { asError, asResult } from "./tools.js";
import { store } from "./store.js";

const uuid = z.string().uuid();
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const confirm = z.boolean().optional().describe("Set true only after the user approved the preview");

const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

// Postal-code shapes, mirrored from labourix-api AddressRules (the API re-checks).
const POSTAL: Record<string, RegExp> = {
  BE: /^[1-9]\d{3}$/, NL: /^[1-9]\d{3} ?[A-Z]{2}$/i, FR: /^\d{5}$/, LU: /^(L-)?\d{4}$/, DE: /^\d{5}$/, PL: /^\d{2}-\d{3}$/,
};

const address = {
  street: z.string().min(1).max(200).describe("Street and house number, e.g. 'Slachthuisstraat 37'"),
  postalCode: z.string().min(2).max(12),
  city: z.string().min(1).max(120),
  country: z.string().length(2).describe("ISO country code: BE, NL, FR, LU, DE, PL").transform((c) => c.toUpperCase()),
};

/** Idempotency for creates: a retried call with the same requestId returns the first result (24 h, durable). */
const remembered = (grantId: string, requestId: string) => store.getIdem(`${grantId}:${requestId}`);
const remember = (grantId: string, requestId: string, result: unknown) => store.putIdem(`${grantId}:${requestId}`, result, grantId);

function preview(summary: Record<string, unknown>) {
  return asResult({
    executed: false,
    preview: summary,
    next: "Nothing was changed. Show this to the user; if they approve, call the same tool again with the same arguments and confirm=true.",
  });
}

function validationError(message: string) {
  return { content: [{ type: "text" as const, text: `Not executed: ${message}` }], isError: true };
}

function checkAddress(a: { postalCode?: string; country?: string }): string | undefined {
  if (!a.postalCode || !a.country) return undefined;
  const rule = POSTAL[a.country];
  if (rule && !rule.test(a.postalCode.trim())) return `postal code ${a.postalCode} is not valid for ${a.country}`;
  return undefined;
}

function checkDates(start?: string, end?: string): string | undefined {
  if (start && end && end < start) return "end date cannot be before the start date";
  return undefined;
}

export function registerWriteTools(server: McpServer, grantId: string) {
  server.registerTool(
    "create_project",
    {
      title: "Create project",
      description:
        "Create a construction project with its first site. The site address is turned into map coordinates automatically; " +
        "if that lookup fails the project is still created and the site is marked locationMissing. " +
        "Pass a unique requestId (e.g. a UUID you generate once) so a retry cannot create the project twice.",
      inputSchema: {
        requestId: z.string().min(8).max(80),
        name: z.string().min(2).max(255),
        startDate: isoDate,
        endDate: isoDate.optional(),
        clientOrgId: uuid.optional().describe("Client company id from list_organizations"),
        contractValue: z.number().positive().optional().describe("Contract value in EUR, excl. VAT"),
        workType: z.string().max(200).optional().describe("Type of work, e.g. masonry, formwork, concrete"),
        description: z.string().max(4000).optional(),
        siteName: z.string().max(120).optional(),
        ...address,
        confirm,
      },
      annotations: { title: "Create project", ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const bad = checkDates(a.startDate, a.endDate) ?? checkAddress(a);
      if (bad) return validationError(bad);
      const done = await remembered(grantId, a.requestId);
      if (done) return asResult({ executed: true, alreadyCreated: true, ...(done as object) });
      try {
        const account = (await api(grantId, "GET", "/assistant/v1/capabilities")) as { workspaceId: string };
        if (!a.confirm) {
          return preview({
            action: "Create project",
            name: a.name,
            period: `${a.startDate} → ${a.endDate ?? "open"}`,
            address: `${a.street}, ${a.postalCode} ${a.city}, ${a.country}`,
            contractValueEur: a.contractValue,
            workType: a.workType,
            clientOrgId: a.clientOrgId,
            company: account.workspaceId,
          });
        }
        const description = [a.workType ? `Type werk: ${a.workType}` : undefined, a.description].filter(Boolean).join("\n") || undefined;
        const project = (await api(grantId, "POST", "/projects", undefined, {
          ownerOrgId: account.workspaceId,
          name: a.name,
          startDate: a.startDate,
          endDate: a.endDate,
          clientOrgId: a.clientOrgId,
          description,
          countryCode: a.country,
        })) as { id: string; name: string };
        // Remember at once: a retry after a later step fails must not create a second project.
        await remember(grantId, a.requestId, { project: { id: project.id, name: project.name }, note: "Project exists; check sites/budget with get_project." });
        const warnings: string[] = [];
        if (a.contractValue) {
          try { await api(grantId, "PATCH", `/projects/${project.id}`, undefined, { budget: a.contractValue }); }
          catch (e) { warnings.push(`contract value not saved: ${e instanceof LabourixError ? e.message : "error"}`); }
        }
        let site: unknown;
        let siteError: string | undefined;
        try {
          site = await api(grantId, "POST", `/projects/${project.id}/sites`, undefined, {
            name: a.siteName ?? a.name,
            street: a.street,
            postalCode: a.postalCode,
            municipality: a.city,
            country: a.country,
          });
        } catch (e) {
          siteError = e instanceof LabourixError ? e.message : "site could not be saved";
        }
        const result = { project: { id: project.id, name: project.name }, site, ...(siteError ? { siteError } : {}), ...(warnings.length ? { warnings } : {}) };
        await remember(grantId, a.requestId, result);
        return asResult({ executed: true, ...result });
      } catch (e) {
        return asError(e);
      }
    },
  );

  server.registerTool(
    "update_project",
    {
      title: "Update project",
      description: "Change a project's name, dates, contract value, status or description. Address changes go through update_site.",
      inputSchema: {
        projectId: uuid,
        name: z.string().min(2).max(255).optional(),
        startDate: isoDate.optional(),
        endDate: isoDate.optional(),
        contractValue: z.number().positive().optional(),
        status: z.enum(["PLANNING", "ACTIVE", "ON_HOLD", "COMPLETED"]).optional(),
        description: z.string().max(4000).optional(),
        confirm,
      },
      annotations: { title: "Update project", ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const { projectId, confirm: ok, contractValue, ...rest } = a;
      const change = Object.fromEntries(Object.entries({ ...rest, budget: contractValue }).filter(([, v]) => v !== undefined));
      if (Object.keys(change).length === 0) return validationError("nothing to change");
      try {
        const current = (await api(grantId, "GET", `/projects/${projectId}`)) as { name: string; startDate?: string; endDate?: string };
        const bad = checkDates(a.startDate ?? current.startDate, a.endDate ?? current.endDate);
        if (bad) return validationError(bad);
        if (!ok) return preview({ action: "Update project", project: current.name, change });
        const updated = (await api(grantId, "PATCH", `/projects/${projectId}`, undefined, change)) as Record<string, unknown>;
        return asResult({ executed: true, project: { id: updated.id, name: updated.name, startDate: updated.startDate, endDate: updated.endDate, budget: updated.budget, status: updated.status } });
      } catch (e) {
        return asError(e);
      }
    },
  );

  server.registerTool(
    "update_site",
    {
      title: "Update site address",
      description: "Change a site's name or address. A new address is looked up again on the map; if that fails, the site is marked locationMissing.",
      inputSchema: {
        siteId: uuid,
        name: z.string().max(120).optional(),
        street: address.street.optional(),
        postalCode: address.postalCode.optional(),
        city: address.city.optional(),
        country: address.country.optional(),
        geofenceRadiusM: z.number().min(25).max(2000).optional(),
        confirm,
      },
      annotations: { title: "Update site", ...WRITE, idempotentHint: true },
    },
    async (a) => {
      const bad = checkAddress(a);
      if (bad) return validationError(bad);
      const change = Object.fromEntries(Object.entries({
        name: a.name, street: a.street, postalCode: a.postalCode, municipality: a.city, country: a.country, geofenceRadiusM: a.geofenceRadiusM,
      }).filter(([, v]) => v !== undefined));
      if (Object.keys(change).length === 0) return validationError("nothing to change");
      if (!a.confirm) return preview({ action: "Update site", siteId: a.siteId, change });
      try {
        return asResult({ executed: true, site: await api(grantId, "PATCH", `/sites/${a.siteId}`, undefined, change) });
      } catch (e) {
        return asError(e);
      }
    },
  );

  server.registerTool(
    "assign_crew",
    {
      title: "Assign crew to project",
      description:
        "Put people on a project. Either move an existing crew (teamId) to the project, or create a new crew for the project " +
        "(teamName) and add workers (workerUserIds from list_members). LIMOSA checks read these assignments.",
      inputSchema: {
        projectId: uuid,
        teamId: uuid.optional().describe("Existing crew to (re)assign to the project"),
        teamName: z.string().min(2).max(120).optional().describe("Name for a new crew on this project"),
        workerUserIds: z.array(uuid).max(50).default([]),
        confirm,
      },
      annotations: { title: "Assign crew", ...WRITE, idempotentHint: false },
    },
    async (a) => {
      if (!a.teamId && !a.teamName) return validationError("give teamId (existing crew) or teamName (new crew)");
      if (a.teamId && a.teamName) return validationError("give either teamId or teamName, not both");
      try {
        if (!a.confirm) {
          const project = (await api(grantId, "GET", `/projects/${a.projectId}`)) as { name: string };
          return preview({
            action: a.teamId ? "Assign existing crew to project" : "Create crew on project",
            project: project.name,
            teamId: a.teamId,
            teamName: a.teamName,
            workersToAdd: a.workerUserIds.length,
          });
        }
        const team = a.teamId
          ? ((await api(grantId, "PATCH", `/teams/${a.teamId}/assign-project`, undefined, { projectId: a.projectId })) as { id: string; name: string })
          : ((await api(grantId, "POST", "/teams", undefined, { projectId: a.projectId, name: a.teamName })) as { id: string; name: string });
        const added: string[] = [];
        const failed: { userId: string; error: string }[] = [];
        for (const userId of a.workerUserIds) {
          try { await api(grantId, "POST", `/teams/${team.id}/members`, undefined, { userId }); added.push(userId); }
          catch (e) { failed.push({ userId, error: e instanceof LabourixError ? e.message : "failed" }); }
        }
        return asResult({ executed: true, team: { id: team.id, name: team.name }, added: added.length, failed });
      } catch (e) {
        return asError(e);
      }
    },
  );

  server.registerTool(
    "get_weather_forecast",
    {
      title: "Site weather",
      description: "Weather forecast for a project's site (give projectId) or for explicit coordinates, for planning concrete or masonry work.",
      inputSchema: {
        projectId: uuid.optional(),
        lat: z.number().min(-90).max(90).optional(),
        lng: z.number().min(-180).max(180).optional(),
        days: z.number().int().min(1).max(14).default(7),
      },
      annotations: { title: "Site weather", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (a) => {
      try {
        let { lat, lng } = a;
        if (a.projectId) {
          const sites = (await api(grantId, "GET", `/projects/${a.projectId}/sites`)) as { geoCenterLat?: number; geoCenterLng?: number; name: string }[];
          const located = (Array.isArray(sites) ? sites : []).find((s) => s.geoCenterLat != null && s.geoCenterLng != null);
          if (!located) return validationError("this project has no site with a known location yet — fix the address with update_site");
          lat = located.geoCenterLat; lng = located.geoCenterLng;
        }
        if (lat == null || lng == null) return validationError("give projectId, or lat and lng");
        return asResult(await api(grantId, "GET", "/weather/forecast", { lat, lng, days: a.days }));
      } catch (e) {
        return asError(e);
      }
    },
  );
}
