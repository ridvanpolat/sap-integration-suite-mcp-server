/**
 * src/core/export.ts
 *
 * Read-only export tool (`sap_export_get`) for automated,
 * non-interactive clients.
 *
 * Unlike the semantic domain tools, this tool:
 *   - returns untruncated response bodies (no `maxResults` slicing) together
 *     with an absolute, validated `nextLink` for OData pagination;
 *   - can return binary bodies (e.g. iFlow / script collection ZIPs via
 *     `$value`) as base64 MCP resource blobs;
 *   - is strictly GET-only and confined to the services SAP publishes for each
 *     domain, on the configured host (no traversal, no foreign hosts, no
 *     embedded query strings).
 *
 * It is registered only when `MCP_ENABLE_EXPORT_TOOL=true`, so interactive LLM
 * clients keep the curated semantic tool surface by default.
 */

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { DEFAULT_EXPORT_MAX_BYTES, domainConfig, type EnvConfig } from "../config/env.js";
import { DOMAIN_KEYS, manifestEntry, type DomainKey } from "./domains.js";
import {
  createDomainApiClient,
  createMcpErrorResult,
  type BinaryPayload,
  type Logger,
  type SapApiClient,
} from "./apiClient.js";
import { DEFAULT_TOOL_POLICY, registerTool, type ToolPolicy, type ToolTelemetry } from "./tools.js";
import { isOfMapEntries, redactSensitive } from "./redaction.js";
import { mapOf } from "./schema.js";
import { unwrapODataResponse } from "./http/codec.js";
import { buildRequestUrl, isPublished, locateServices } from "./http/url.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const EXPORT_TOOL_NAME = "sap_export_get";

/** Every domain of the manifest; a call to an unconfigured domain is rejected. */
export const EXPORT_DOMAINS = DOMAIN_KEYS;

export type ExportDomain = DomainKey;

const MAX_PATH_LENGTH = 2048;

/**
 * Entity sets (and navigation properties) whose `$value` is a business payload: message bodies,
 * attachments, traced messages, B2B documents and acknowledgements, stored entries, and log files
 * (trace logs contain message payloads). Reading them needs payload access.
 */
const PAYLOAD_ENTITY_SETS = new Set(
  [
    "MessageStoreEntries",
    "MessageStoreEntryAttachments",
    "MessageProcessingLogAttachments",
    "Attachments",
    "TraceMessages",
    "BusinessDocumentPayloads",
    "FunctionalAcknowledgements",
    "TechnicalAcknowledgements",
    "DataStoreEntries",
    "Variables",
    "MessagingMessages",
    "LogFiles",
    "LogFileArchives",
  ].map((name) => name.toLowerCase()),
);

/** True when a path (or the path of a pagination link) addresses the `$value` of a payload entity. */
export function isPayloadPath(pathOrUrl: string): boolean {
  let pathname = pathOrUrl;
  try {
    if (/^https?:\/\//i.test(pathOrUrl)) pathname = new URL(pathOrUrl).pathname;
  } catch {
    return false;
  }
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length < 2 || decodeSegment(segments[segments.length - 1]).toLowerCase() !== "$value") return false;
  const entity = decodeSegment(segments[segments.length - 2]).split("(")[0] ?? "";
  return PAYLOAD_ENTITY_SETS.has(entity.toLowerCase());
}

function decodeSegment(segment: string | undefined): string {
  try {
    return decodeURIComponent(segment ?? "");
  } catch {
    return segment ?? "";
  }
}

// ---------------------------------------------------------------------------
// Validation helpers (exported for unit testing)
// ---------------------------------------------------------------------------

/** Returns the configured base URL for a domain, if any. */
export function getDomainBaseUrl(domain: ExportDomain, config: EnvConfig): string | undefined {
  return domainConfig(config, manifestEntry(domain)).url;
}

/**
 * Absolute URL of an export path or pagination link, or `undefined` when it leaves the services SAP
 * publishes for the domain (docs/adr/0015). A path may start at the host (`/api/v1/…`) or continue
 * the configured base URL when that names a service (`…/api/v1` + `/MessageProcessingLogs`).
 */
export function publishedExportUrl(domain: ExportDomain, baseUrl: string, target: string): string | undefined {
  const published = locateServices(baseUrl, manifestEntry(domain).services);
  return [published.base, baseUrl]
    .map((from) => buildRequestUrl(from, target))
    .find((url) => isPublished(url, published));
}

/**
 * Validates a path relative to a domain base URL.
 *
 * @returns an error message, or `null` when the path is acceptable.
 */
export function validateExportPath(path: string): string | null {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) {
    return `path must be between 1 and ${MAX_PATH_LENGTH} characters`;
  }
  if (!path.startsWith("/")) {
    return "path must start with '/'";
  }
  if (path.startsWith("//") || path.includes("://")) {
    return "path must not contain a host or URL scheme";
  }
  if (/[?#\\]/.test(path)) {
    return "path must not contain '?', '#' or '\\' (pass query parameters via 'query')";
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f]/.test(path)) {
    return "path must not contain whitespace or control characters (percent-encode key values)";
  }
  for (const segment of path.split("/")) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return "path contains malformed percent-encoding";
    }
    if (decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return "path must not contain '.', '..' or encoded separators";
    }
  }
  return null;
}

