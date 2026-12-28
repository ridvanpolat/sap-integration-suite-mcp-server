/**
 * src/config/env.ts
 *
 * Validated application configuration. Domain blocks and their environment
 * variable names are derived from the domain manifest (src/core/domains.ts).
 * Parsing has no side effects: `.env` files are loaded by the entry point,
 * and nothing is cached at module scope.
 */

import { isAbsolute } from "node:path";
import { z } from "zod";
import { DOMAIN_MANIFEST, type DomainEntry, type DomainKey } from "../core/domains.js";
import { ApprovalEnvSchema, approvalEnv } from "./approval.js";
import { ContentEnvSchema, contentEnv, contentProblems } from "./content.js";
import { envAllowedTools, envBoolean, envInt, envList, formatIssues, secureUrl } from "./shared.js";

// ---------------------------------------------------------------------------
// Domain blocks — all fields optional; a domain is active when its URL is set
// ---------------------------------------------------------------------------

export interface OAuthDomainConfig {
  url?: string;
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  /** Files that take the place of the values above (docs/adr/0020). Reading them isn't part of parsing. */
  clientIdFile?: string;
  clientSecretFile?: string;
  /** PEM files that take the place of the client secret. */
  clientCertFile?: string;
  clientKeyFile?: string;
}

export interface OpenConnectorsDomainConfig {
  url?: string;
  userSecret?: string;
  orgSecret?: string;
  userSecretFile?: string;
  orgSecretFile?: string;
}

/** `cpi`, `apim`, `em`, `ia`, `oc`, `eic` — keyed by the manifest's configKey. */
export type DomainConfigs = {
  [E in DomainEntry as E["configKey"]]: E["auth"] extends "oauth2" ? OAuthDomainConfig : OpenConnectorsDomainConfig;
};

const secretFile = (variable: string) =>
  z.string().refine(isAbsolute, `${variable} takes the absolute path of a file`).optional();

type Issue = readonly [applies: unknown, field: string, message: string];

const report = (ctx: z.RefinementCtx, issues: readonly Issue[]) => {
  for (const [applies, field, message] of issues) {
    if (applies) ctx.addIssue({ code: "custom", path: [field], message });
  }
};

/** Whoever names a file wants the server to sign in with it. Without files it may go without, as ever. */
const incomplete = (url: string | undefined, files: readonly unknown[], parts: ReadonlyArray<[unknown, string]>) =>
  url !== undefined && files.some(Boolean)
    ? parts.flatMap(([value, names]): Issue[] => (value ? [] : [[true, "url", `${names} is missing`]]))
    : [];

const oauthBlock = ({ displayName: label, envPrefix }: DomainEntry) => {
  const [id, secret] = [`${envPrefix}_CLIENT_ID`, `${envPrefix}_CLIENT_SECRET`];
  const [cert, key] = [`${envPrefix}_CLIENT_CERT_FILE`, `${envPrefix}_CLIENT_KEY_FILE`];
  return z
    .object({
      url: secureUrl(`${label} base API URL`).optional(),
      tokenUrl: secureUrl(`${label} OAuth2 token endpoint`).optional(),
      clientId: z.string().optional().describe(`${label} OAuth2 client ID`),
      clientSecret: z.string().optional().describe(`${label} OAuth2 client secret`),
      clientIdFile: secretFile(`${id}_FILE`),
      clientSecretFile: secretFile(`${secret}_FILE`),
      clientCertFile: secretFile(cert),
      clientKeyFile: secretFile(key),
    })
    .superRefine((v, ctx) => {
      const withCertificate = v.clientCertFile ?? v.clientKeyFile;
      const files = [v.clientIdFile, v.clientSecretFile, withCertificate];
      report(ctx, [
        ...incomplete(v.url, files, [
          [v.tokenUrl, `${envPrefix}_TOKEN_URL`],
          [v.clientId || v.clientIdFile, `${id} or ${id}_FILE`],
          [v.clientSecret || v.clientSecretFile || withCertificate, `${secret}, ${secret}_FILE or ${cert}`],
        ]),
        [
          withCertificate && /^http:/i.test(v.tokenUrl ?? ""),
          "tokenUrl",
          `${envPrefix}_TOKEN_URL has to start with https:// for a certificate`,
        ],
        [v.clientId && v.clientIdFile, "clientIdFile", `Set either ${id} or ${id}_FILE`],
        [v.clientSecret && v.clientSecretFile, "clientSecretFile", `Set either ${secret} or ${secret}_FILE`],
        [withCertificate && !v.clientKeyFile, "clientKeyFile", `${cert} needs ${key} as well`],
        [withCertificate && !v.clientCertFile, "clientCertFile", `${key} needs ${cert} as well`],
        [
          withCertificate && (v.clientSecret || v.clientSecretFile),
          "clientCertFile",
          `A service signs in with a certificate or with a secret: unset ${cert} and ${key}, or ${secret} and ${secret}_FILE`,
        ],
      ]);
    });
};

