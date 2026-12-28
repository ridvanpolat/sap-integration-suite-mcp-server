/**
 * src/check.ts
 *
 * The self-check behind `--check`: can the tools this deployment offers work with the configured SAP
 * services? It gets a token per service and sends one small published read per permission the tools
 * need (src/domains/<module>/permissions.ts). It changes nothing and reads no message.
 *
 * The report names settings, roles, tools and error codes. It never contains a configured value, an
 * address, SAP's texts or data; what SAP said about a failure goes to the log on stderr.
 */

import { buildToolPolicy } from "./app.js";
import type { ApprovalConfig } from "./config/approval.js";
import { parseEnvConfig, type EnvConfig } from "./config/env.js";
import { assertAuthenticationConfigured, parseHttpConfig, type AuthConfig, type HttpConfig } from "./config/http.js";
import { unsafeHttpSettings, unsafeSettings } from "./config/unsafe.js";
import { isAllowed } from "./core/access.js";
import { assertWritable } from "./core/agent-audit/output.js";
import { findUnknownTools } from "./core/allowed-tools.js";
import { SapApiError, ToolInputError, type ErrorCode } from "./core/errors.js";
import { EXPORT_TOOL_NAME } from "./core/export.js";
import type { FetchLike } from "./core/http/transport.js";
import { IssuerKeys } from "./core/issuer-keys.js";
import { createLogger, type Logger } from "./core/logger.js";
import { neededCalls, type PermissionCalls, type SapPermission } from "./core/permissions.js";
import { loadDomainModule } from "./core/registry.js";
import { certificateState, type CertificateState } from "./core/credentials/certificate.js";
import { assertFilesAnswer } from "./core/credentials/service.js";
import { accessLimits, isTurnedOn, namedButOff } from "./core/tools.js";
import { createRuntime, type DomainRuntime, type Runtime } from "./runtime.js";
import { endProcess } from "./transports/lifecycle.js";
import { packageVersion } from "./version.js";

export interface CheckItem {
  readonly service: string;
  /** As in the role table of docs/operations.md. */
  readonly permission?: string;
  readonly opens?: string;
  /** The tools that need it, with the dispatch values this deployment offers, or "all". */
  readonly tools?: PermissionCalls;
  /** The tools work without it and say what they lack. */
  readonly optional?: true;
  readonly code?: ErrorCode;
  readonly reason?: string;
}

interface Findings {
  /** Wrong settings, and services that gave no usable answer. */
  readonly failed: CheckItem[];
  /** SAP refused the read that this permission opens. */
  readonly missingRoles: CheckItem[];
  /** SAP doesn't offer it on this tenant, so the tools answer that it isn't there. */
  readonly notOnTenant: CheckItem[];
  readonly notChecked: CheckItem[];
  readonly works: CheckItem[];
}

interface CheckedCertificate {
  readonly service: string;
  readonly state: CertificateState;
  /** Only for one that isn't valid yet. */
  readonly starts?: string;
  readonly expires: string;
}

export interface CheckReport extends Findings {
  /** False when a setting is wrong, a service fails or a required role is missing. */
  readonly ok: boolean;
  readonly version: string;
  readonly checkedAt: string;
  /** Settings that reduce protection. They don't affect `ok`. */
  readonly unsafe: readonly string[];
  /** Missing when no service signs in with a certificate. One that has expired or isn't valid yet is also in `failed`. */
  readonly certificates?: readonly CheckedCertificate[];
}

export interface CheckOptions {
  /** For a script that only calls SAP: leaves out how clients reach the server and who approves changes. */
  readonly servicesOnly?: boolean;
  readonly fetch?: FetchLike;
  readonly logger?: Logger;
}

type Env = Record<string, string | undefined>;

/** What a service signs in with. One setting of a group is enough; without any, the first is named. */
const CREDENTIALS = {
  oauth2: [["TOKEN_URL"], ["CLIENT_ID", "CLIENT_ID_FILE"], ["CLIENT_SECRET", "CLIENT_SECRET_FILE", "CLIENT_CERT_FILE"]],
  "open-connectors": [
    ["USER_SECRET", "USER_SECRET_FILE"],
    ["ORG_SECRET", "ORG_SECRET_FILE"],
  ],
} as const;

