/**
 * src/core/change-plan/plan-output.ts
 *
 * The result of sap_plan_change (docs/adr/0021, section 1). It is made to be shown to the person who
 * decides, by a program that can tell this server's words from those of others (docs/adr/0016).
 */

import { z } from "zod";
import type { AccessLevel } from "../access.js";
import { itemSchema, timeSchema, toolOutputSchema, type DataFor } from "../results.js";
import type { Observation, Shown } from "./plan.js";
import type { Impact } from "./state.js";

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
        exists: z.boolean().optional().describe("The object is there. One that would be created isn't yet"),
        content_hash: z.string().optional().describe("content-hash/v1 of the saved integration flow"),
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
    notes: z.array(z.string()).optional(),
    untrusted: z.object({
      arguments: z.record(z.string(), z.unknown()).describe("As the tool would get them, with defaults"),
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
  readonly args: Shown;
  readonly unknownArguments: readonly string[];
  readonly observation: Observation;
  readonly impact: Impact;
  readonly impactNote?: string;
}

const MASKED_ARGUMENTS =
  "Secrets in the arguments are masked. The digest covers their real values, so a short one can be guessed from it: keep the plan confidential.";
const MASKED_STATE =
  "Secrets in the state are masked and the digest doesn't cover them, so nobody notices if they change.";

export function planData(plan: PlannedChange): PlanData {
  const { observation, args, unknownArguments, impactNote } = plan;
  const notes = [
    ...(args.masked ? [MASKED_ARGUMENTS] : []),
    ...(observation.masked ? [MASKED_STATE] : []),
    ...(observation.ignored.length > 0
      ? [`This action doesn't use these arguments: ${observation.ignored.join(", ")}.`]
      : []),
    ...(impactNote ? [impactNote] : []),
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
      impact: plan.impact,
      ...(notes.length > 0 && { notes }),
      untrusted: {
        arguments: { ...args.value },
        ...(unknownArguments.length > 0 && { unknown_arguments: [...unknownArguments] }),
      },
    },
  };
}
