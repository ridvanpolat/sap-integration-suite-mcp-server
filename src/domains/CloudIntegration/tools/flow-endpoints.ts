/**
 * src/domains/CloudIntegration/tools/flow-endpoints.ts
 *
 * The addresses at which a deployed integration flow receives messages. SAP publishes them as
 * ServiceEndpoints (specs/CloudIntegration/IntegrationContent.yaml), one for each sender channel with HTTP.
 */

import type { SapClient } from "../../../core/apiClient.js";
import { odataEq } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { maskCredentials } from "../../../core/redaction.js";
import { compact } from "./diagnostics-support.js";

export type Row = Readonly<Record<string, unknown>>;

const MAX_URL = 2_000;

export const rowsOf = (items: readonly unknown[]): Row[] =>
  items.filter((item): item is Row => typeof item === "object" && item !== null);

export async function endpointsOf(client: SapClient, id: string) {
  const { items } = await readCollection<unknown>(client, "/api/v1/ServiceEndpoints", {
    $filter: odataEq("Name", id),
    $expand: "EntryPoints",
  });
  return rowsOf(items).flatMap(({ Protocol: protocol, Title: title, EntryPoints: expanded }) => {
    const points = (expanded as { results?: unknown } | null | undefined)?.results ?? expanded;
    const urls = rowsOf(Array.isArray(points) ? points : []).flatMap(({ Url: url }) =>
      typeof url === "string" && url ? [maskCredentials(url.slice(0, MAX_URL))] : [],
    );
    return (urls.length > 0 ? urls : [undefined]).map((url) => compact({ protocol, title, url }));
  });
}
