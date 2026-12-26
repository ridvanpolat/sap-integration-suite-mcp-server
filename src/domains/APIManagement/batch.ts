/**
 * src/domains/APIManagement/batch.ts
 *
 * One change sent through SAP's `/$batch`. SAP publishes no direct update of an API product, only
 * an update inside a batch (specs/APIManagement/APIPortal_Product_CF.yaml, docs/adr/0015).
 */

import { randomUUID } from "node:crypto";
import { SapApiError, type SapClient } from "../../core/apiClient.js";
import { APIM_PATHS } from "./shared.js";

const CRLF = "\r\n";

/** Multipart body with a single change set, laid out like the example in SAP's definition. */
function batchBody(batch: string, changeSet: string, change: string, payload: unknown): string {
  const json = JSON.stringify(payload);
  return [
    `--${batch}`,
    `Content-Type: multipart/mixed; boundary=${changeSet}`,
    "",
    `--${changeSet}`,
    "Content-Type: application/http",
    "Content-Transfer-Encoding: binary",
    "",
    `${change} HTTP/1.1`,
    "Accept: application/json",
    "MaxDataServiceVersion: 2.0",
    "DataServiceVersion: 2.0",
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(json, "utf8")}`,
    "",
    json,
    `--${changeSet}--`,
    `--${batch}--`,
    "",
  ].join(CRLF);
}

/**
 * Sends `PUT <resource>` as a batch. SAP accepts the batch with 202 also when the change in it
 * fails, so the status inside the answer decides.
 */
export async function putInBatch(client: SapClient, resource: string, payload: unknown): Promise<void> {
  const [batch, changeSet] = [`batch_${randomUUID()}`, `changeset_${randomUUID()}`];
  const path = `${APIM_PATHS.MGMT}/${resource}`;
  const res = await client.request<unknown>({
    method: "POST",
    path: `${APIM_PATHS.MGMT}/$batch`,
    body: batchBody(batch, changeSet, `PUT ${resource}`, payload),
    headers: { "Content-Type": `multipart/mixed; boundary=${batch}`, Accept: "multipart/mixed" },
    skipUnwrap: true,
    carries: { method: "PUT", path, body: payload },
  });
  const text = typeof res.data === "string" ? res.data : "";
  const answers = [...text.matchAll(/^HTTP\/1\.\d (?<status>\d{3}) ?(?<reason>.*?)\r?$/gm)];
  const failed = answers.find((answer) => Number(answer.groups?.["status"]) >= 400);
  if (answers.length > 0 && !failed) return;
  const request = { url: path, method: "PUT" };
  if (!failed) {
    throw new SapApiError({
      ...request,
      message: "SAP's batch answer holds no result for the change",
      status: res.status,
      statusText: res.statusText,
      code: "UPSTREAM_INVALID_RESPONSE",
    });
  }
  throw new SapApiError({
    ...request,
    message: "SAP refused the change inside the batch",
    status: Number(failed.groups?.["status"]),
    statusText: failed.groups?.["reason"] ?? "",
    responseBody: text.slice(failed.index),
  });
}