/**
 * Validates an absolute pagination link against the domain base URL: same
 * protocol and origin, no credentials or fragment, and confined to the base path.
 *
 * @returns an error message, or `null` when the link is acceptable.
 */
export function validateNextLink(nextLink: string, baseUrl: string): string | null {
  let next: URL;
  let base: URL;
  try {
    next = new URL(nextLink);
  } catch {
    return "nextLink must be an absolute URL";
  }
  try {
    base = new URL(baseUrl);
  } catch {
    return "domain base URL is not a valid URL";
  }
  if (next.protocol !== base.protocol || next.origin !== base.origin) {
    return "nextLink must point at the configured domain host";
  }
  if (next.username || next.password) {
    return "nextLink must not embed credentials";
  }
  if (next.hash) {
    return "nextLink must not contain a fragment";
  }
  const basePath = base.pathname.replace(/\/+$/, "");
  if (basePath && next.pathname !== basePath && !next.pathname.startsWith(`${basePath}/`)) {
    return "nextLink must stay under the domain base path";
  }
  return null;
}

/**
 * Extracts the OData v2 (`d.__next`) or v4 (`@odata.nextLink`) continuation
 * link from a raw body and resolves it against the request URL.
 */
export function extractNextLink(body: unknown, requestUrl: string | undefined): string | undefined {
  if (!body || typeof body !== "object") return undefined;
  const rec = body as Record<string, unknown>;

  let next: unknown;
  const d = rec["d"];
  if (d && typeof d === "object" && !Array.isArray(d)) {
    next = (d as Record<string, unknown>)["__next"];
  }
  if (typeof next !== "string") {
    next = rec["@odata.nextLink"];
  }
  if (typeof next !== "string" || next.length === 0) return undefined;

  try {
    return requestUrl ? new URL(next, requestUrl).toString() : new URL(next).toString();
  } catch {
    return undefined;
  }
}

function resourceUri(domain: ExportDomain, requestUrl: string | undefined, fallbackPath: string): string {
  if (requestUrl) {
    try {
      const url = new URL(requestUrl);
      return `sap-export://${domain}${url.pathname}${url.search}`;
    } catch {
      // fall through to the raw path
    }
  }
  return `sap-export://${domain}${fallbackPath}`;
}

