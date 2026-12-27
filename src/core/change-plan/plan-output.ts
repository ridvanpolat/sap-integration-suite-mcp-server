/**
 * src/core/change-plan/plan-output.ts
 *
 * The result of sap_plan_change (docs/adr/0021, section 1). It is made to be shown to the person who
 * decides, by a program that can tell this server's words from those of others (docs/adr/0016).
 */

import { z } from "zod";
import type { AccessLevel } from "../access.js";
import { itemSchema, timeSchema, toolOutputSchema, type DataFor } from "../results.js";
import type { ForPeople, Observation, ShownCall } from "./plan.js";

export const CHANGE_PLAN = "change-plan/v1";

const planSchema = itemSchema(
  z.object({
    schema: z.literal(CHANGE_PLAN),
    tool: z.string(),
    action: z.string().optional(),
    access: z.enum(["write", "destructive"]),
    service: z.string().describe("The service of SAP Integration Suite that would change"),
    digest: z
      .string()
      .describe(
        "What an approval is for: SHA-256 of this change, a dot, and SHA-256 of `state`. The second part differs once SAP has changed",
      ),
    state: z
      .object({
        checked: z.boolean().describe("False when SAP offers no read for what the change does"),
        reason: z.string().optional().describe("Why it isn't checked, or what of it isn't"),
        object: z
          .string()
          .optional()
          .describe("What `exists` and `untrusted` are about, if it isn't the object that the change makes or changes"),
        exists: z.boolean().optional().describe("The object is there. One that would be created isn't yet"),
        content_hash: z.string().optional().describe("content-hash/v1 of the saved artifact"),
        deployed_at: timeSchema().optional(),
        untrusted: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("The object as SAP returns it, without links, counters and runtime status"),
      })
      .describe("What the change meets now"),
    impact: z
      .object({
        inbound_endpoints: z.int().optional(),
        messages_24h: z.int().optional().describe("Messages that the integration flow processed in the last 24 hours"),
        messages: z.int().optional().describe("Messages in the queue"),
        target_messages: z.int().optional().describe("Messages in the queue that would get the messages"),
        size_bytes: z.int().optional().describe("Size of the queue"),
        status: z.string().optional().describe("Status of the object at runtime, in SAP's word"),
      })
      .describe("What the change would touch. It changes all the time, so the digest doesn't cover it"),
    guidelines: z
      .object({
        status: z.string().optional().describe("In SAP's word, e.g. FAIL"),
        checked_at: timeSchema().optional(),
      })
      .optional()
      .describe(
        "The latest check of SAP's design guidelines for the version that gets deployed. The digest doesn't cover it, and the artifact can have changed since then",
      ),
    notes: z.array(z.string()).optional(),
    untrusted: z.object({
      arguments: z
        .record(z.string(), z.unknown())
        .describe("Those that the change uses, as the tool would get them, with defaults"),
      request: z
        .object({
          method: z.string(),
          path: z.string(),
          query: z.record(z.string(), z.unknown()).optional(),
          headers: z.record(z.string(), z.unknown()).optional(),
          body: z.unknown().optional(),
        })
        .describe("The first request with which the tool would change something, with all that it adds by itself"),
      difference: z
        .string()
        .optional()
        .describe(
          "What the change does to the text of a file, line by line as `diff -u` shows it. In the lines that go, secrets are masked. The new text is as it was sent, with characters that nobody sees spelled out",
        ),
      not_deployed_yet: z
        .array(z.object({ change: z.enum(["added", "removed", "changed"]), path: z.string() }))
        .optional()
        .describe(
          "The files that differ between what gets deployed and the saved version with the number of the one that runs, the first 100. A flow can be deployed without a new version, so this can miss something. Left out if none differs or nobody can tell, and then `notes` say so",
        ),
      unknown_arguments: z
        .array(z.string())
        .optional()
        .describe("Sent, but the tool doesn't have them and would drop them"),
    }),
  }),
  {},
);

export const planOutput = toolOutputSchema(planSchema);

export type PlanData = DataFor<typeof planSchema>;

export interface PlannedChange {
  readonly tool: string;
  readonly action: string | undefined;
  readonly access: Exclude<AccessLevel, "read">;
  readonly service: string;
  readonly digest: string;
  readonly shown: ShownCall;
  readonly unknownArguments: readonly string[];
  readonly observation: Observation;
  readonly forPeople: ForPeople;
}

const MASKED_ARGUMENTS =
  "Secrets in the arguments are masked. The digest covers their real values, so a short one can be guessed from it: keep the plan confidential.";
const MASKED_REQUEST = "Secrets in the request are masked.";
const MASKED_STATE =
  "Secrets in the state are masked and the digest doesn't cover them, so nobody notices if they change.";

/** The question to a person has fewer. */
const MAX_FILES = 100;

export function planData(plan: PlannedChange): PlanData {
  const { observation, unknownArguments } = plan;
  const { impact, details, notes: unknown } = plan.forPeople;
  const { difference, not_deployed_yet: files, guidelines } = details;
  const { args, ignored, request, masked, secret } = plan.shown;
  const notes = [
    ...(observation.note ? [observation.note] : []),
    ...(ignored.length > 0 ? [`This action doesn't use these arguments: ${ignored.join(", ")}.`] : []),
    ...(secret ? [MASKED_ARGUMENTS] : masked ? [MASKED_REQUEST] : []),
    ...(observation.masked ? [MASKED_STATE] : []),
    ...unknown,
    ...(files && files.length > MAX_FILES ? [`${files.length} files differ. The first ${MAX_FILES} are named.`] : []),
  ];
  return {
    item: {
      schema: CHANGE_PLAN,
      tool: plan.tool,
      ...(plan.action !== undefined && { action: plan.action }),
      access: plan.access,
      service: plan.service,
      digest: plan.digest,
      state: observation.state,
      impact,
      ...(guidelines && { guidelines }),
      ...(notes.length > 0 && { notes }),
      untrusted: {
        arguments: { ...args },
        request: { ...request },
        ...(difference !== undefined && { difference }),
        ...(files && { not_deployed_yet: files.slice(0, MAX_FILES).map((file) => ({ ...file })) }),
        ...(unknownArguments.length > 0 && { unknown_arguments: [...unknownArguments] }),
      },
    },
  };
}
