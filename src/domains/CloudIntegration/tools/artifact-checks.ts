/**
 * src/domains/CloudIntegration/tools/artifact-checks.ts
 *
 * sap_cpi_check_artifact: whether SAP can build an integration flow, and what its design guidelines say about an
 * artifact (docs/adr/0024). None of the actions changes the artifact.
 */

import { z } from "zod";
import { usedBy } from "../../../core/agent-audit/identifiers.js";
import type { SapClient } from "../../../core/apiClient.js";
import { SapApiError, ToolInputError } from "../../../core/errors.js";
import { odataString } from "../../../core/odata.js";
import { idIn } from "../../../core/results.js";
import { defineTool } from "../../../core/tools.js";
import { areOtherVersions, artifactName, artifactPath, type SavedArtifact } from "./artifact-files.js";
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

/** An opening tag of XML with a text after it. */
const NAMED_TEXT = /<([\w:.-]{1,100})(?:\s[^<>]{0,200})?>(?=\s*[^\s<])/g;

/** Its lines that have a text. Of an object, each field is one, with its name, and so is each element of XML. */
function linesOf(data: unknown, name = ""): string[] {
  if (typeof data === "object" && data !== null) {
    return Object.entries(data).flatMap(([field, value]) => linesOf(value, Array.isArray(data) ? name : field));
  }
  const lines = wordsOf(data)
    .replace(NAMED_TEXT, "\n$1: ")
    .split(/\r?\n|<[^<>]{1,200}>/)
    .filter((line) => line.trim() !== "");
  return name === "" ? lines : lines.map((line) => `${name}: ${line}`);
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const MAX_ANSWER = 10_000;
const UNCLEAR = "SAP's answer doesn't say clearly whether the check has passed. Read it.";

/** SAP documents "Check execution result: Passed or Failed" and error details after it, and gives no example. */
const RESULT = /check execution result\s*:\s*/i;
const FAILED = new RegExp(`${RESULT.source}["']?fail`, "i");
/** Nothing may follow on the line, such as "with errors". */
const PASSED = new RegExp(`${RESULT.source}["']?passed["'.!]{0,3}\\s*$`, "i");
/** What a check that has passed has no reason to speak of, also in the name of a field. */
const DOUBT = /error|fail|exception|invalid|abort|cancel|\bnot\b|\bfalse\b/i;

/** `passed` only if SAP says exactly that, each time it names a result, and nothing against it. */
function outcomeOf(lines: readonly string[]): "passed" | "failed" | "unknown" {
  if (lines.some((line) => FAILED.test(line))) return "failed";
  const results = lines.filter((line) => RESULT.test(line));
  const isClear = results.length > 0 && results.every((line) => PASSED.test(line));
  return isClear && !lines.some((line) => DOUBT.test(line)) ? "passed" : "unknown";
}

async function validate(client: SapClient, artifact: CheckedArtifact): Promise<CheckResult> {
  if (artifact.type !== "integration_flow") {
    throw new ToolInputError(
      "SAP validates integration flows only. check_guidelines works for script collections too.",
    );
  }
  const query = versionQuery(artifact);
  const { data } = await client.request<unknown>({ method: "POST", path: VALIDATE, query, responseType: "text" });
  const outcome = outcomeOf(linesOf(data));
  return { outcome, answer: sapText(wordsOf(data), MAX_ANSWER), ...(outcome === "unknown" && { notes: [UNCLEAR] }) };
}

// ---------------------------------------------------------------------------
// Design guidelines
// ---------------------------------------------------------------------------

const STARTED = "SAP has accepted the check and doesn't say how long it takes.";
const BY_ID = `${STARTED} guideline_results with this executionId has the result.`;
const BY_TIME = `${STARTED} guideline_results has the result; its time of the check tells whether it is this one.`;
const NOT_ACTIVATED =
  "No design guideline is active on this tenant, so there is nothing to check against. An administrator activates them in the settings of Integration Suite.";
const NO_CHECK = "SAP has no result of a guideline check for this artifact. check_guidelines starts one.";
const NO_SUCH_CHECK =
  "SAP has no result with this executionId for this artifact, or none yet. Without it you get the latest one.";
const OTHER_VERSION =
  "This check was of another version than the one that the call names; checkedVersion has its number.";

/** SAP answers with status 500 then, which is no failure of the service. */
const isNotActivated = (error: unknown) =>
  error instanceof SapApiError && error.status === 500 && /\bno design guidelines are activated\b/i.test(error.message);

async function checkGuidelines(client: SapClient, artifact: CheckedArtifact): Promise<CheckResult> {
  try {
    const { data } = await client.request<unknown>({
      method: "POST",
      path: CHECK_GUIDELINES[artifact.type],
      query: versionQuery(artifact),
      responseType: "text",
      isAnswer: isNotActivated,
    });
    const id = idIn(data, "ExecutionId");
    return { outcome: "started", check: { id }, notes: [id ? BY_ID : BY_TIME], answer: sapText(wordsOf(data)) };
  } catch (error) {
    if (!isNotActivated(error)) throw error;
    return { outcome: "not_activated", notes: [NOT_ACTIVATED] };
  }
}

async function guidelineResults(client: SapClient, artifact: CheckedArtifact, wanted?: string): Promise<CheckResult> {
  const saved = artifactPath(artifact);
  const checks = await guidelineChecks(client, saved);
  const check = checks.find(({ id }) => id !== undefined && (wanted === undefined || id === wanted));
  if (check?.id === undefined) {
    return { outcome: "not_found", notes: [wanted === undefined ? NO_CHECK : NO_SUCH_CHECK] };
  }
  const notes = areOtherVersions(artifact.version, check.version) ? [OTHER_VERSION] : undefined;
  return { outcome: "found", check, guidelines: await guidelinesOf(client, saved, check.id), notes };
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
    sapRequests: { "`validate` or `check_guidelines`": "1", "`guideline_results`": "2, or 1 if there is no check" },
    handler: async (args, ctx) => {
      const { action, artifactId: id, version, artifactType: type, executionId } = args;
      const artifact = { type, id, version };
      const run = { validate, check_guidelines: checkGuidelines, guideline_results: guidelineResults }[action];
      const { text, structured } = checkResult(action, artifact, await run(ctx.client, artifact, executionId));
      return ctx.ok(text, { structured });
    },
  }),
];