/** Where a call reads, for its audit record: the path alone, because a query can hold search values. */
const auditedPath = (target: string) =>
  ["targets.path", URL.canParse(target) ? new URL(target).pathname : target.replace(/[?#].*$/s, "")] as const;

// ---------------------------------------------------------------------------
// Tool registration
// ---------------------------------------------------------------------------

export interface ExportToolDependencies {
  /** Overrides API client creation (dependency injection for tests). */
  clientFactory?: (domain: ExportDomain) => SapApiClient;
  /** Tool policy (profile, scopes, redaction); defaults to DEFAULT_TOOL_POLICY. */
  policy?: ToolPolicy;
  /** Logs, metrics, audit and lifecycle sinks. */
  telemetry?: ToolTelemetry;
}

/**
 * Registers the read-only `sap_export_get` tool.
 *
 * @param server        - The shared McpServer instance.
 * @param config        - Parsed environment configuration.
 * @param activeDomains - Domain keys with a configured base URL.
 * @param log           - Optional server-safe logger.
 * @param deps          - Optional dependency overrides (tests).
 * @returns false when the deployment's list of tools (MCP_ALLOWED_TOOLS) leaves it out.
 */
export function registerExportTool(
  server: McpServer,
  config: EnvConfig,
  activeDomains: readonly string[],
  log?: Logger,
  deps: ExportToolDependencies = {},
): boolean {
  const ceiling = config.exportTool?.maxBytes ?? DEFAULT_EXPORT_MAX_BYTES;
  const clients = new Map<ExportDomain, SapApiClient>();

  const getClient = (domain: ExportDomain): SapApiClient => {
    const cached = clients.get(domain);
    if (cached) return cached;
    const client = deps.clientFactory ? deps.clientFactory(domain) : createDomainApiClient(domain, config, log);
    clients.set(domain, client);
    return client;
  };

  const policy = deps.policy ?? DEFAULT_TOOL_POLICY;
  const exportShape = {
    domain: z
      .enum(EXPORT_DOMAINS)
      .describe("SAP Integration Suite domain whose configured base URL the request targets"),
    path: z
      .string()
      .optional()
      .describe(
        "Path relative to the domain base URL, e.g. /api/v1/IntegrationDesigntimeArtifacts(Id='Flow_1',Version='active')/$value. Mutually exclusive with nextLink.",
      ),
    nextLink: z
      .string()
      .optional()
      .describe(
        "Absolute pagination link from a previous result's 'nextLink'. Mutually exclusive with path and query.",
      ),
    query: mapOf(z.union([z.string(), z.number(), z.boolean()]))
      .optional()
      .describe("Query parameters such as $filter, $top, $expand or $select"),
    format: z
      .enum(["json", "binary"])
      .default("json")
      .describe("json: full body as text ({status, data, nextLink}); binary: base64 resource blob plus metadata"),
    maxBytes: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Optional response size limit in bytes (capped by SAP_EXPORT_MAX_BYTES)"),
  };

  const resolveClient = (): SapApiClient => {
    throw new Error("export tool resolves clients per domain");
  };
  return registerTool(
    server,
    { resolveClient, policy, domain: "export", telemetry: deps.telemetry },
    {
      name: EXPORT_TOOL_NAME,
      description:
        "Read-only raw GET export for automated pipelines. Returns untruncated JSON bodies with an absolute " +
        "'nextLink' for pagination, or binary bodies (e.g. artifact ZIPs via $value) as base64 resource blobs. " +
        "Paths are relative to the configured domain base URL.",
      access: { level: "read" },
      inputSchema: exportShape,
      identifiers: { path: auditedPath, nextLink: auditedPath },
      serviceOf: (args) => args["domain"],
      handler: async (args, ctx): Promise<CallToolResult> => {
        try {
          if (!activeDomains.includes(args.domain)) {
            return ctx.fail("DOMAIN_NOT_CONFIGURED", `Domain "${args.domain}" is not configured on this MCP server.`);
          }

          const hasPath = typeof args.path === "string" && args.path.length > 0;
          const hasNext = typeof args.nextLink === "string" && args.nextLink.length > 0;
          if (hasPath === hasNext) {
            return ctx.fail("INVALID_REQUEST", "Provide exactly one of 'path' or 'nextLink'.");
          }

          const baseUrl = getDomainBaseUrl(args.domain, config) ?? "";
          let requested: string;
          let query: Record<string, string | number | boolean> | undefined;
          if (hasNext) {
            if (args.query && Object.keys(args.query).length > 0) {
              return ctx.fail("INVALID_REQUEST", "'query' cannot be combined with 'nextLink'.");
            }
            const problem = baseUrl
              ? validateNextLink(args.nextLink as string, baseUrl)
              : "domain base URL is not configured";
            if (problem) {
              return ctx.fail("INVALID_REQUEST", problem);
            }
            requested = args.nextLink as string;
          } else {
            const problem = validateExportPath(args.path as string);
            if (problem) {
              return ctx.fail("INVALID_REQUEST", problem);
            }
            requested = args.path as string;
            query = args.query;
          }
          const target = publishedExportUrl(args.domain, baseUrl, requested);
          if (!target) {
            const roots = locateServices(baseUrl, manifestEntry(args.domain).services).services.map((s) => s.root);
            return ctx.fail(
              "NOT_AVAILABLE",
              `SAP publishes no API at this path. Published services of "${args.domain}": ${roots.join(", ")}.`,
            );
          }

          if (!policy.payloadAccess && isPayloadPath(target)) {
            return ctx.fail(
              "PAYLOAD_ACCESS_DISABLED",
              `This path returns a message or stored payload; payload access is off on this server (MCP_ALLOW_PAYLOAD_ACCESS=true turns it on).`,
            );
          }

          const limit = Math.min(args.maxBytes ?? ceiling, ceiling);
          // Request-scoped view: cancellation, correlation and trace headers, caller in the request log.
          const client = getClient(args.domain).withContext(ctx.request);

          if (args.format === "binary") {
            const res = await client.request<BinaryPayload>({
              method: "GET",
              path: target,
              query,
              skipUnwrap: true,
              responseType: "binary",
              maxResponseBytes: limit,
            });
            const payload = res.data;
            return {
              content: [
                {
                  type: "resource",
                  resource: {
                    uri: resourceUri(args.domain, res.url, target),
                    mimeType: payload.contentType,
                    blob: payload.base64,
                  },
                },
                {
                  type: "text",
                  text: JSON.stringify({
                    status: res.status,
                    contentType: payload.contentType,
                    sizeBytes: payload.sizeBytes,
                    sha256: payload.sha256,
                  }),
                },
              ],
            };
          }

          // The byte limit applies while the body streams, before anything is buffered.
          const res = await client.request({
            method: "GET",
            path: target,
            query,
            skipUnwrap: true,
            maxResponseBytes: limit,
          });
          ctx.found(unwrapODataResponse(res.raw, Infinity).data);
          const nextLink = extractNextLink(res.raw, res.url) ?? null;
          // With `$select`, the entries of a Key-Value Map say nowhere what they are, so the address has to.
          const extraKeys = isOfMapEntries(target) ? ["value"] : [];
          const data = redactSensitive(res.data, { enabled: policy.redactSecrets, extraKeys });
          const text = JSON.stringify({ status: res.status, data, nextLink });
          const size = Buffer.byteLength(text, "utf8");
          if (size > limit) {
            return ctx.fail(
              "PAYLOAD_TOO_LARGE",
              `JSON response is ${size} bytes, above the ${limit} byte export limit. Request a smaller page (e.g. lower $top).`,
            );
          }
          return { content: [{ type: "text", text }] };
        } catch (err) {
          // Upstream size violations already carry the [PAYLOAD_TOO_LARGE] code.
          return createMcpErrorResult(err);
        }
      },
    },
  );
}
