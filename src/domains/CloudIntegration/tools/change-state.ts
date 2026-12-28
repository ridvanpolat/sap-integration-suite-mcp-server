/**
 * src/domains/CloudIntegration/tools/change-state.ts
 *
 * What a change of an integration flow or a package would meet (docs/adr/0021, section 2).
 */

import type { Arguments } from "../../../core/agent-audit/identifiers.js";
import type { SapClient } from "../../../core/apiClient.js";
import { ifThere, target, type Details, type Impact, type StateReader } from "../../../core/change-plan/state.js";
import { SapApiError, ToolInputError } from "../../../core/errors.js";
import { odataAnd, odataDateCompare, odataEq, odataKey } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { sapCode } from "../../../core/results.js";
import { compact, countMessages, epochMs, iso } from "./diagnostics-support.js";
import { areOtherVersions, artifactPath, readArtifact, versionIn, type SavedArtifact } from "./artifact-files.js";
import { shownCheck } from "./deployment.js";
import { changesOf, factsOf, type FileFacts } from "./file-changes.js";
import { endpointsOf, type Row } from "./flow-endpoints.js";
import { guidelineChecks, latestOf } from "./guidelines.js";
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

const NO_HASH = "This change can't be planned: a file name in the archive that SAP sent has a control character.";

interface SavedContent {
  readonly hash: string;
  readonly files: readonly FileFacts[];
  /** That the archive names, if it names one. */
  readonly version: string | undefined;
}

/** What is saved, with its parameters: a flow can be changed without a new version. */
async function readSaved(client: SapClient, flow: SavedArtifact): Promise<SavedContent | undefined> {
  const found = await ifThere(readArtifact(client, flow).then((data) => ({ data }))).catch((error: unknown) => {
    if (error instanceof SapApiError && error.status === 400) throw new ToolInputError(NO_CONTENT, "NOT_AVAILABLE");
    throw error;
  });
  if (!found) return undefined;
  const { hash, files } = found.data;
  if (hash === undefined) throw new ToolInputError(NO_HASH, "UPSTREAM_INVALID_RESPONSE");
  return { hash, files: factsOf(files), version: versionIn(files) };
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

const OTHER_CONTENT =
  "The archive that SAP sent for the version that gets deployed names another one. So the content hash is perhaps not that of what gets deployed.";
const SAME_FILES =
  "SAP has the same files for the version that runs as for what gets deployed. A flow can be changed and deployed without a new number, so it isn't known whether somebody has changed it since it was deployed.";
const OTHER_ARCHIVE =
  "It isn't known which files differ from the version that runs: asked for that version, SAP sent an archive that names another one.";

const NO_CHECK = "Whether this version follows SAP's design guidelines isn't known: no check of it was found.";

/**
 * The files in which what gets deployed differs from the saved version with the number of the one that runs. That none
 * differs is no news to rely on, so there is no empty list.
 */
async function filesToDeploy(
  client: SapClient,
  flow: SavedArtifact,
  { files }: SavedContent,
  running: Row,
): Promise<Details> {
  const version = running["Version"];
  if (typeof version !== "string" || version === "") return {};
  const { files: others } = await readArtifact(client, { ...flow, version });
  if (areOtherVersions(version, versionIn(others))) return { note: OTHER_ARCHIVE };
  const differing = changesOf(files, factsOf(others)).map(({ change, path }) => ({ change, path }));
  return differing.length === 0 ? { note: SAME_FILES } : { not_deployed_yet: differing };
}

/** Of a flow that is deployed: what is saved, and what runs. */
export const deployState: StateReader = async ({ args, client }) => {
  const id = textOf(args, "artifactId");
  const flow = { type: "integration_flow", id, version: textOf(args, "version") || "active" } as const;
  const saved = artifactPath(flow);
  const [artifact, content, deployment] = await Promise.all([
    ifThere(client.get<Row | null>(saved)),
    readSaved(client, flow),
    readRunning(client, id),
  ]);
  // Without the hash nobody would know what gets deployed, so there is no plan then.
  if (artifact && !content) throw new ToolInputError(NO_CONTENT, "NOT_AVAILABLE");
  const running = deployment?.data ?? {};
  const number = artifact?.data?.["Version"];
  return {
    state: {
      checked: true,
      exists: artifact !== undefined,
      ...compact({ content_hash: content?.hash, deployed_at: deployedAt(running) }),
      untrusted: compact({ saved_version: number, deployed_version: running["Version"] }),
    },
    note: typeof number === "string" && areOtherVersions(number, content?.version) ? OTHER_CONTENT : undefined,
    impact: () => (deployment ? impactOf(client, id, running) : {}),
    details: content && {
      "Which files differ from the version that runs": () =>
        deployment ? filesToDeploy(client, flow, content, running) : {},
      "Whether somebody has checked the design guidelines": async () => {
        const guidelines = shownCheck(latestOf(await guidelineChecks(client, saved), number));
        return guidelines ? { guidelines } : { note: NO_CHECK };
      },
    },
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
