/**
 * src/domains/CloudIntegration/tools/flow-description.ts
 *
 * sap_cpi_describe_integration_flow: the facts about one integration flow, from six places in SAP's API
 * (docs/adr/0019). Reads specs/CloudIntegration/IntegrationContent.yaml and MessageProcessingLogs.yaml.
 */

import { z } from "zod";
import { sapObject } from "../../../core/agent-audit/identifiers.js";
import { SapApiError, type SapClient } from "../../../core/apiClient.js";
import { CONTENT_HASH } from "../../../core/content-hash.js";
import { odataAnd, odataDateCompare, odataEq, odataKey } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { REDACTED } from "../../../core/redaction.js";
import { defineTool, type ToolContext } from "../../../core/tools.js";
import {
  artifactPath,
  downloadArchive,
  DownloadBlockedError,
  whyMissing,
  type SavedArtifact,
} from "./artifact-files.js";
import { compact, countMessages, isMissing, latestMessages, MPL } from "./diagnostics-support.js";
import { describeParameter, namesSecret, readFlowContent } from "./flow-content.js";
import { endpointsOf, rowsOf, type Row } from "./flow-endpoints.js";
import { flow, flowOutput, type FlowDescription } from "./flow-output.js";
import { describeBasis, externalLogging, logLevelsOf, withNotes } from "./message-basis.js";
import { deploymentOf } from "./process-health.js";
import { DAY_MS } from "./time-window.js";

const DAYS = 7;
/** Messages that are read, with one request. */
const LATEST_MESSAGES = 100;
/** Those of them whose custom header properties are read, one request each: SAP offers them for a list of messages nowhere. */
const HEADER_MESSAGES = 5;
const NORMAL_END =
  "An exception subprocess of this flow ends normally, so a message can be COMPLETED although there was an error.";

/** A part of the description that SAP may refuse without the others being wrong. */
interface Part<T> {
  readonly value?: T;
  readonly note?: string;
}

async function part<T>(what: string, role: string, read: () => Promise<T>): Promise<Part<T>> {
  try {
    return { value: await read() };
  } catch (err) {
    if (err instanceof DownloadBlockedError) return { note: `${what}: ${err.message}` };
    if (isMissing(err)) return { note: `${what}: SAP has none, or this tenant doesn't offer them.` };
    if (!(err instanceof SapApiError)) throw err;
    if (err.status === 403)
      return { note: `${what}: SAP refused them. The service key lacks a role, usually ${role}.` };
    // SAP says no to this request, whenever it is sent. A failure that can pass fails the call, which can be repeated.
    if (err.status === 400 || err.status === 409) return { note: `${what}: SAP answered with status ${err.status}.` };
    throw err;
  }
}

/** Messages of the last days, in UTC. The last day is today, up to now. */
async function messagesPerDay(client: SapClient, id: string, since: number) {
  const days = Array.from({ length: DAYS }, (_, n) => since + n * DAY_MS);
  const counts = await Promise.all(
    days.map((day, n) =>
      countMessages(client, {
        filter: odataAnd(
          odataEq("IntegrationFlowName", id),
          odataDateCompare("LogStart", "ge", new Date(day)),
          n < DAYS - 1 && odataDateCompare("LogStart", "lt", new Date(day + DAY_MS)),
        ),
      }),
    ),
  );
  return days.map((day, n) => ({ day: new Date(day).toISOString().slice(0, 10), messages: counts[n] ?? 0 }));
}

/** Names only, and only those are asked for: a value is business data. */
async function customHeadersOf(client: SapClient, guids: readonly string[]): Promise<string[]> {
  const lists = await Promise.all(
    guids.map((guid) =>
      readCollection<unknown>(client, `${MPL}${odataKey(guid)}/CustomHeaderProperties`, { $select: "Name" }),
    ),
  );
  const names = lists.flatMap(({ items }) => rowsOf(items)).map(({ Name: name }) => name);
  return [...new Set(names.filter((name): name is string => typeof name === "string" && name !== ""))].sort();
}

async function recentMessages(ctx: ToolContext, id: string, since: number) {
  const filter = odataAnd(odataEq("IntegrationFlowName", id), odataDateCompare("LogStart", "ge", new Date(since)));
  const [perDay, { items }] = await Promise.all([
    messagesPerDay(ctx.client, id, since),
    latestMessages(ctx.client, { filter }, LATEST_MESSAGES),
  ]);
  const isText = (value: unknown): value is string => typeof value === "string" && value !== "";
  const guids = items.slice(0, HEADER_MESSAGES).map(({ MessageGuid: guid }) => guid);
  return {
    perDay,
    logLevels: logLevelsOf(items),
    headers: await customHeadersOf(ctx.client, guids.filter(isText)),
    // An ID is business data, so only their number is shown.
    latest: {
      read: items.length,
      withApplicationMessageId: items.filter(({ ApplicationMessageId: id }) => isText(id)).length,
    },
  };
}

