/**
 * src/domains/CloudIntegration/tools/change-state.ts
 *
 * What a change of an integration flow or a package would meet (docs/adr/0021, section 2).
 */

import type { Arguments } from "../../../core/agent-audit/identifiers.js";
import type { BinaryPayload, SapClient } from "../../../core/apiClient.js";
import { ifThere, target, type Impact, type StateReader } from "../../../core/change-plan/state.js";
import { SapApiError, ToolInputError } from "../../../core/errors.js";
import { odataAnd, odataDateCompare, odataEq, odataKey } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { sapCode } from "../../../core/results.js";
import { compact, countMessages, epochMs, iso } from "./diagnostics-support.js";
import { MAX_ARCHIVE_BYTES, readFlowContent } from "./flow-content.js";
import { endpointsOf, type Row } from "./flow-endpoints.js";
import { DAY_MS } from "./time-window.js";

const textOf = (args: Arguments, name: string) => {
  const value = args[name];
  return typeof value === "string" ? value : "";
};

// ---------------------------------------------------------------------------
// Integration flows and packages
// ---------------------------------------------------------------------------

const NO_CONTENT =
  "SAP doesn't hand out the content of this integration flow, which is so for packages that can only be configured. Nobody could tell what gets deployed, so this deployment can't be planned or approved here. Deploy it in SAP's web interface.";

/** The hash of what is saved, with its parameters: a flow can be changed without a new version. */
async function hashOf(client: SapClient, saved: string): Promise<string | undefined> {
  const path = `${saved}/$value`;
  const archive = await ifThere(
    client.request<BinaryPayload>({
      method: "GET",
      path,
      responseType: "binary",
      maxResponseBytes: MAX_ARCHIVE_BYTES,
    }),
  ).catch((error: unknown) => {
    if (error instanceof SapApiError && error.status === 400) throw new ToolInputError(NO_CONTENT, "NOT_AVAILABLE");
    throw error;
  });
  if (!archive) return undefined;
  const { hash, notes } = await readFlowContent(Buffer.from(archive.data.base64, "base64"), new Map());
  if (hash) return hash;
  throw new ToolInputError(`This change can't be planned. ${notes.join(" ")}`, "UPSTREAM_INVALID_RESPONSE");
}

const readRunning = (client: SapClient, id: string) =>
  ifThere(client.get<Row | null>(`/api/v1/IntegrationRuntimeArtifacts${odataKey(id)}`));

const deployedAt = (running: Row) => iso(epochMs(running["DeployedOn"]));

/** What a flow that runs does. One that is deployed again or undeployed is interrupted. */
async function impactOf(client: SapClient, id: string, running: Row): Promise<Impact> {
  const lastDay = odataDateCompare("LogStart", "ge", new Date(Date.now() - DAY_MS));
  const [endpoints, messages] = await Promise.all([
    endpointsOf(client, id),
    countMessages(client, { filter: odataAnd(odataEq("IntegrationFlowName", id), lastDay) }),
  ]);
  return { status: sapCode(running["Status"]), inbound_endpoints: endpoints.length, messages_24h: messages };
}

/** Of a flow that is deployed: what is saved, and what runs. */
export const deployState: StateReader = async ({ args, client }) => {
  const id = textOf(args, "artifactId");
  const saved = `/api/v1/IntegrationDesigntimeArtifacts${odataKey({ Id: id, Version: textOf(args, "version") || "active" })}`;
  const [artifact, hash, deployment] = await Promise.all([
    ifThere(client.get<Row | null>(saved)),
    hashOf(client, saved),
    readRunning(client, id),
  ]);
  // Without the hash nobody would know what gets deployed, so there is no plan then.
  if (artifact && hash === undefined) throw new ToolInputError(NO_CONTENT, "NOT_AVAILABLE");
  const running = deployment?.data ?? {};
  return {
    state: {
      checked: true,
      exists: artifact !== undefined,
      ...compact({ content_hash: hash, deployed_at: deployedAt(running) }),
      untrusted: compact({ saved_version: artifact?.data?.["Version"], deployed_version: running["Version"] }),
    },
    impact: () => (deployment ? impactOf(client, id, running) : {}),
  };
};

/** Of something that is undeployed: only what runs. It doesn't matter what is saved, or if anything still is. */
export const undeployState: StateReader = async ({ args, client }) => {
  const id = textOf(args, "artifactId");
  const deployment = await readRunning(client, id);
  if (!deployment) return { state: { checked: true, exists: false } };
  const running = deployment.data ?? {};
  return {
    state: {
      checked: true,
      exists: true,
      ...compact({ deployed_at: deployedAt(running) }),
      untrusted: compact({ deployed_version: running["Version"] }),
    },
    impact: () => impactOf(client, id, running),
  };
};

/** What SAP publishes a list of for a package. */
const ARTIFACTS = [
  "IntegrationDesigntimeArtifacts",
  "MessageMappingDesigntimeArtifacts",
  "ValueMappingDesigntimeArtifacts",
  "ScriptCollectionDesigntimeArtifacts",
] as const;

/** A package that is deleted, with everything in it. */
export const packageState: StateReader = async (input) => {
  const { change, client } = input;
  const observed = await target()(input);
  if (!observed.state.exists) return observed;
  const lists = await Promise.all(
    ARTIFACTS.map(async (kind) => {
      const { items, complete } = await readCollection<Row>(client, `${change.path}/${kind}`);
      const found = items.map(({ Id: id, Version: version }) => ({ kind, id: String(id), version }));
      return { found, complete };
    }),
  );
  const contents = lists
    .flatMap(({ found }) => found)
    .sort((a, b) => (`${a.kind} ${a.id}` < `${b.kind} ${b.id}` ? -1 : 1));
  const reason = lists.every(({ complete }) => complete)
    ? undefined
    : "The package has more artifacts than were read, and changes of the others go unnoticed";
  return { state: { ...observed.state, reason, untrusted: { ...observed.state.untrusted, contents } } };
};
