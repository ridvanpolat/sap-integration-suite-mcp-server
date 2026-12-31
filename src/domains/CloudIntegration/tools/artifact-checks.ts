/**
 * src/domains/CloudIntegration/tools/artifact-checks.ts
 *
 * sap_cpi_check_artifact: whether SAP can build an integration flow, and what its design guidelines say about an
 * artifact (docs/adr/0024). None of the actions changes the artifact.
 */

import { z } from "zod";
import { usedBy } from "../../../core/agent-audit/identifiers.js";
import { OptionalReads, type RequestOptions, type SapClient } from "../../../core/apiClient.js";
import { SapApiError, ToolInputError } from "../../../core/errors.js";
import { odataString } from "../../../core/odata.js";
import { idIn } from "../../../core/results.js";
import { defineTool } from "../../../core/tools.js";
import { artifactName, artifactPath, isSameVersion, type SavedArtifact } from "./artifact-files.js";
import { ACTIONS, checkOutput, checkResult, type CheckResult } from "./check-output.js";
import { CHECKED, guidelineChecks, guidelinesOf, sapText } from "./guidelines.js";

const VALIDATE = "/api/v1/ValidateIntegrationDesigntimeArtifact";
const CHECK_GUIDELINES = {
  integration_flow: "/api/v1/ExecuteIntegrationDesigntimeArtifactsGuidelines",
  script_collection: "/api/v1/ExecuteScriptCollectionDesigntimeArtifactsGuidelines",
} as const;

type CheckedArtifact = SavedArtifact & { readonly type: (typeof CHECKED)[number] };

/** For SAP's operations that name the artifact in the query. */
const versionQuery = ({ id, version }: SavedArtifact) => ({ Id: odataString(id), Version: odataString(version) });

/** An answer that SAP documents as a text, whatever form it comes in. */
function wordsOf(data: unknown): string {
  if (data === null || data === undefined) return "";
  return typeof data === "string" ? data : JSON.stringify(data);
}

const withoutSecrets = (_name: string, value: unknown) => (typeof value === "string" ? (sapText(value) ?? "") : value);