const openConnectorsBlock = ({ displayName: label, envPrefix }: DomainEntry) => {
  const [user, org] = [`${envPrefix}_USER_SECRET`, `${envPrefix}_ORG_SECRET`];
  return z
    .object({
      url: secureUrl(`${label} base API URL`).optional(),
      userSecret: z.string().optional().describe(`${label} User secret`),
      orgSecret: z.string().optional().describe(`${label} Organization secret`),
      userSecretFile: secretFile(`${user}_FILE`),
      orgSecretFile: secretFile(`${org}_FILE`),
    })
    .superRefine((v, ctx) =>
      report(ctx, [
        ...incomplete(
          v.url,
          [v.userSecretFile, v.orgSecretFile],
          [
            [v.userSecret || v.userSecretFile, `${user} or ${user}_FILE`],
            [v.orgSecret || v.orgSecretFile, `${org} or ${org}_FILE`],
          ],
        ),
        [v.userSecret && v.userSecretFile, "userSecretFile", `Set either ${user} or ${user}_FILE`],
        [v.orgSecret && v.orgSecretFile, "orgSecretFile", `Set either ${org} or ${org}_FILE`],
      ]),
    );
};

const domainShape: Record<string, z.ZodTypeAny> = Object.fromEntries(
  DOMAIN_MANIFEST.map((d) => [d.configKey, d.auth === "oauth2" ? oauthBlock(d) : openConnectorsBlock(d)]),
);

// ---------------------------------------------------------------------------
// Global settings
// ---------------------------------------------------------------------------

export const DEFAULT_EXPORT_MAX_BYTES = 15 * 1024 * 1024;

/** Read-only export tool for automated pipelines (disabled by default). */
const ExportToolEnvSchema = z.object({
  enabled: envBoolean(false),
  maxBytes: envInt(DEFAULT_EXPORT_MAX_BYTES),
});

/** Upstream resilience (docs/adr/0005-upstream-resilience.md). */
const ResilienceEnvSchema = z.object({
  timeoutMs: envInt(30_000, { min: 100 }),
  retryMaxAttempts: envInt(3, { min: 1, max: 10 }),
  retryBaseDelayMs: envInt(200, { min: 1 }),
  retryMaxDelayMs: envInt(5_000, { min: 1 }),
  retryMaxRetryAfterMs: envInt(30_000, { min: 0 }),
  circuitFailureThreshold: envInt(5, { min: 0 }),
  circuitResetMs: envInt(30_000, { min: 100 }),
  maxConcurrency: envInt(16, { min: 0 }),
  maxQueue: envInt(64, { min: 0 }),
  maxResponseBytes: envInt(16 * 1024 * 1024, { min: 1024 }),
  /** Requests per minute to each SAP domain (0 disables the limit) and the burst allowed before it applies. */
  rateLimitPerMinute: envInt(600, { min: 0 }),
  rateLimitBurst: envInt(50, { min: 1 }),
});

/** A name ends up in metric labels, results and records, so it is a plain identifier. A host name is one. */
const DEPLOYMENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/;

const deploymentName = (variable: string) =>
  z
    .string()
    .regex(
      DEPLOYMENT_NAME,
      `${variable} takes up to 253 letters, digits, ".", "_" and "-", and starts with a letter or digit`,
    )
    .optional();

/** What this deployment is called. The names say whose data it reads; they change nothing about access. */
const DeploymentEnvSchema = z.object({
  customer: deploymentName("MCP_CUSTOMER"),
  /** Default: the host in SAP_CPI_URL. */
  tenant: deploymentName("MCP_TENANT"),
  landscape: z.enum(["dev", "test", "prod"]).optional(),
});

