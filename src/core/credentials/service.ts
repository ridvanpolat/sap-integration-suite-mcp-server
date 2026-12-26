/**
 * src/core/credentials/service.ts
 *
 * The credentials of one SAP service from its settings: values from the environment, from files, or a
 * client certificate (docs/adr/0020). Files are read here for the first time.
 */

import {
  domainConfig,
  getActiveDomains,
  type EnvConfig,
  type OAuthDomainConfig,
  type OpenConnectorsDomainConfig,
} from "../../config/env.js";
import { manifestEntry, type DomainEntry, type DomainKey } from "../domains.js";
import type { DomainAuthConfig, OAuthClient, OpenConnectorsSecrets } from "../http/auth.js";
import { certificateState, clientCertificate, type ClientCertificate } from "./certificate.js";
import {
  assertAnswer,
  CredentialFileError,
  FileSource,
  fixedSource,
  singleLine,
  type CredentialReport,
  type CredentialSource,
  type FilePaths,
  type FileTexts,
} from "./source.js";

export interface ServiceCredentials {
  /** Undefined when a part is missing: requests then carry no credentials. */
  readonly auth: DomainAuthConfig | undefined;
  /** As the next sign-in uses it. Open Connectors has none. */
  clientId(): string | undefined;
  /** As it is now; undefined for a service with a client secret. */
  certificate(): ClientCertificate | undefined;
  /** Reads the files again. Never rejects. */
  refresh(): Promise<void>;
}

/** The files of a service. The setting `clientIdFile`, for example, comes from the variable `<PREFIX>_CLIENT_ID_FILE`. */
function filesOf(prefix: string, config: OAuthDomainConfig | OpenConnectorsDomainConfig): FilePaths {
  const files = new Map<string, string>();
  for (const [setting, value] of Object.entries(config) as Array<[string, string | undefined]>) {
    const variable = `${prefix}_${setting.replace(/[A-Z]/g, "_$&").toUpperCase()}`;
    if (value && variable.endsWith("_FILE")) files.set(variable, value);
  }
  return files;
}

/** Values from the environment are used as they are, others through a source that reads their files. */
function sourceOf<T>(
  files: FilePaths,
  parse: (texts: FileTexts, current?: T) => T,
  report?: CredentialReport,
): CredentialSource<T> {
  return files.size > 0 ? new FileSource(files, parse, { report }) : fixedSource(parse(new Map()));
}

/** Why a certificate can't take the place of one that works; undefined when it can. */
function whyNot(certificate: ClientCertificate, now: number): string | undefined {
  const { validFrom, validTo } = certificate;
  const state = certificateState(certificate, now);
  if (state === "not_yet_valid") return `the certificate isn't valid before ${validFrom.toISOString()}`;
  return state === "expired" ? `the certificate expired on ${validTo.toISOString()}` : undefined;
}

function oauthCredentials(prefix: string, config: OAuthDomainConfig, report?: CredentialReport): ServiceCredentials {
  const { tokenUrl, clientId, clientIdFile, clientSecret, clientSecretFile, clientCertFile, clientKeyFile } = config;
  const withCertificate = Boolean(clientCertFile && clientKeyFile);
  const complete = tokenUrl && (clientId || clientIdFile) && (clientSecret || clientSecretFile || withCertificate);
  if (!complete) {
    return {
      auth: undefined,
      clientId: () => clientId || undefined,
      certificate: () => undefined,
      refresh: () => Promise.resolve(),
    };
  }
  const names = {
    id: `${prefix}_CLIENT_ID_FILE`,
    secret: `${prefix}_CLIENT_SECRET_FILE`,
    cert: `${prefix}_CLIENT_CERT_FILE`,
    key: `${prefix}_CLIENT_KEY_FILE`,
  };
  const parse = (texts: FileTexts, current?: OAuthClient): OAuthClient => {
    const id = singleLine(texts, names.id) ?? clientId ?? "";
    const [cert, key] = [texts.get(names.cert), texts.get(names.key)];
    if (cert !== undefined && key !== undefined) {
      const certificate = clientCertificate({ variable: names.cert, text: cert }, { variable: names.key, text: key });
      const [now, inUse] = [Date.now(), current?.certificate];
      const problem = inUse && certificateState(inUse, now) !== "expired" && whyNot(certificate, now);
      if (problem) throw new CredentialFileError([`${names.cert}: ${problem}`]);
      return { clientId: id, certificate };
    }
    return { clientId: id, clientSecret: singleLine(texts, names.secret) ?? clientSecret ?? "" };
  };
  const client = sourceOf(filesOf(prefix, config), parse, report);
  return {
    auth: { type: "oauth2", tokenUrl, client },
    clientId: () => client.current.clientId,
    certificate: () => client.current.certificate,
    refresh: () => client.refresh(),
  };
}