/** The text form: the names it has had since 3.0, and nobody who deployed something. */
function textOf({ packageId, deployment, contentHash, startedBy, endpoints, channels, ...rest }: FlowDescription) {
  const { integrationFlow, name, savedVersion, ...lists } = rest;
  return compact({
    integrationFlow,
    name,
    packageId,
    savedVersion,
    deployment:
      deployment === null
        ? { status: "NOT_DEPLOYED" }
        : deployment &&
          compact({ status: deployment.status, version: deployment.version, deployedOn: deployment.deployedOn }),
    contentHash: contentHash && { format: CONTENT_HASH, value: contentHash },
    startedBy,
    endpoints,
    channels,
    ...lists,
  });
}

export const flowDescriptionTools = [
  defineTool({
    name: "sap_cpi_describe_integration_flow",
    description:
      "What one integration flow is made of: package, saved and deployed version, whether a message or a timer starts it, inbound endpoints, sender and receiver channels with adapter, address, authentication method, credential alias and queue, how its exception subprocesses end, externalized parameters with secrets masked, names of the custom header properties in recent messages, how many of them had an application message ID, and messages per day for the last seven days. Also a hash of its content, which is equal for equal content on any tenant.",
    access: { level: "read" },
    inputSchema: {
      integrationFlowId: z.string().min(1).describe("Technical ID of the integration flow"),
      version: z
        .string()
        .min(1)
        .max(50)
        .optional()
        .default("active")
        .describe(
          "Number of the version to describe, e.g. 1.0.5; the current one when omitted. SAP has no earlier ones",
        ),
    },
    outputSchema: flowOutput,
    identifiers: { integrationFlowId: sapObject.flow },
    handler: async (args, ctx) => {
      const { client } = ctx;
      const id = args.integrationFlowId;
      const asked: SavedArtifact = { type: "integration_flow", id, version: args.version };
      const saved = artifactPath(asked);
      // Without the flow there is nothing to describe, so this answer decides about the others.
      const found = await client.get<Row | null>(saved).catch(async (error: unknown) => {
        throw await whyMissing(client, asked, error);
      });
      const artifact = found.data ?? {};

      const now = new Date();
      const since = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (DAYS - 1) * DAY_MS;
      const [deployment, endpoints, configurations, archive, messages, external] = await Promise.all([
        part("Deployment", "MonitoringDataRead", async () => (await deploymentOf(client, id)) ?? null),
        part("Endpoints", "MonitoringDataRead", () => endpointsOf(client, id)),
        part("Parameters", "WorkspacePackagesRead", () => readCollection<unknown>(client, `${saved}/Configurations`)),
        part("Content hash, channels, start events and exception subprocesses", "WorkspacePackagesRead", () =>
          downloadArchive(client, saved),
        ),
        part("Messages and custom headers", "MonitoringDataRead", () => recentMessages(ctx, id, since)),
        externalLogging(ctx),
      ]);

      const rows = configurations.value && rowsOf(configurations.value.items);
      const values = new Map(
        rows?.map(({ ParameterKey: name, ParameterValue: value }) => [
          String(name),
          typeof value !== "string" || !value ? "" : namesSecret(String(name)) ? REDACTED : value,
        ]),
      );
      const content = archive.value && (await readFlowContent(archive.value, values));

      const total = messages.value?.perDay.reduce((sum, day) => sum + day.messages, 0);
      const { version } = deployment.value ?? {};
      const notes = [
        ...[deployment, endpoints, configurations, archive, messages].flatMap(({ note }) => note ?? []),
        ...(content?.notes ?? []),
        ...(content?.exceptionSubprocesses?.some(({ endsWith }) => endsWith.includes("normal")) ? [NORMAL_END] : []),
        ...(version !== undefined && version !== artifact["Version"]
          ? ["The deployed version isn't the described one: endpoints and messages belong to the deployed one."]
          : []),
      ];
      const basis = describeBasis({
        window: { from: new Date(since), to: now },
        externalLogging: external,
        logLevels: messages.value?.logLevels,
        nothingFound: total === 0,
      });
      const described = {
        integrationFlow: id,
        name: artifact["Name"],
        packageId: artifact["PackageId"],
        savedVersion: artifact["Version"],
        deployment: deployment.note ? undefined : deployment.value,
        contentHash: content?.hash,
        startedBy: content?.startedBy,
        endpoints: endpoints.value,
        channels: content?.channels,
        exceptionSubprocesses: content?.exceptionSubprocesses,
        parameters: rows?.flatMap((row) => describeParameter(row) ?? []),
        customHeaders: messages.value?.headers,
        latestMessages: messages.value?.latest,
        messagesPerDay: messages.value?.perDay,
        basis: withNotes(basis, notes),
      };
      return ctx.ok(textOf(described), { structured: flow(described) });
    },
  }),
];