const GlobalSchema = z.object({
  deployment: DeploymentEnvSchema.prefault({}),
  /** Where the audit records of agent calls go: "stderr" or the absolute path of a file. Unset: nowhere. */
  auditOutput: z
    .string()
    .refine((value) => value === "stderr" || isAbsolute(value), {
      message: 'MCP_AUDIT_OUTPUT is "stderr" or the absolute path of a file',
    })
    .optional(),
  approval: ApprovalEnvSchema.prefault({}),
  maxResults: envInt(50),
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),
  exportTool: ExportToolEnvSchema.prefault({}),
  /** "full" (default) or "read-only" (rejects write and destructive calls). */
  toolProfile: z.enum(["full", "read-only"]).default("full"),
  /** Mask credential-like fields in model-facing output (MCP_REDACT_SECRETS=false opts out). */
  redactSecrets: envBoolean(true),
  /** Allow tool calls that return message bodies, attachments and stored payloads (off by default). */
  payloadAccess: envBoolean(false),
  /** Offer the list of all messages that ended, which reads in bulk (docs/adr/0026; off by default). */
  messageList: envBoolean(false),
  /** What is allowed with the content of artifacts, such as scripts and mappings. */
  content: ContentEnvSchema.prefault({}),
  /** "permitted" (default): a caller is offered only the tools and actions it may use; "all": every tool. */
  toolVisibility: z.enum(["permitted", "all"]).default("permitted"),
  /** The tools and actions this deployment offers; undefined: all that the other settings allow. */
  allowedTools: envAllowedTools("MCP_ALLOWED_TOOLS"),
  /**
   * Clients of the MCP revisions before 2026-07-28 (the `initialize` handshake): "serve" (default)
   * or "reject", which answers them with the unsupported-protocol-version error.
   */
  legacyProtocol: z.enum(["serve", "reject"]).default("serve"),
  /** Optional host allowlist for Event Mesh webhook endpoints. */
  emWebhookAllowedHosts: envList(),
  resilience: ResilienceEnvSchema.prefault({}),
  /** Byte cap for the text of a tool result, and for its structured form. */
  maxResultBytes: envInt(1024 * 1024, { min: 1024 }),
  /**
   * Results that also have a structured form: "declared" (default) those of tools with an output
   * schema and all errors, "all" those of every tool, "off" none.
   */
  structuredResults: z.enum(["declared", "all", "off"]).default("declared"),
  /** Concurrent tool calls per MCP session (0 disables the limit). */
  maxConcurrentToolCalls: envInt(8, { min: 0 }),
  /** Prometheus endpoint on a separate listener; disabled unless MCP_METRICS_PORT is set. */
  metrics: z
    .object({
      port: z.preprocess(
        (v) => (v === undefined || v === "" ? undefined : Number(v)),
        z.number().int().min(0).max(65535).optional(),
      ),
      host: z.string().min(1).default("127.0.0.1"),
    })
    .prefault({}),
});

const EnvSchema = GlobalSchema.extend(domainShape).superRefine((config, ctx) => {
  const settings = config as unknown as z.infer<typeof GlobalSchema>;
  const { approval, auditOutput, deployment } = settings;
  const missing = (path: string[], message: string) => ctx.addIssue({ code: "custom", path, message });
  for (const [field, message] of contentProblems(settings)) missing(["content", field], message);
  // An audit record says where it comes from, and an approval is for one tenant.
  const naming = [...(auditOutput ? ["MCP_AUDIT_OUTPUT"] : []), ...(approval.mode === "off" ? [] : ["MCP_APPROVAL"])];
  if (auditOutput && !deployment.customer) {
    missing(["deployment", "customer"], "MCP_AUDIT_OUTPUT needs MCP_CUSTOMER as well");
  }
  if (deployment.tenant) return;
  for (const setting of naming) {
    missing(["deployment", "tenant"], `${setting} needs MCP_TENANT as well, as SAP_CPI_URL gives no default`);
  }
});

export type EnvConfig = z.infer<typeof GlobalSchema> & DomainConfigs;

// ---------------------------------------------------------------------------
// Environment mapping
// ---------------------------------------------------------------------------

/**
 * Only the host of Cloud Integration belongs to one tenant. The other services' hosts name a region
 * or an edge runtime. Undefined for a host that isn't a name, such as an IPv6 address.
 */
function tenantHost(cpiUrl: string | undefined): string | undefined {
  if (!cpiUrl || !URL.canParse(cpiUrl)) return undefined;
  const { hostname } = new URL(cpiUrl);
  return DEPLOYMENT_NAME.test(hostname) ? hostname : undefined;
}