/** What to look at for the errors that a whole service has: address, network, load. `URL` is its setting. */
const SERVICE_FAILURES: Partial<Record<ErrorCode, string>> = {
  UPSTREAM_TIMEOUT: "No answer in time. Check URL, the network and SAP_TIMEOUT_MS.",
  UPSTREAM_NETWORK_ERROR: "The host can't be reached. Check URL and the network.",
  UPSTREAM_INVALID_RESPONSE: "The answer isn't one of this API. Check URL.",
  UPSTREAM_UNAVAILABLE: "SAP is overloaded or down. Check again later.",
  UPSTREAM_RATE_LIMITED: "SAP limits the requests of this tenant. Check again later.",
  RATE_LIMITED: "SAP_RATE_LIMIT_PER_MINUTE leaves no room for this check.",
};

const findings = (): Findings => ({ failed: [], missingRoles: [], notOnTenant: [], notChecked: [], works: [] });
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const codeOf = (error: unknown): ErrorCode =>
  error instanceof SapApiError || error instanceof ToolInputError ? error.code : "INTERNAL_ERROR";

/** Where a permission belongs after its read failed. `answered`: this address is one of the service. */
function sectionFor(error: unknown, permission: SapPermission, answered: boolean): keyof Findings {
  const code = codeOf(error);
  // SAP can't shorten every list. One that is too long for this server is still an answer.
  if (code === "PAYLOAD_TOO_LARGE") return "works";
  if (code === "UPSTREAM_FORBIDDEN") return "missingRoles";
  if (code === "NOT_AVAILABLE") return "notOnTenant";
  const absent = error instanceof SapApiError && (error.status === 404 || error.status === 501);
  return absent && permission.onSomeTenants && answered ? "notOnTenant" : "failed";
}

interface ServiceToCheck extends Pick<Runtime, "approval"> {
  readonly domain: DomainRuntime;
  readonly config: EnvConfig;
  readonly env: Env;
  readonly withCertificate: boolean;
}

async function checkService(checked: ServiceToCheck, logger: Logger): Promise<Findings> {
  const { domain, config, env, withCertificate, approval } = checked;
  const { entry, client } = domain;
  const service = entry.displayName;
  const found = findings();
  const credentials = CREDENTIALS[entry.auth].map((group) => {
    const settings = group.map((name) => `${entry.envPrefix}_${name}`);
    return settings.find((name) => env[name]) ?? `${entry.envPrefix}_${group[0]}`;
  });
  const unset = credentials.filter((name) => !env[name]);
  /** Set when the other reads would fail the same way. */
  let failed = false;
  const answered = () => found.works.length + found.missingRoles.length > 0;

  const log = (error: unknown, { permission }: CheckItem) =>
    logger.warn("check.failed", {
      domain: entry.key,
      permission,
      code: codeOf(error),
      message: messageOf(error),
    });
  const fail = (error: unknown, reason: string, item: CheckItem = { service }) => {
    const code = codeOf(error);
    found.failed.push({ ...item, code, reason });
    log(error, item);
    if (!item.permission || code === "UPSTREAM_UNAUTHORIZED") failed = true;
    else if (code in SERVICE_FAILURES && !answered()) failed = true;
  };
  const reasonFor = (code: ErrorCode) => {
    if (code === "UPSTREAM_UNAUTHORIZED") {
      return unset.length > 0
        ? `SAP refused the request, and no credentials are set: ${unset.join(", ")}.`
        : `SAP refused the credentials. Check that ${credentials.join(", ")} belong to this service.`;
    }
    if (code === "UPSTREAM_NOT_FOUND") return `SAP has nothing at this address. Check ${entry.envPrefix}_URL.`;
    const reason = SERVICE_FAILURES[code] ?? "SAP answered with an error; its text is in the log on stderr.";
    return reason.replace("URL", `${entry.envPrefix}_URL`);
  };

  const module = await loadDomainModule(entry).catch((error: unknown) => {
    fail(error, "Its tools can't be loaded, so the server doesn't offer them.");
  });
  if (!module) return found;
  const { permissions } = module;
  const tools = module.tools.filter((tool) => isTurnedOn(tool, config));
  for (const { name, reason } of namedButOff(module.tools, config))
    found.notChecked.push({ service, tools: { [name]: "all" }, reason });
  if (unset.length > 0 && unset.length < credentials.length) {
    found.failed.push({ service, reason: `Requests carry no credentials. Not set: ${unset.join(", ")}.` });
    failed = true;
  } else if (unset.length === 0 && entry.auth === "oauth2") {
    await client.getAccessToken().catch((error: unknown) => {
      const address = withCertificate
        ? ` With a certificate, ${entry.envPrefix}_TOKEN_URL is SAP's address for certificates, which has another host.`
        : "";
      fail(error, `No access token. Check ${credentials.join(", ")}.${address}`);
    });
  }

  const limits = accessLimits(buildToolPolicy(config, { approval }));
  const asked = new Set<string>();
  for (const permission of permissions) {
    const { name, opens, probe, optional } = permission;
    const calls = neededCalls(permission, tools, limits);
    if (!calls) continue;
    const item: CheckItem = { service, permission: name, opens, tools: calls, ...(optional && { optional }) };
    const read = typeof probe === "function" ? probe(config) : probe;
    const asking = `${name} ${read?.path}`;
    // Something optional can take a role that other tools need anyway. Then it's in the report already.
    if (optional && asked.has(asking)) continue;
    asked.add(asking);
    if (!read) {
      found.notChecked.push({ ...item, reason: "Only the call itself would show it." });
    } else if (failed) {
      found.notChecked.push({ ...item, reason: "Not asked, because the service failed." });
    } else {
      try {
        // One after the other: SAP limits the requests of a tenant.
        await client.get(read.path, read.query);
        found.works.push(item);
      } catch (error) {
        const section = sectionFor(error, permission, answered());
        const code = codeOf(error);
        if (section !== "failed") {
          found[section].push(item);
        } else if (optional && code !== "UPSTREAM_UNAUTHORIZED" && (code === "UPSTREAM_ERROR" || answered())) {
          log(error, item);
          found.notChecked.push({ ...item, reason: `${reasonFor(code)} The tools work without it.` });
        } else {
          fail(error, reasonFor(code), item);
        }
      }
    }
  }
  return found;
}

