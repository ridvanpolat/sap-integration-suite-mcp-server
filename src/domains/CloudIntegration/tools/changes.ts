/**
 * src/domains/CloudIntegration/tools/changes.ts
 *
 * sap_cpi_list_recent_changes: what was last changed on the tenant, newest first. SAP publishes no list
 * of changes, but the objects that a failure often follows from carry the time of their latest one:
 * deployed artifacts, keystore entries, user credentials and OAuth2 client credentials
 * (specs/CloudIntegration/IntegrationContent.yaml, SecurityContent.yaml).
 *
 * A result names objects only. The user or client ID that a credential holds is never read out of SAP's
 * answer, and who made a change is asked for and shown only on request.
 */

import { z } from "zod";
import { SapApiError, type SapClient } from "../../../core/apiClient.js";
import type { QueryParams } from "../../../core/http/url.js";
import { readCollection } from "../../../core/odata-pages.js";
import {
  listSchema,
  sapCode,
  timeSchema,
  toolOutputSchema,
  untrustedSchema,
  untrustedTexts,
  type DataFor,
} from "../../../core/results.js";
import { defineTool } from "../../../core/tools.js";
import { TENANT_KEYSTORE } from "../shared.js";
import { windowSchema } from "./diagnostics-output.js";
import { compact, epochMs, isMissing, iso } from "./diagnostics-support.js";
import { describeWindow, fromSchema, sinceHoursSchema, timeWindow, toSchema, type TimeWindow } from "./time-window.js";

type Row = Readonly<Record<string, unknown>>;

// ---------------------------------------------------------------------------
// Where changes are found
// ---------------------------------------------------------------------------

const KINDS = ["deployed_artifact", "keystore_entry", "user_credential", "oauth2_client_credential"] as const;
type Kind = (typeof KINDS)[number];

interface Change {
  readonly id: unknown;
  readonly name?: unknown;
  readonly version?: unknown;
  readonly type?: unknown;
  readonly owner?: unknown;
  readonly status?: unknown;
  readonly at: unknown;
  readonly by: unknown;
}

interface Source {
  readonly kind: Kind;
  readonly path: string;
  /** SAP is asked for the person only when the caller wants to know. */
  readonly query: (includeActor: boolean) => QueryParams;
  readonly change: (row: Row) => Change;
}

const descriptor = (row: Row): Row => (row["SecurityArtifactDescriptor"] as Row | null | undefined) ?? {};

/** SAP offers no `$select` for credentials, so their other fields arrive and are dropped here. */
const credentials = (kind: Kind, path: string): Source => ({
  kind,
  path,
  query: () => ({}),
  change: (row) => ({
    id: row["Name"],
    type: row["Kind"],
    status: descriptor(row)["Status"],
    at: descriptor(row)["DeployedOn"],
    by: descriptor(row)["DeployedBy"],
  }),
});

const SOURCES: readonly Source[] = [
  {
    kind: "deployed_artifact",
    path: "/api/v1/IntegrationRuntimeArtifacts",
    // SAP can't filter by DeployedOn, but sort by it: a list that is cut loses the oldest.
    query: (includeActor) => ({
      $select: `Id,Name,Version,Type,Status,DeployedOn${includeActor ? ",DeployedBy" : ""}`,
      $orderby: "DeployedOn desc",
    }),
    change: (row) => ({
      id: row["Id"],
      name: row["Name"],
      version: row["Version"],
      type: row["Type"],
      status: row["Status"],
      at: row["DeployedOn"],
      by: row["DeployedBy"],
    }),
  },
  {
    kind: "keystore_entry",
    path: "/api/v1/KeystoreEntries",
    query: (includeActor) => ({
      ...TENANT_KEYSTORE,
      $select: `Alias,Type,Owner,LastModifiedTime${includeActor ? ",LastModifiedBy" : ""}`,
    }),
    change: (row) => ({
      id: row["Alias"],
      type: row["Type"],
      owner: row["Owner"],
      at: row["LastModifiedTime"],
      by: row["LastModifiedBy"],
    }),
  },
  credentials("user_credential", "/api/v1/UserCredentials"),
  credentials("oauth2_client_credential", "/api/v1/OAuth2ClientCredentials"),
];

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

const changesSchema = listSchema(
  z.object({
    kind: z.enum(KINDS),
    changed_at: timeSchema(),
    status: z.string().optional().describe("Present state of the object, not the outcome of the change"),
    untrusted: untrustedSchema("id", "name", "version", "type", "owner", "changed_by"),
  }),
  {
    summary: z.object({
      window: windowSchema,
      sources: z.array(
        z.object({
          kind: z.enum(KINDS),
          state: z
            .enum(["read", "cut", "refused", "not_available"])
            .describe("cut: SAP has more objects than were read"),
          objects: z.int().optional(),
          changed: z.int().optional().describe("Objects that changed in the window"),
        }),
      ),
    }),
    basis: z.object({ notes: z.array(z.string()) }),
  },
);