function openConnectorsCredentials(
  prefix: string,
  config: OpenConnectorsDomainConfig,
  report?: CredentialReport,
): ServiceCredentials {
  const { userSecret, userSecretFile, orgSecret, orgSecretFile } = config;
  const none = { clientId: () => undefined, certificate: () => undefined };
  if (!(userSecret || userSecretFile) || !(orgSecret || orgSecretFile)) {
    return { ...none, auth: undefined, refresh: () => Promise.resolve() };
  }
  const names = { user: `${prefix}_USER_SECRET_FILE`, org: `${prefix}_ORG_SECRET_FILE` };
  const parse = (texts: FileTexts): OpenConnectorsSecrets => ({
    userSecret: singleLine(texts, names.user) ?? userSecret ?? "",
    orgSecret: singleLine(texts, names.org) ?? orgSecret ?? "",
  });
  const secrets = sourceOf(filesOf(prefix, config), parse, report);
  return { ...none, auth: { type: "open-connectors", secrets }, refresh: () => secrets.refresh() };
}

/** Throws a CredentialFileError when a file can't be used. */
export function serviceCredentials(entry: DomainEntry, env: EnvConfig, report?: CredentialReport): ServiceCredentials {
  const block = domainConfig(env, entry);
  return entry.auth === "open-connectors"
    ? openConnectorsCredentials(entry.envPrefix, block, report)
    : oauthCredentials(entry.envPrefix, block, report);
}

const unusable = (problems: readonly string[]) =>
  new Error(`Credentials can't be read from their files:\n${problems.map((problem) => `  • ${problem}`).join("\n")}`);

/** Rejects when a file that the start reads doesn't answer, before the start would wait for it forever. */
export async function assertFilesAnswer(env: EnvConfig, timeoutMs?: number): Promise<void> {
  const files = getActiveDomains(env).flatMap((key) => {
    const entry = manifestEntry(key);
    return [...filesOf(entry.envPrefix, domainConfig(env, entry))];
  });
  const { mode, stateKeyFile } = env.approval;
  if (mode === "confirm" && stateKeyFile) files.push(["MCP_STATE_KEY_FILE", stateKeyFile]);
  await assertAnswer(new Map(files), timeoutMs).catch((error: unknown) => {
    throw error instanceof CredentialFileError ? unusable(error.problems) : error;
  });
}

/** The credentials of every configured service. Throws one error that names every file that can't be used. */
export function loadCredentials(
  env: EnvConfig,
  report?: (key: DomainKey) => CredentialReport,
): ReadonlyMap<DomainKey, ServiceCredentials> {
  const credentials = new Map<DomainKey, ServiceCredentials>();
  const problems: string[] = [];
  for (const key of getActiveDomains(env)) {
    try {
      credentials.set(key, serviceCredentials(manifestEntry(key), env, report?.(key)));
    } catch (error) {
      if (!(error instanceof CredentialFileError)) throw error;
      problems.push(...error.problems);
    }
  }
  if (problems.length > 0) throw unusable(problems);
  return credentials;
}
