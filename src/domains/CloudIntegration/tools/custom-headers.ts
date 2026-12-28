/**
 * src/domains/CloudIntegration/tools/custom-headers.ts
 *
 * The custom header properties of messages, which an integration flow writes into the log with a script: those that
 * come with a list of messages, and those of a single one. Reads specs/CloudIntegration/MessageProcessingLogs.yaml.
 *
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/use-custom-header-properties-to-search-for-message-processing-logs-d4b5839.md
 */

import type { SapClient } from "../../../core/apiClient.js";
import { odataKey } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { MPL, type MplRecord } from "./diagnostics-support.js";

/** The navigation property of a message, for `$expand` and `$select`. */
export const HEADERS = "CustomHeaderProperties";

export type HeaderProperty = { readonly Name?: unknown; readonly Value?: unknown } | null;

export interface RecordWithHeaders extends MplRecord {
  readonly CustomHeaderProperties?: unknown;
}

/** What came with a message of a list that was asked for with `$expand`; undefined if SAP left it out. */
export function headersWith(record: RecordWithHeaders): readonly HeaderProperty[] | undefined {
  const linked = record.CustomHeaderProperties;
  const properties = (linked as { results?: unknown } | null | undefined)?.results ?? linked;
  return Array.isArray(properties) ? (properties as HeaderProperty[]) : undefined;
}

/** Those of one message, with a request of its own. */
export async function readHeaders(client: SapClient, messageGuid: string): Promise<readonly HeaderProperty[]> {
  return (await readCollection<HeaderProperty>(client, `${MPL}${odataKey(messageGuid)}/${HEADERS}`)).items;
}