/** Starts a check and returns SAP's answer. SAP can quote a line of a script in an error as well. */
async function send(client: SapClient, path: string, artifact: CheckedArtifact, isAnswer?: RequestOptions["isAnswer"]) {
  try {
    const query = versionQuery(artifact);
    return (await client.request<unknown>({ method: "POST", path, query, responseType: "text", isAnswer })).data;
  } catch (error) {
    if (!(error instanceof SapApiError)) throw error;
    const { message, responseBody = null } = error;
    throw new SapApiError({
      ...error,
      message: sapText(message) ?? "",
      responseBody: JSON.parse(JSON.stringify(responseBody), withoutSecrets),
    });
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const MAX_ANSWER = 10_000;
const UNCLEAR = "SAP's answer doesn't say clearly whether the check has passed. Read it.";

/**
 * SAP documents "Check execution result: Passed or Failed" and error details after it. On a tenant, a flow that passed
 * had the first three words and "Passed", and nothing else.
 */
const RESULT = "check execution result";
const FAILED = new RegExp(`${RESULT}\\s*:\\s*["']?fail`, "i");
const PASSED = new RegExp(`^["']?${RESULT}\\s*:\\s*["']?passed["'.!]{0,3}$`, "i");

/** The lines of an answer, and of every text in it. The three words can be the name of a field as well. */
function linesOf(data: unknown, name = ""): string[] {
  if (typeof data === "object" && data !== null) {
    return Object.entries(data).flatMap(([field, value]) => linesOf(value, Array.isArray(data) ? name : field));
  }
  const lines = wordsOf(data)
    .split(/\r?\n|<[^<>]{1,200}>/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  return name.toLowerCase() === RESULT ? lines.map((line) => `${name}: ${line}`) : lines;
}

/** `passed` only if SAP says that and nothing else. Whatever comes with it could speak against it. */
function outcomeOf(lines: readonly string[]): "passed" | "failed" | "unknown" {
  if (lines.some((line) => FAILED.test(line))) return "failed";
  return lines.length > 0 && lines.every((line) => PASSED.test(line)) ? "passed" : "unknown";
}

async function validate(client: SapClient, artifact: CheckedArtifact): Promise<CheckResult> {
  if (artifact.type !== "integration_flow") {
    throw new ToolInputError(
      "SAP validates integration flows only. check_guidelines works for script collections too.",
    );
  }
  const data = await send(client, VALIDATE, artifact);
  const outcome = outcomeOf(linesOf(data));
  return { outcome, answer: sapText(wordsOf(data), MAX_ANSWER), ...(outcome === "unknown" && { notes: [UNCLEAR] }) };
}

// ---------------------------------------------------------------------------
// Design guidelines
// ---------------------------------------------------------------------------

const STARTED = "SAP has accepted the check and doesn't say how long it takes.";
const BY_ID = `${STARTED} guideline_results with this executionId has the result.`;
const BY_TIME = `${STARTED} guideline_results has the result; its time of the check tells whether it is this one.`;
const NO_ID =
  "SAP's answer has no ID of a check, so whether one has started isn't known. Read it. guideline_results has the latest one with its time.";
const NOT_ACTIVATED =
  "No design guideline is active on this tenant, so there is nothing to check against. An administrator activates them in the settings of Integration Suite.";
const NO_CHECK = "SAP has no result of a guideline check for this artifact. check_guidelines starts one.";
const NO_SUCH_CHECK =
  "SAP has no result with this executionId for this artifact, or none yet. Without it you get the latest one.";
const OTHER_VERSION =
  "This check was of another version than the one that the call names; checkedVersion has its number.";
const OLDER_VERSION =
  "This check was of another version than the one that is saved now; checkedVersion has its number.";
const NOT_COMPARED = "Whether this check was of the version that is saved now isn't known.";

/** All that SAP's definition says about the answer. On a tenant it was the ID. */
const SUCCESS = /^\s*(?:"?success"?)?\s*$/i;

/** SAP answers with status 500 then, which is no failure of the service. */
const isNotActivated = (error: unknown) =>
  error instanceof SapApiError && error.status === 500 && /\bno design guidelines are activated\b/i.test(error.message);

async function checkGuidelines(client: SapClient, artifact: CheckedArtifact): Promise<CheckResult> {
  try {
    const data = await send(client, CHECK_GUIDELINES[artifact.type], artifact, isNotActivated);
    const id = idIn(data, "ExecutionId");
    const answer = sapText(wordsOf(data));
    if (!id && !SUCCESS.test(answer ?? "")) return { outcome: "unknown", notes: [NO_ID], answer };
    return { outcome: "started", check: { id }, notes: [id ? BY_ID : BY_TIME], answer };
  } catch (error) {
    if (!isNotActivated(error)) throw error;
    return { outcome: "not_activated", notes: [NOT_ACTIVATED] };
  }
}

/** SAP's number of the current version. Undefined when SAP doesn't say it. */
async function currentVersion(client: SapClient, saved: string): Promise<string | undefined> {
  try {
    const { data } = await client.get<{ readonly Version?: unknown } | null>(saved);
    return typeof data?.Version === "string" ? data.Version : undefined;
  } catch (error) {
    if (!(error instanceof SapApiError)) throw error;
    return undefined;
  }
}

async function guidelineResults(client: SapClient, artifact: CheckedArtifact, wanted?: string): Promise<CheckResult> {
  const saved = artifactPath(artifact);
  const isCurrent = artifact.version === "active";
  const [checks, version] = await Promise.all([
    guidelineChecks(client, saved),
    // Only a note depends on it.
    isCurrent ? currentVersion(new OptionalReads(client), saved) : artifact.version,
  ]);
  const check = checks.find(({ id }) => id !== undefined && (wanted === undefined || id === wanted));
  if (check?.id === undefined) {
    return { outcome: "not_found", notes: [wanted === undefined ? NO_CHECK : NO_SUCH_CHECK] };
  }
  const isSame = isSameVersion(version, check.version);
  const note = isSame === false ? (isCurrent ? OLDER_VERSION : OTHER_VERSION) : isSame ? undefined : NOT_COMPARED;
  return { outcome: "found", check, guidelines: await guidelinesOf(client, saved, check.id), notes: note && [note] };
}

// ---------------------------------------------------------------------------
// The tool
// ---------------------------------------------------------------------------

export const artifactCheckTools = [
  defineTool({
    name: "sap_cpi_check_artifact",
    description:
      "Checks a saved integration flow or script collection and changes nothing in it. validate: whether SAP can build the integration flow, with SAP's errors. check_guidelines: starts SAP's check against the design guidelines that an administrator has activated; the result stays with the artifact, as after a check in SAP's editor. guideline_results: what a check has found, by severity, with every guideline that isn't met. A check that passes doesn't say that the artifact does what it should. To accept a guideline that isn't met is up to a person, in SAP's editor.",
    access: {
      field: "action",
      actions: { validate: "read", check_guidelines: "read", guideline_results: "read" },
    },
    checks: [VALIDATE, ...Object.values(CHECK_GUIDELINES)],
    inputSchema: {
      action: z.enum(ACTIONS).describe("What to check, or guideline_results for what a check has found"),
      artifactType: z.enum(CHECKED).describe("Kind of the artifact; validate takes integration_flow only"),
      artifactId: z.string().min(1).describe("Technical ID of the artifact"),
      version: z
        .string()
        .min(1)
        .max(50)
        .optional()
        .default("active")
        .describe("Saved version, e.g. 1.0.5; the current state when omitted"),
      executionId: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe(
          "One guideline check, by the execution_id that check_guidelines or an earlier result has; the latest when omitted (guideline_results)",
        ),
    },
    outputSchema: checkOutput,
    identifiers: {
      artifactType: "targets.artifact_type",
      artifactId: artifactName,
      version: "targets.version",
      executionId: usedBy({ action: ["guideline_results"] }, "targets.execution"),
    },
    sapRequests: {
      "`validate` or `check_guidelines`": "1",
      "`guideline_results`": "3, or 2 if there is no check; one less if the call names a version",
    },
    handler: async (args, ctx) => {
      const { action, artifactId: id, version, artifactType: type, executionId } = args;
      const artifact = { type, id, version };
      const run = { validate, check_guidelines: checkGuidelines, guideline_results: guidelineResults }[action];
      const { text, structured } = checkResult(action, artifact, await run(ctx.client, artifact, executionId));
      return ctx.ok(text, { structured });
    },
  }),
];
