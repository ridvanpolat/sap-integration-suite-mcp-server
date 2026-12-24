/**
 * scripts/verify/report.ts
 *
 * Writes the outcome of a verification run as Markdown (docs/compatibility.md).
 */

import type { CheckItem, CheckReport } from "../../src/check.js";
import { escapeTableCell } from "../markdown.js";
import type { CallResult } from "./calls.js";
import type { Answer } from "./questions.js";
import { countOf } from "./recorder.js";

export interface ServiceRun {
  readonly name: string;
  /** Where the tenant runs, as far as its address shows it. */
  readonly platform: string;
  /** Why nothing was called: the service gave no usable answer to the self-check. */
  readonly failure?: string;
  readonly results: readonly CallResult[];
  readonly mediaTypes: readonly string[];
  readonly answers: readonly Answer[];
}

export interface Run {
  readonly version: string;
  readonly date: string;
  readonly check: CheckReport;
  readonly services: readonly ServiceRun[];
  readonly notConfigured: readonly string[];
  /** Calls with a token of the identity provider; undefined when the settings name no client. */
  readonly signIn?: readonly string[];
}

const HEAD = `# Compatibility

What the read actions of this server did on a real tenant. Written by
[scripts/verify-tenant.ts](../scripts/verify-tenant.ts); don't edit it by hand. It runs no write and no
destructive action, and it never writes a value of the tenant: only outcomes, error codes, times and the
names of fields that SAP or this server publishes. Other names are only counted.

Outcomes: \`ok\`; \`ok, empty\` when SAP had nothing to list; an error code of
[the operations runbook](operations.md) in brackets, \`[NOT_AVAILABLE]\` without an HTTP status when the
server knows that SAP has no such request and sends nothing; \`no example on this tenant\` when a call needs
the key of something that the tenant doesn't have. A call that finds nothing is repeated with up to nine
other entries, so there can be more than one HTTP status.
`;

function fieldsOf({ shape }: CallResult): string {
  if (!shape || shape.kind === "nothing") return "";
  const names = shape.fields.map((name) => `\`${name}\``);
  if (shape.others > 0) names.push(`${shape.others} other${shape.others > 1 ? "s" : ""}`);
  return names.length > 0 ? `${shape.kind}: ${names.join(", ")}` : shape.kind;
}

function row(result: CallResult): string {
  const { tool, choice, outcome, statuses, ms } = result;
  const time = ms === undefined ? "" : `${(ms / 1000).toFixed(1)} s`;
  const cells = [`\`${tool}\``, choice, outcome, countOf(statuses ?? []), time, fieldsOf(result)];
  return `| ${cells.map(escapeTableCell).join(" | ")} |`;
}

const names = (items: readonly CheckItem[], service: string) =>
  [...new Set(items.filter((item) => item.service === service).map((item) => item.permission ?? item.opens ?? ""))]
    .filter(Boolean)
    .map((name) => `\`${name}\``)
    .join(", ") || "none";

function serviceSection(service: ServiceRun, check: CheckReport): string[] {
  const { name, platform, failure, results, mediaTypes, answers } = service;
  const head = [`## ${name}`, "", `- Platform: ${platform}`];
  if (failure) return [...head, `- Nothing was called. ${failure}`, ""];
  return [
    ...head,
    `- Calls: ${countOf(
      results.map(({ outcome }) => outcome),
      "; ",
    )}`,
    `- \`--check\`: works with ${names(check.works, name)}; missing ${names(check.missingRoles, name)}; not on this tenant ${names(check.notOnTenant, name)}; failed ${names(check.failed, name)}`,
    `- Media types of the answers: ${mediaTypes.map((type) => `\`${type}\``).join(", ") || "no answer"}`,
    "",
    "| Tool | Call | Outcome | HTTP status | Time | Result |",
    "|---|---|---|---|---|---|",
    ...results.map(row),
    "",
    ...answers.flatMap(({ question, facts }) => [`### ${question}`, "", ...facts.map((fact) => `- ${fact}`), ""]),
  ];
}

export function reportOf(run: Run): string {
  return [
    HEAD,
    `- Date: ${run.date}`,
    `- Server version: ${run.version}`,
    `- Services: ${run.services.map(({ name, platform }) => `${name} (${platform})`).join(", ")}`,
    `- Not configured, so not run: ${run.notConfigured.join(", ") || "none"}`,
    "",
    ...(run.signIn
      ? ["## Sign-in with a token of the identity provider", "", ...run.signIn.map((f) => `- ${f}`), ""]
      : []),
    ...run.services.flatMap((service) => serviceSection(service, run.check)),
  ]
    .join("\n")
    .trimEnd()
    .concat("\n");
}