function checkCertificates(runtime: Runtime): CheckedCertificate[] {
  return runtime.domains.flatMap(({ entry }) => {
    const certificate = runtime.credentials.get(entry.key)?.certificate();
    if (!certificate) return [];
    const state = certificateState(certificate, Date.now());
    const [starts, expires] = [certificate.validFrom.toISOString(), certificate.validTo.toISOString()];
    return [{ service: entry.displayName, state, ...(state === "not_yet_valid" && { starts }), expires }];
  });
}

/** Without the signing keys of an issuer the server refuses whatever it signed. */
async function checkIssuer(
  issuer: { readonly issuer: string; readonly jwksUri?: string | undefined },
  item: CheckItem,
  reason: string,
  logger: Logger,
): Promise<Findings> {
  const found = findings();
  try {
    await new IssuerKeys(issuer).fetch();
    found.works.push(item);
  } catch (error) {
    logger.warn("check.failed", { transport: "http", message: messageOf(error) });
    found.failed.push({ ...item, reason });
  }
  return found;
}

/** Whether the server can check what clients and approvers send. */
function checkIssuers(auth: AuthConfig | undefined, approval: ApprovalConfig | undefined, logger: Logger) {
  const parts: Array<Promise<Findings>> = [];
  if (auth) {
    const item = { service: "Inbound authentication", opens: "signing keys of the token issuer" };
    const reason = "They can't be fetched, so every caller is refused. Check MCP_AUTH_ISSUER and MCP_AUTH_JWKS_URI.";
    parts.push(checkIssuer(auth, item, reason, logger));
  }
  const { mode, issuer, jwksUri } = approval ?? {};
  if (mode === "grant" && issuer !== undefined) {
    const item = { service: "Approvals", opens: "signing keys of the approval issuer" };
    const reason =
      "They can't be fetched, so every change is refused. Check MCP_APPROVAL_ISSUER and MCP_APPROVAL_JWKS_URI.";
    parts.push(checkIssuer({ issuer, jwksUri }, item, reason, logger));
  }
  return parts;
}

/** The runtime as the server builds it. Without the settings for its clients it has no approvals. */
function runtimeFor(config: EnvConfig, http: HttpConfig | undefined, logger: Logger, options: CheckOptions): Runtime {
  return createRuntime(http ? config : { ...config, approval: { mode: "off" } }, {
    logger,
    metrics: false,
    inbound: { auth: http?.auth },
    ...(options.fetch && { fetch: options.fetch }),
  });
}

