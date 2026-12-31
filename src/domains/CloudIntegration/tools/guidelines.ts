/**
 * src/domains/CloudIntegration/tools/guidelines.ts
 *
 * What SAP's design guidelines say about an artifact (docs/adr/0024). The result of a check stays with the artifact. SAP
 * documents its fields, and for most of them not the values, so what isn't clearly one thing or the other is `unknown`.
 * Reads specs/CloudIntegration/IntegrationContent.yaml.
 */

import { unwrapODataResponse, type SapClient } from "../../../core/apiClient.js";
import { maskCode } from "../../../core/code-secrets.js";
import { odataKey } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { maskCredentials, truncateText } from "../../../core/redaction.js";
import { epochMs } from "./diagnostics-support.js";
import type { Row } from "./flow-endpoints.js";

const RESULTS = "DesignGuidelineExecutionResults";

/** Kinds of artifacts that SAP has guidelines for. */
export const CHECKED = ["integration_flow", "script_collection"] as const;

/** No rule finds a part of a secret, so more is masked than is shown. */
const MARGIN = 10_000;

/** A text of SAP. It can have names and values that people have chosen, and quote a line of a script. */
export const sapText = (value: unknown, max = 2_000): string | undefined =>
  typeof value === "string" && value !== ""
    ? truncateText(maskCredentials(maskCode(value.slice(0, max + MARGIN)).text), max)
    : undefined;

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** One check of an artifact, without its findings. */
export interface GuidelineCheck {
  readonly id?: string | undefined;
  /** SAP's word for the result, such as FAIL. */
  readonly status?: string | undefined;
  readonly checkedAt?: number | undefined;
  /** The number of the version that was checked. */
  readonly version?: string | undefined;
}

export const asText = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);

/** The checks whose result SAP has kept, the latest first. */
export async function guidelineChecks(client: SapClient, saved: string): Promise<GuidelineCheck[]> {
  const { items } = await readCollection<unknown>(client, `${saved}/${RESULTS}`);
  return items
    .filter(isRow)
    .map((row) => ({
      id: asText(row["ExecutionId"]),
      status: asText(row["ExecutionStatus"]),
      checkedAt: epochMs(row["ExecutionTime"]),
      version: asText(row["ArtifactVersion"]),
    }))
    .sort((a, b) => (b.checkedAt ?? 0) - (a.checkedAt ?? 0));
}

/** The latest check of a version, of which SAP says the number only. The artifact can have changed since. */
export const latestOf = (checks: readonly GuidelineCheck[], version: unknown): GuidelineCheck | undefined =>
  checks.find((check) => check.version !== undefined && check.version === version);

// ---------------------------------------------------------------------------
// Findings
// ---------------------------------------------------------------------------

export const FINDINGS = ["not_met", "unknown", "skipped", "met", "not_applicable"] as const;
export type Finding = (typeof FINDINGS)[number];

export const SEVERITIES = ["high", "medium", "low", "other"] as const;
export type Severity = (typeof SEVERITIES)[number];

/** What the check says about one guideline. */
export interface Guideline {
  readonly id?: string | undefined;
  readonly finding: Finding;
  readonly severity: Severity;
  readonly name?: string | undefined;
  readonly category?: string | undefined;
  readonly expected?: string | undefined;
  readonly actual?: string | undefined;
  /** The steps that break it. */
  readonly components?: string | undefined;
  /** Why somebody has skipped it. Who that was stays with SAP. */
  readonly skipReason?: string | undefined;
}

/** SAP writes them with capitals, spaces and hyphens. */
const letters = (value: unknown) =>
  String(value)
    .toLowerCase()
    .replace(/[^a-z]/g, "");

const COMPLIANCE: ReadonlyMap<string, Finding> = new Map([
  ["compliant", "met"],
  ["noncompliant", "not_met"],
  ["notcompliant", "not_met"],
  ["notapplicable", "not_applicable"],
]);

function findingOf(row: Row): Finding {
  const found =
    COMPLIANCE.get(letters(row["Compliance"])) ??
    (letters(row["Applicability"]) === "notapplicable" ? "not_applicable" : "unknown");
  const isSkipped = letters(row["IsGuidelineSkipped"]) === "true";
  // Only a guideline that isn't met can be skipped.
  return isSkipped && found !== "met" && found !== "not_applicable" ? "skipped" : found;
}

const severityOf = (row: Row): Severity => {
  const word = letters(row["Severity"]);
  return SEVERITIES.find((severity) => severity === word) ?? "other";
};

const guidelineOf = (row: Row): Guideline => ({
  id: asText(row["GuidelineId"]),
  finding: findingOf(row),
  severity: severityOf(row),
  name: sapText(row["GuidelineName"]),
  category: sapText(row["Category"]),
  expected: sapText(row["ExpectedKPI"]),
  actual: sapText(row["ActualKPI"]),
  components: sapText(row["ViolatedComponents"]),
  skipReason: sapText(row["SkipReason"]),
});

/** SAP's schema has the guidelines inside the check, and its example has nothing but them. */
function guidelineRows(data: unknown): Row[] {
  if (Array.isArray(data)) return data.flatMap(guidelineRows);
  if (!isRow(data)) return [];
  if (["GuidelineId", "GuidelineName", "Compliance"].some((field) => field in data)) return [data];
  const inside = data["DesignGuidelines"];
  return guidelineRows(isRow(inside) ? inside["results"] : inside);
}

/** First what isn't met, and within that what matters most. */
const order = ({ finding, severity }: Guideline) =>
  FINDINGS.indexOf(finding) * SEVERITIES.length + SEVERITIES.indexOf(severity);

/** The guidelines of one check, as SAP returns them. */
export async function readGuidelines(client: SapClient, saved: string, id: string): Promise<Row[]> {
  const { data } = await client.request<unknown>({
    method: "GET",
    path: `${saved}/${RESULTS}${odataKey(id)}`,
    query: { $expand: "DesignGuidelines" },
    skipUnwrap: true,
  });
  const { data: found } = unwrapODataResponse<unknown>(data, Number.MAX_SAFE_INTEGER);
  return guidelineRows(found);
}

export async function guidelinesOf(client: SapClient, saved: string, id: string): Promise<Guideline[]> {
  const rows = await readGuidelines(client, saved, id);
  return rows.map(guidelineOf).sort((a, b) => order(a) - order(b));
}

export type Counts = Readonly<Record<Finding, Readonly<Record<Severity | "total", number>>>>;

export function countsOf(guidelines: readonly Guideline[]): Counts {
  const count = (finding: Finding) => {
    const own = guidelines.filter((guideline) => guideline.finding === finding);
    const bySeverity = SEVERITIES.map((severity) => [severity, own.filter((one) => one.severity === severity).length]);
    return { total: own.length, ...Object.fromEntries(bySeverity) } as Counts[Finding];
  };
  return Object.fromEntries(FINDINGS.map((finding) => [finding, count(finding)])) as unknown as Counts;
}
