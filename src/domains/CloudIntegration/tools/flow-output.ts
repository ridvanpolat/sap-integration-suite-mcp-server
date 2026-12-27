/**
 * src/domains/CloudIntegration/tools/flow-output.ts
 *
 * The structured form of sap_cpi_describe_integration_flow (docs/adr/0016). Whoever builds a flow chooses
 * its names, addresses and parameters, so all of them stand in `untrusted`.
 */

import { z } from "zod";
import { CONTENT_HASH } from "../../../core/content-hash.js";
import {
  itemSchema,
  sapCode,
  timeSchema,
  toolOutputSchema,
  untrustedSchema,
  untrustedTexts,
  type DataFor,
} from "../../../core/results.js";
import { basisOf, basisSchema } from "./diagnostics-output.js";
import type { Channel, Parameter } from "./flow-content.js";
import { ENDS, STARTS, type ExceptionSubprocess } from "./flow-events.js";
import type { describeBasis } from "./message-basis.js";

const flowSchema = itemSchema(
  z.object({
    deployed: z.boolean().optional().describe("Missing when SAP didn't say"),
    deployment_status: z.string().optional(),
    deployed_at: timeSchema().optional(),
    content_hash: z.string().optional().describe("SHA-256 of the saved version, by the rules of content_hash_format"),
    content_hash_format: z.literal(CONTENT_HASH).optional(),
    started_by: z
      .array(z.enum(STARTS))
      .optional()
      .describe("Start events of the described version. timer: its messages are runs of the flow, not documents"),
    endpoints: z
      .array(z.object({ protocol: z.string().optional(), untrusted: untrustedSchema("title", "url") }))
      .optional()
      .describe("Inbound addresses of the deployed version"),
    channels: z
      .array(
        z.object({
          direction: z.enum(["sender", "receiver"]).optional(),
          untrusted: untrustedSchema(
            "adapter",
            "name",
            "system",
            "address",
            "path",
            "auth_method",
            "credential_alias",
            "key_alias",
            "queue",
          ),
        }),
      )
      .optional(),
    exception_subprocesses: z
      .array(
        z.object({
          process: z.enum(["main", "local"]).describe("The kind of process whose errors it catches"),
          ends_with: z
            .array(z.enum(ENDS))
            .describe(
              "Sets the status of a message that had an error. By SAP's design guidelines, error: FAILED, or RETRY if it tries again; escalation: ESCALATED; normal: COMPLETED, for which other pages of SAP say FAILED",
            ),
          untrusted: untrustedSchema("name", "process_name"),
        }),
      )
      .optional()
      .describe("Empty when the described version has none"),
    parameters: z
      .array(z.object({ masked: z.boolean(), untrusted: untrustedSchema("name", "value", "type") }))
      .optional()
      .describe("Externalized parameters. masked: the value holds or could hold a secret"),
    custom_headers: z
      .array(z.object({ untrusted: untrustedSchema("name") }))
      .optional()
      .describe("Custom header properties of the latest messages"),
    latest_messages: z
      .object({
        read: z.int(),
        with_application_message_id: z.int().describe("Can be found by it, as by a custom header property"),
      })
      .optional()
      .describe("Up to 100 messages of the last seven days"),
    messages_per_day: z.array(z.object({ day: z.string(), messages: z.int() })).optional(),
    untrusted: untrustedSchema("id", "name", "package_id", "saved_version", "deployed_version"),
  }),
  { basis: basisSchema },
);

export const flowOutput = toolOutputSchema(flowSchema);

export interface FlowDescription {
  readonly integrationFlow: string;
  readonly name?: unknown;
  readonly packageId?: unknown;
  readonly savedVersion?: unknown;
  /** `null`: not deployed. Undefined: SAP didn't say. */
  readonly deployment?: { readonly status?: unknown; readonly version?: unknown; readonly deployedOn?: string } | null;
  readonly contentHash?: string;
  readonly startedBy?: ReadonlyArray<(typeof STARTS)[number]>;
  readonly endpoints?: ReadonlyArray<{ readonly protocol?: unknown; readonly title?: unknown; readonly url?: string }>;
  readonly channels?: readonly Channel[];
  readonly exceptionSubprocesses?: readonly ExceptionSubprocess[];
  readonly parameters?: readonly Parameter[];
  readonly customHeaders?: readonly string[];
  readonly latestMessages?: { readonly read: number; readonly withApplicationMessageId: number };
  readonly messagesPerDay?: ReadonlyArray<{ readonly day: string; readonly messages: number }>;
  readonly basis: ReturnType<typeof describeBasis>;
}

export function flow(found: FlowDescription): DataFor<typeof flowSchema> {
  const { deployment, contentHash } = found;
  return {
    item: {
      deployed: deployment === undefined ? undefined : deployment !== null,
      deployment_status: sapCode(deployment?.status),
      deployed_at: deployment?.deployedOn,
      content_hash: contentHash,
      content_hash_format: contentHash ? CONTENT_HASH : undefined,
      started_by: found.startedBy && [...found.startedBy],
      endpoints: found.endpoints?.map(({ protocol, title, url }) => ({
        protocol: sapCode(protocol),
        untrusted: untrustedTexts({ title, url }),
      })),
      channels: found.channels?.map(({ direction, authMethod, credentialAlias, keyAlias, ...texts }) => ({
        direction,
        untrusted: untrustedTexts({
          ...texts,
          auth_method: authMethod,
          credential_alias: credentialAlias,
          key_alias: keyAlias,
        }),
      })),
      exception_subprocesses: found.exceptionSubprocesses?.map(({ name, process, processName, endsWith }) => ({
        process,
        ends_with: [...endsWith],
        untrusted: untrustedTexts({ name, process_name: processName }),
      })),
      parameters: found.parameters?.map(({ masked, name, value, type }) => ({
        masked,
        untrusted: untrustedTexts({ name, value, type }),
      })),
      custom_headers: found.customHeaders?.map((name) => ({ untrusted: untrustedTexts({ name }) })),
      latest_messages: found.latestMessages && {
        read: found.latestMessages.read,
        with_application_message_id: found.latestMessages.withApplicationMessageId,
      },
      messages_per_day: found.messagesPerDay?.map(({ day, messages }) => ({ day, messages })),
      untrusted: untrustedTexts({
        id: found.integrationFlow,
        name: found.name,
        package_id: found.packageId,
        saved_version: found.savedVersion,
        deployed_version: deployment?.version,
      }),
    },
    basis: basisOf(found.basis),
  };
}
