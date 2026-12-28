/**
 * scripts/verify/run.ts
 *
 * One verification run: calls every read action of the configured services, answers the open questions
 * and returns the report. Works on the settings it is given, never on the environment.
 */

import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { createServer } from "../../src/app.js";
import { check } from "../../src/check.js";
import { domainConfig, parseEnvConfig, type EnvConfig } from "../../src/config/env.js";
import { DOMAIN_MANIFEST, ENVIRONMENT_HOSTS } from "../../src/core/domains.js";
import type { FetchLike } from "../../src/core/http/transport.js";
import type { SapClient } from "../../src/core/http/types.js";
import { createLogger } from "../../src/core/logger.js";
import { loadDomainModule } from "../../src/core/registry.js";
import { createRuntime, type Runtime } from "../../src/runtime.js";
import { callsOf, nameOf, readResources, runCalls, type Call, type RunOptions } from "./calls.js";
import { signIn } from "./identity-provider.js";
import { publishedNames } from "./names.js";
import { askCloudIntegration, askEdgeRuntime, type Answer } from "./questions.js";
import { Recorder } from "./recorder.js";
import { reportOf, type ServiceRun } from "./report.js";

export type Settings = Readonly<Record<string, string | undefined>>;

/** Below SAP's published limits for Cloud Integration; the settings can say otherwise. */
const DEFAULTS: Settings = { SAP_RATE_LIMIT_PER_MINUTE: "300", SAP_RATE_LIMIT_BURST: "5" };

/** Whatever the settings say: every read and nothing else, whole results, and no call that is answered without SAP. */
const FIXED: Settings = {
  MCP_TOOL_PROFILE: "read-only",
  MCP_APPROVAL: "off",
  MCP_TOOL_VISIBILITY: "permitted",
  MCP_ALLOWED_TOOLS: "",
  MCP_ENABLE_EXPORT_TOOL: "false",
  MCP_ENABLE_MESSAGE_LIST: "true",
  MCP_MAX_RESULT_BYTES: String(64 * 1024 * 1024),
  SAP_CIRCUIT_FAILURE_THRESHOLD: "0",
};

/** SAP's log files can take longer than the server waits. */
const PATIENT = { timeoutMs: 180_000, retryMaxAttempts: 1 };

/** Checks that SAP takes as a POST. They change nothing, and a run sends nothing but GET all the same. */
const POSTS: ReadonlySet<string> = new Set([
  "sap_cpi_check_artifact validate",
  "sap_cpi_check_artifact check_guidelines",
]);

/** Why a run leaves a call out. */
function reasonFor(call: Call): string {
  if (POSTS.has(nameOf(call))) return "not run: sends a POST";
  return call.tool === "sap_cpi_read_artifact_content"
    ? "not run: shows files of artifacts"
    : "not run: returns payloads";
}

const tokenUrls = (config: EnvConfig): ReadonlySet<string> =>
  new Set(
    DOMAIN_MANIFEST.map((entry) => domainConfig(config, entry)).flatMap((service) =>
      "tokenUrl" in service && service.tokenUrl ? [service.tokenUrl] : [],
    ),
  );

function platformOf(host: string): string {
  const known = Object.entries(ENVIRONMENT_HOSTS).find(([, pattern]) => pattern.test(host));
  return known?.[0] ?? "not shown by its address";
}

async function connect(runtime: Runtime): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await (await createServer({ runtime })).connect(serverTransport);
  const client = new Client({ name: "verify-tenant", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

export interface VerifyOptions {
  readonly fetch?: FetchLike;
  /** Progress and SAP's error texts. They can hold values of the tenant, so they are not in the report. */
  readonly log?: (line: string) => void;
}

export async function verifyTenant(settings: Settings, options: VerifyOptions = {}): Promise<string> {
  const log = options.log ?? (() => undefined);
  const env = { ...DEFAULTS, ...settings, ...FIXED };
  const config = parseEnvConfig(env);
  const recorder = new Recorder(options.fetch ?? ((url, init) => fetch(url, init)), tokenUrls(config));
  const logger = createLogger({ level: "error", sink: log });
  const runtimeOf = (changed: Partial<EnvConfig> = {}) =>
    createRuntime({ ...config, ...changed }, { fetch: recorder.fetch, logger, auditLogger: logger, metrics: false });

  const runtime = runtimeOf();
  if (runtime.domains.length === 0) throw new Error("The settings name no SAP service. Set a SAP_*_URL.");
  // The settings for clients play no part here, and their token issuer isn't the tenant.
  const checked = await check(env, { servicesOnly: true, fetch: recorder.fetch, logger });
  const patient = runtimeOf({ resilience: { ...config.resilience, ...PATIENT } });
  const client = await connect(runtime);
  const { tools } = await client.listTools();
  // The calls that return payloads, and those for the content of artifacts, are offered only with a setting of their own.
  const everything = await (
    await connect(runtimeOf({ payloadAccess: true, content: { reads: true, writes: false, packages: [] } }))
  ).listTools();

  const services: ServiceRun[] = [];
  for (const { entry } of runtime.domains) {
    const name = entry.displayName;
    const { host } = new URL(domainConfig(config, entry).url ?? "");
    const service = { name, platform: platformOf(host) };
    const failed = checked.failed.find((item) => item.service === name && !item.permission);
    if (failed) {
      const failure = [failed.code && `\`${failed.code}\`:`, failed.reason].filter(Boolean).join(" ");
      services.push({ ...service, failure, results: [], mediaTypes: [], answers: [] });
      continue;
    }
    const module = await loadDomainModule(entry);
    const own = new Set(module.tools.map((tool) => tool.name));
    const callsIn = (listed: typeof tools): Call[] => callsOf(listed.filter((tool) => own.has(tool.name)));
    const calls = callsIn(tools).filter((call) => !POSTS.has(nameOf(call)));
    recorder.takeStatuses();
    recorder.takeTypes();
    log(`${name}: ${calls.length} calls`);
    const run: RunOptions = {
      client,
      recorder,
      published: publishedNames(entry.module),
      onError: (call, text) => log(`${call}: ${text}`),
    };
    const results = await runCalls(calls, run);
    results.push(
      ...(await readResources(
        module.resources.map(({ uri }) => uri),
        run,
      )),
    );
    const offered = new Set(calls.map(nameOf));
    const withheld = callsIn(everything.tools).filter((call) => !offered.has(nameOf(call)));
    const mediaTypes = recorder.takeTypes();

    const sap = patient.domain(entry.key)?.client as SapClient;
    let answers: Answer[] = [];
    if (entry.key === "cloud-integration") answers = await askCloudIntegration(sap, host, log);
    if (entry.key === "edge-integration-cell") answers = await askEdgeRuntime(sap, config, recorder.fetch);
    services.push({
      ...service,
      results: [
        ...results,
        ...withheld.map((call) => ({ tool: call.tool, choice: call.choice, outcome: reasonFor(call) })),
      ],
      mediaTypes,
      answers,
    });
  }

  const configured = new Set(services.map(({ name }) => name));
  return reportOf({
    version: checked.version,
    date: checked.checkedAt.slice(0, 10),
    check: checked,
    services,
    notConfigured: DOMAIN_MANIFEST.map(({ displayName }) => displayName).filter((name) => !configured.has(name)),
    signIn: await signIn(settings, log),
  });
}