const LIMITS = [
  "Only the latest change of each object is known: earlier ones, deletions and undeployments aren't shown.",
  "Not covered: roles, service keys, secure parameters, access policies, the partner directory, and design-time changes that weren't deployed. SAP's audit logs hold what this list can't show.",
];

const STATE_NOTES = {
  cut: "SAP has more objects than were read",
  refused: "SAP refused them: the service key lacks a role, usually MonitoringDataRead",
  not_available: "this tenant doesn't offer them",
} as const;

interface SourceReport {
  readonly kind: Kind;
  readonly state: "read" | keyof typeof STATE_NOTES;
  readonly rows: readonly Change[];
  /** Why there are none. */
  readonly error?: unknown;
}

/** One source. That SAP doesn't offer it or refuses it says nothing about the others. */
async function readSource(client: SapClient, source: Source, includeActor: boolean): Promise<SourceReport> {
  const { kind, path } = source;
  try {
    const { items, complete } = await readCollection<Row>(client, path, source.query(includeActor));
    const rows = items.filter((row) => typeof row === "object" && row !== null).map(source.change);
    return { kind, state: complete ? "read" : "cut", rows };
  } catch (err) {
    if (isMissing(err)) return { kind, state: "not_available", rows: [], error: err };
    if (err instanceof SapApiError && err.status === 403) return { kind, state: "refused", rows: [], error: err };
    throw err;
  }
}

/** Without `to` there is no upper limit: SAP's clock can be ahead of this one. */
const inWindow = (ms: number, window: TimeWindow, until: boolean) =>
  (!window.from || ms >= window.from.getTime()) && (!until || ms < window.to.getTime());

export const changeTools = [
  defineTool({
    name: "sap_cpi_list_recent_changes",
    description:
      "What was last changed on the Cloud Integration tenant in a time window, newest first: deployed artifacts, keystore entries, user credentials and OAuth2 client credentials. Answers what changed before something stopped working. Shows names and times, never a credential's user or secret; `basis` says what the list can't show.",
    access: { level: "read" },
    inputSchema: {
      sinceHours: sinceHoursSchema,
      from: fromSchema,
      to: toSchema,
      top: z.number().int().min(1).max(200).optional().default(50).describe("Maximum changes to return (1-200)"),
      includeActor: z
        .boolean()
        .optional()
        .default(false)
        .describe("Also show who made each change. That is personal data, so ask for it only when it matters"),
    },
    outputSchema: toolOutputSchema(changesSchema),
    identifiers: {},
    handler: async (args, ctx) => {
      const window = timeWindow(args);
      const reports = await Promise.all(SOURCES.map((source) => readSource(ctx.client, source, args.includeActor)));
      // An empty list would read as "nothing changed".
      if (reports.every(({ error }) => error !== undefined)) throw reports[0]?.error;

      const found = reports.flatMap(({ kind, rows }) =>
        rows.flatMap((change) => {
          const at = epochMs(change.at);
          return at !== undefined && inWindow(at, window, args.to !== undefined) ? [{ kind, at, change }] : [];
        }),
      );
      found.sort((a, b) => b.at - a.at);
      const shown = found.slice(0, args.top);

      const undated = reports.flatMap(({ rows }) => rows).filter(({ at }) => epochMs(at) === undefined).length;
      const notes = [
        ...reports.flatMap(({ kind, state }) => (state === "read" ? [] : [`${kind}: ${STATE_NOTES[state]}.`])),
        ...(undated > 0 ? [`For ${undated} objects SAP gives no time of a change, so they aren't in the list.`] : []),
        ...LIMITS,
      ];
      const sources = reports.map(({ kind, state, rows }) => ({
        kind,
        state,
        ...((state === "read" || state === "cut") && {
          objects: rows.length,
          changed: found.filter((entry) => entry.kind === kind).length,
        }),
      }));
      const complete = shown.length === found.length && reports.every(({ state }) => state !== "cut");
      const described = describeWindow(window);
      const actor = (by: unknown) => (args.includeActor ? by : undefined);

      const structured: DataFor<typeof changesSchema> = {
        summary: { window: described, sources },
        items: shown.map(({ kind, at, change }) => ({
          kind,
          changed_at: new Date(at).toISOString(),
          status: sapCode(change.status),
          untrusted: untrustedTexts({
            id: change.id,
            name: change.name,
            version: change.version,
            type: change.type,
            owner: change.owner,
            changed_by: actor(change.by),
          }),
        })),
        truncated: !complete,
        total: reports.every(({ state }) => state !== "cut") ? found.length : undefined,
        basis: { notes },
      };
      const text = {
        window: described,
        found: found.length,
        complete,
        sources,
        changes: shown.map(({ kind, at, change }) => {
          const { at: _at, by, ...names } = change;
          return compact({ changedAt: iso(at), kind, ...names, changedBy: actor(by) });
        }),
        basis: { notes },
      };
      return ctx.ok(text, { structured });
    },
  }),
];
