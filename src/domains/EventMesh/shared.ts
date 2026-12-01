/**
 * src/domains/EventMesh/shared.ts
 *
 * Paths, enums and helpers shared by the EventMesh tool groups.
 */

// ---------------------------------------------------------------------------
// Base Paths & Path Resolution
// ---------------------------------------------------------------------------

export const EM_PATHS = {
  MGMT: "/sap-event-mesh/rest/api/v1",
  MESSAGING: "/messagingrest/v1",
  EVENTS: "/sap-event-mesh/sap/ems/v1",
} as const;

export function resolveEmPath(endpoint: string, defaultBase: string = EM_PATHS.MGMT): string {
  if (
    endpoint.startsWith("http://") ||
    endpoint.startsWith("https://") ||
    endpoint.startsWith("/sap-event-mesh/") ||
    endpoint.startsWith("/messagingrest/")
  ) {
    return endpoint;
  }
  return `${defaultBase}/${endpoint.replace(/^\/+/, "")}`;
}

// ---------------------------------------------------------------------------
// Webhook endpoint allowlist (SAP_EM_WEBHOOK_ALLOWED_HOSTS)
// ---------------------------------------------------------------------------

/**
 * Returns a rejection reason when an allowlist is configured and the webhook
 * endpoint is not https or its host is not listed (`*.example.com` matches
 * subdomains). Without an allowlist every endpoint is accepted (unchanged).
 */
export function checkWebhookEndpoint(endpoint: string, allowedHosts: readonly string[]): string | undefined {
  if (allowedHosts.length === 0) return undefined;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return "webhookUrl is not a valid URL";
  }
  if (url.protocol !== "https:") return "webhookUrl must use https:// when SAP_EM_WEBHOOK_ALLOWED_HOSTS is set";
  const host = url.hostname.toLowerCase();
  const allowed = allowedHosts.some((entry) => {
    const e = entry.toLowerCase();
    return e.startsWith("*.") ? host.endsWith(e.slice(1)) && host.length > e.length - 1 : host === e;
  });
  return allowed ? undefined : `webhook host "${host}" is not in SAP_EM_WEBHOOK_ALLOWED_HOSTS`;
}
