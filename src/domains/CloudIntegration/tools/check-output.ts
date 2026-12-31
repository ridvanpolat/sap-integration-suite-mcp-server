/**
 * src/domains/CloudIntegration/tools/check-output.ts
 *
 * The result of sap_cpi_check_artifact, as text and as `structuredContent` (docs/adr/0016 and 0024).
 */

import { z } from "zod";
import {
  itemSchema,
  sapCode,
  sapTaskId,
  timeSchema,
  toolOutputSchema,
  untrustedSchema,
  untrustedTexts,
  type DataFor,
} from "../../../core/results.js";
import type { SavedArtifact } from "./artifact-files.js";
import { compact, iso } from "./diagnostics-support.js";
import {
  CHECKED,
  countsOf,
  FINDINGS,
  SEVERITIES,
  type Finding,
  type Guideline,
  type GuidelineCheck,
} from "./guidelines.js";

export const ACTIONS = ["validate", "check_guidelines", "guideline_results"] as const;
const OUTCOMES = ["passed", "failed", "unknown", "started", "not_activated", "found", "not_found"] as const;

/** Guidelines that a result names. SAP has about 60. */
const MAX_NAMED = 100;

const countSchema = () => z.object({ total: z.int(), high: z.int(), medium: z.int(), low: z.int(), other: z.int() });

const checkSchema = itemSchema(
  z.object({
    action: z.enum(ACTIONS),
    artifact_type: z.enum(CHECKED),
    outcome: z
      .enum(OUTCOMES)
      .describe(
        "validate: passed or failed, or unknown when SAP's text says neither clearly. check_guidelines: started, or unknown when SAP's answer has other words than an ID, or not_activated when no guideline is active on the tenant. guideline_results: found or not_found",
      ),
    status: z.string().optional().describe("Of the guideline check, in SAP's word, e.g. FAIL"),
    checked_at: timeSchema().optional().describe("When the guidelines were checked"),
    execution_id: z.string().optional().describe("Of the guideline check, for guideline_results"),
    counts: z
      .object({
        not_met: countSchema(),
        unknown: countSchema().describe("What SAP says about them isn't clear"),
        skipped: countSchema().describe("Not met, and a person has accepted that"),
        met: countSchema(),
        not_applicable: countSchema(),
      })
      .optional()
      .describe("How many guidelines, by SAP's severity"),
    guidelines: z
      .array(
        z.object({
          finding: z.enum(FINDINGS),
          severity: z.enum(SEVERITIES),
          guideline_id: z.string().optional(),
          untrusted: untrustedSchema("name", "category", "expected", "actual", "components", "skip_reason"),
        }),
      )
      .optional()
      .describe("Those that aren't met, aren't clear or are skipped, the most severe first"),
    notes: z.array(z.string()).optional(),
    untrusted: untrustedSchema("artifact_id", "version", "checked_version", "answer"),
  }),
  {},
);

export const checkOutput = toolOutputSchema(checkSchema);

/** What came out of a check. */
export interface CheckResult {
  readonly outcome: (typeof OUTCOMES)[number];
  /** SAP's words. */
  readonly answer?: string | undefined;
  readonly check?: GuidelineCheck | undefined;
  readonly guidelines?: readonly Guideline[] | undefined;
  readonly notes?: readonly string[] | undefined;
}

const NEEDS_NAME: ReadonlySet<Finding> = new Set(["not_met", "unknown", "skipped"]);
const NO_GUIDELINE = "SAP names no guideline for this check, so nobody can tell from here what it has found.";

export function checkResult(
  action: (typeof ACTIONS)[number],
  { type, id, version }: SavedArtifact & { readonly type: (typeof CHECKED)[number] },
  { outcome, answer, check, guidelines, notes: found = [] }: CheckResult,
) {
  const open = guidelines?.filter(({ finding }) => NEEDS_NAME.has(finding)) ?? [];
  const named = open.slice(0, MAX_NAMED);
  const counts = guidelines && guidelines.length > 0 ? countsOf(guidelines) : undefined;
  const all = [
    ...found,
    ...(guidelines && !counts ? [NO_GUIDELINE] : []),
    ...(open.length > named.length ? [`${open.length} guidelines need a look. The first ${MAX_NAMED} are named.`] : []),
  ];
  const notes = all.length > 0 ? all : undefined;
  const checkedAt = iso(check?.checkedAt);
  const text = compact({
    action,
    artifactType: type,
    artifactId: id,
    version,
    outcome,
    status: check?.status,
    checkedAt,
    executionId: check?.id,
    checkedVersion: check?.version,
    counts: counts && {
      notMet: counts.not_met,
      unknown: counts.unknown,
      skipped: counts.skipped,
      met: counts.met,
      notApplicable: counts.not_applicable,
    },
    guidelines: counts && named.map((guideline) => compact({ ...guideline })),
    notes,
    answer,
  });
  const structured: DataFor<typeof checkSchema> = {
    item: {
      action,
      artifact_type: type,
      outcome,
      status: sapCode(check?.status),
      checked_at: checkedAt,
      execution_id: sapTaskId(check?.id),
      counts,
      guidelines:
        counts &&
        named.map(({ finding, severity, id: guidelineId, skipReason, ...texts }) => ({
          finding,
          severity,
          guideline_id: sapCode(guidelineId),
          untrusted: untrustedTexts({ ...texts, skip_reason: skipReason }),
        })),
      notes,
      untrusted: untrustedTexts({ artifact_id: id, version, checked_version: check?.version, answer }),
    },
  };
  return { text, structured };
}