function mapEnv(e: Record<string, string | undefined>): Record<string, unknown> {
  const domains = Object.fromEntries(
    DOMAIN_MANIFEST.map((d) => [
      d.configKey,
      d.auth === "oauth2"
        ? {
            url: e[`${d.envPrefix}_URL`],
            tokenUrl: e[`${d.envPrefix}_TOKEN_URL`],
            clientId: e[`${d.envPrefix}_CLIENT_ID`],
            clientSecret: e[`${d.envPrefix}_CLIENT_SECRET`],
            clientIdFile: e[`${d.envPrefix}_CLIENT_ID_FILE`] || undefined,
            clientSecretFile: e[`${d.envPrefix}_CLIENT_SECRET_FILE`] || undefined,
            clientCertFile: e[`${d.envPrefix}_CLIENT_CERT_FILE`] || undefined,
            clientKeyFile: e[`${d.envPrefix}_CLIENT_KEY_FILE`] || undefined,
          }
        : {
            url: e[`${d.envPrefix}_URL`],
            userSecret: e[`${d.envPrefix}_USER_SECRET`],
            orgSecret: e[`${d.envPrefix}_ORG_SECRET`],
            userSecretFile: e[`${d.envPrefix}_USER_SECRET_FILE`] || undefined,
            orgSecretFile: e[`${d.envPrefix}_ORG_SECRET_FILE`] || undefined,
          },
    ]),
  );
  return {
    ...domains,
    deployment: {
      customer: e["MCP_CUSTOMER"] || undefined,
      tenant: e["MCP_TENANT"] || tenantHost(e["SAP_CPI_URL"]),
      landscape: e["MCP_LANDSCAPE"] || undefined,
    },
    auditOutput: e["MCP_AUDIT_OUTPUT"] || undefined,
    approval: approvalEnv(e),
    maxResults: e["SAP_MAX_RESULTS"],
    logLevel: e["LOG_LEVEL"] || undefined,
    exportTool: { enabled: e["MCP_ENABLE_EXPORT_TOOL"], maxBytes: e["SAP_EXPORT_MAX_BYTES"] },
    toolProfile: e["MCP_TOOL_PROFILE"] || undefined,
    redactSecrets: e["MCP_REDACT_SECRETS"],
    payloadAccess: e["MCP_ALLOW_PAYLOAD_ACCESS"],
    messageList: e["MCP_ENABLE_MESSAGE_LIST"],
    content: contentEnv(e),
    toolVisibility: e["MCP_TOOL_VISIBILITY"] || undefined,
    allowedTools: e["MCP_ALLOWED_TOOLS"] || undefined,
    legacyProtocol: e["MCP_LEGACY_PROTOCOL"] || undefined,
    emWebhookAllowedHosts: e["SAP_EM_WEBHOOK_ALLOWED_HOSTS"],
    resilience: {
      timeoutMs: e["SAP_TIMEOUT_MS"],
      retryMaxAttempts: e["SAP_RETRY_MAX_ATTEMPTS"],
      retryBaseDelayMs: e["SAP_RETRY_BASE_DELAY_MS"],
      retryMaxDelayMs: e["SAP_RETRY_MAX_DELAY_MS"],
      retryMaxRetryAfterMs: e["SAP_RETRY_MAX_RETRY_AFTER_MS"],
      circuitFailureThreshold: e["SAP_CIRCUIT_FAILURE_THRESHOLD"],
      circuitResetMs: e["SAP_CIRCUIT_RESET_MS"],
      maxConcurrency: e["SAP_MAX_CONCURRENCY"],
      maxQueue: e["SAP_MAX_QUEUE"],
      maxResponseBytes: e["SAP_MAX_RESPONSE_BYTES"],
      rateLimitPerMinute: e["SAP_RATE_LIMIT_PER_MINUTE"],
      rateLimitBurst: e["SAP_RATE_LIMIT_BURST"],
    },
    maxResultBytes: e["MCP_MAX_RESULT_BYTES"],
    structuredResults: e["MCP_STRUCTURED_RESULTS"] || undefined,
    maxConcurrentToolCalls: e["MCP_MAX_CONCURRENT_TOOL_CALLS"],
    metrics: { port: e["MCP_METRICS_PORT"], host: e["MCP_METRICS_HOST"] || undefined },
  };
}

/**
 * Parses and validates an environment map without side effects.
 * Throws an Error listing every malformed variable.
 */
export function parseEnvConfig(env: Record<string, string | undefined>): EnvConfig {
  const result = EnvSchema.safeParse(mapEnv(env));
  if (!result.success) throw formatIssues(result.error);
  return Object.freeze(result.data as unknown as EnvConfig);
}

/** Parses the current process environment (no caching). */
export function loadEnvConfig(): EnvConfig {
  return parseEnvConfig(process.env);
}

/** The configuration block of one domain. */
export function domainConfig(config: EnvConfig, entry: DomainEntry): OAuthDomainConfig | OpenConnectorsDomainConfig {
  return config[entry.configKey];
}

/** Keys of the domains whose base URL is configured, in manifest order. */
export function getActiveDomains(config: EnvConfig): DomainKey[] {
  return DOMAIN_MANIFEST.filter((d) => domainConfig(config, d).url !== undefined).map((d) => d.key);
}
