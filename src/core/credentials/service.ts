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
  CredentialFileError,
  FileSource,
  fixedSource,
  singleLine,
  type CredentialReport,
  type CredentialSource,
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

/** Values from the environment are used as they are, others through a source that reads their files. */
function sourceOf<T>(
  files: Readonly<Record<string, string | undefined>>,
  parse: (texts: FileTexts, current?: T) => T,
  report?: CredentialReport,
): CredentialSource<T> {
  const paths = new Map(Object.entries(files).flatMap(([name, path]) => (path ? [[name, path] as const] : [])));
  return paths.size > 0 ? new FileSource(paths, parse, { report }) : fixedSource(parse(new Map()));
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
  const files = {
    [names.id]: clientIdFile,
    [names.secret]: clientSecretFile,
    [names.cert]: clientCertFile,
    [names.key]: clientKeyFile,
  };
  const parse = (texts: FileTexts, current?: OAuthClient): OAuthClient => {
    const id = singleLine(texts, names.id) ?? clientId ?? "";
    const [cert, key] = [texts.get(names.cert), texts.get(names.key)];
    if (cert !== undefined && key !== undefined) {
      const certificate = clientCertificate({ variable: names.cert, text: cert }, { variable: names.key, text: key });
      const [now, inUse] = [Date.now(), current?.certificate];
      if (
        inUse &&
        certificateState(certificate, now) === "not_yet_valid" &&
        certificateState(inUse, now) !== "expired"
      ) {
        const from = certificate.validFrom.toISOString();
        throw new CredentialFileError([`${names.cert}: the certificate isn't valid before ${from}`]);
      }
      return { clientId: id, certificate };
    }
    return { clientId: id, clientSecret: singleLine(texts, names.secret) ?? clientSecret ?? "" };
  };
  const client = sourceOf(files, parse, report);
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
  const secrets = sourceOf({ [names.user]: userSecretFile, [names.org]: orgSecretFile }, parse, report);
  return { ...none, auth: { type: "open-connectors", secrets }, refresh: () => secrets.refresh() };
}

/** Throws a CredentialFileError when a file can't be used. */
export function serviceCredentials(entry: DomainEntry, env: EnvConfig, report?: CredentialReport): ServiceCredentials {
  const block = domainConfig(env, entry);
  return entry.auth === "open-connectors"
    ? openConnectorsCredentials(entry.envPrefix, block, report)
    : oauthCredentials(entry.envPrefix, block, report);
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
  if (problems.length > 0) {
    const lines = problems.map((problem) => `  • ${problem}`).join("\n");
    throw new Error(`Credentials can't be read from their files:\n${lines}`);
  }
  return credentials;
}