/** Checks a deployment from its environment. Never rejects because of a setting or a service. */
export async function check(env: Env, options: CheckOptions = {}): Promise<CheckReport> {
  const settings = findings();
  const unsafe: string[] = [];
  const parts: Array<Promise<Findings>> = [];
  let certificates: CheckedCertificate[] = [];
  const wrongSetting = (reason: string) => settings.failed.push({ service: "Configuration", reason });
  /** The start-up errors name each setting on a line of its own, without its value. */
  const refused = (error: unknown): undefined => {
    const message = messageOf(error);
    const problems = message.split("\n").filter((line) => line.startsWith("  • "));
    for (const problem of problems.length > 0 ? problems : [message]) wrongSetting(problem.replace("  • ", ""));
  };
  const read = <T>(parse: () => T): T | undefined => {
    try {
      return parse();
    } catch (error) {
      return refused(error);
    }
  };

  const config = read(() => parseEnvConfig(env));
  const http = options.servicesOnly
    ? undefined
    : read(() => {
        const parsed = parseHttpConfig(env, 0);
        assertAuthenticationConfigured(parsed);
        return parsed;
      });
  const logger = options.logger ?? createLogger({ level: config?.logLevel ?? "info" });
  const filesAnswer = config && (await assertFilesAnswer(config).then(() => true, refused));
  const runtime = filesAnswer && read(() => runtimeFor(config, http, logger, options));
  if (runtime) {
    const { config } = runtime;
    unsafe.push(...unsafeSettings(config, env));
    if (runtime.domains.length === 0)
      wrongSetting("No SAP service is configured, so no tool is offered. Set a SAP_*_URL.");
    for (const unknown of config.allowedTools ? await findUnknownTools(config.allowedTools, config) : [])
      wrongSetting(`MCP_ALLOWED_TOOLS: ${unknown}`);
    if (config.auditOutput) {
      await assertWritable(config.auditOutput).catch((error: unknown) => {
        logger.warn("check.failed", { setting: "MCP_AUDIT_OUTPUT", message: messageOf(error) });
        wrongSetting("MCP_AUDIT_OUTPUT: this user can't write to that file, so the server doesn't start.");
      });
    }
    certificates = checkCertificates(runtime);
    for (const { service, state, starts, expires } of certificates) {
      if (state === "expired")
        settings.failed.push({ service, reason: `The client certificate expired on ${expires}.` });
      if (state === "not_yet_valid")
        settings.failed.push({ service, reason: `The client certificate isn't valid before ${starts}.` });
    }
    for (const domain of runtime.domains) {
      const withCertificate = runtime.credentials.get(domain.entry.key)?.certificate() !== undefined;
      parts.push(checkService({ domain, config, env, withCertificate, approval: runtime.approval }, logger));
    }
    const exports = config.exportTool.enabled && isAllowed(config.allowedTools, EXPORT_TOOL_NAME);
    if (exports && runtime.domains.length > 0) {
      const reason = "It needs the permission of whatever its path reads.";
      settings.notChecked.push({ service: "Export", tools: { [EXPORT_TOOL_NAME]: "all" }, reason });
    }
  }
  if (http) unsafe.push(...unsafeHttpSettings(http));
  if (!options.servicesOnly) parts.push(...checkIssuers(http?.auth, config?.approval, logger));

  const all = [settings, ...(await Promise.all(parts))];
  const section = (name: keyof Findings) => all.flatMap((part) => part[name]);
  const failed = section("failed");
  const missingRoles = section("missingRoles");
  return {
    ok: failed.length === 0 && missingRoles.every((item) => item.optional),
    version: packageVersion(),
    checkedAt: new Date().toISOString(),
    failed,
    missingRoles,
    unsafe,
    ...(certificates.length > 0 && { certificates }),
    notOnTenant: section("notOnTenant"),
    notChecked: section("notChecked"),
    works: section("works"),
  };
}

/** JSON with each list of names on one line, so that the report stays readable in a terminal. */
export function formatReport(report: CheckReport): string {
  const names = /\[\s+("[\w$-]+"(?:,\s+"[\w$-]+")*)\s+\]/g;
  return JSON.stringify(report, null, 2).replace(names, (_list, items: string) => `[${items.replace(/\s+/g, " ")}]`);
}

/**
 * `--check`: prints the report and ends the process with 0 or 1. The report is the only thing that this program
 * ever writes to stdout.
 */
export async function runCheck(): Promise<void> {
  const report = await check(process.env);
  await new Promise<void>((resolve) => {
    process.stdout.write(`${formatReport(report)}\n`, () => resolve());
  });
  await endProcess(report.ok ? 0 : 1);
}
