/**
 * src/domains/CloudIntegration/tools/custom-headers.ts
 *
 * The custom header properties of messages, which an integration flow writes into the log with a script. SAP has them
 * for one message at a time: its definition offers `$expand` for a single message, and a tenant on Cloud Foundry
 * answered 501 to a list with it. So each message takes a request of its own.
 *
 *   specs/CloudIntegration/MessageProcessingLogs.yaml
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/get-custom-header-properties-b90b0b5.md
 */

import type { SapClient } from "../../../core/apiClient.js";
import { odataKey } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { MPL, fewAtOnce, type MplRecord } from "./diagnostics-support.js";
import { fitsHeader, type MessageFilter } from "./message-filter.js";

export type HeaderProperty = { readonly Name?: unknown; readonly Value?: unknown } | null;

/** Those of one message. */
export async function readHeaders(client: SapClient, messageGuid: string): Promise<readonly HeaderProperty[]> {
  return (await readCollection<HeaderProperty>(client, `${MPL}${odataKey(messageGuid)}/CustomHeaderProperties`)).items;
}

/** Messages that a search looks at for the custom header of `messageFilter`. */
const MAX_LOOKED_AT = 50;

/** Those of the first 50 messages that have the custom header of the filter, or all if it names none. */
export async function havingHeader(
  client: SapClient,
  messages: readonly MplRecord[],
  only: MessageFilter | undefined,
): Promise<{ readonly fitting: readonly MplRecord[]; readonly lookedAt: number }> {
  if (!only?.customHeader) return { fitting: messages, lookedAt: messages.length };
  const looked = messages.slice(0, MAX_LOOKED_AT);
  const fits = await fewAtOnce(looked, async ({ MessageGuid: guid }) =>
    Boolean(guid && fitsHeader(await readHeaders(client, guid), only)),
  );
  return { fitting: looked.filter((_, index) => fits[index]), lookedAt: looked.length };
}
