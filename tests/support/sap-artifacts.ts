/**
 * tests/support/sap-artifacts.ts
 *
 * Stand-in for the saved integration flows and script collections of a tenant. It carries out the changes that SAP
 * publishes (specs/CloudIntegration/IntegrationContent.yaml), so a test can look at what became of the files.
 */

import type { StubResponder } from "../characterization/harness.js";
import { sapError } from "./sap-message-log.js";
import { zipOf } from "./zip.js";

export type Files = Record<string, string | Buffer>;

export interface StoredArtifact {
  readonly packageId: string;
  version: string;
  files: Files;
  parameters: Record<string, string>;
  /** What SAP hands out, if that isn't what it has: it needs time after a change. */
  shown?: Files;
}

/** Where SAP keeps a new file, by its type. */
const FOLDERS: Readonly<Record<string, string>> = {
  groovy: "script",
  js: "script",
  xslt: "mapping",
  mmap: "mapping",
  opmap: "mapping",
  xsd: "xsd",
  wsdl: "wsdl",
  edmx: "edmx",
};
const RESOURCES = "src/main/resources/";
const PARAMETERS = `${RESOURCES}parameters.prop`;
const MANIFEST = "META-INF/MANIFEST.MF";

const manifest = (version: string) => `Bundle-Version: ${version}\n`;
const quoted = (text: string | null) => /^'(.*)'$/.exec(text ?? "")?.[1]?.replaceAll("''", "'") ?? "";

export const flowWith = (files: Files = {}, more: Partial<StoredArtifact> = {}): StoredArtifact => ({
  packageId: "acme",
  version: "1.0.7",
  files: { [MANIFEST]: manifest("1.0.7"), ...files },
  parameters: {},
  ...more,
});

export interface SapArtifactsOptions {
  /** Answers a request before the stand-in does. */
  readonly before?: StubResponder;
  /** Runs after a change, for whatever else happens in SAP. */
  readonly afterChange?: (artifact: StoredArtifact) => void;
}

/** By kind and ID, such as `Integration acme_orders` or `ScriptCollection acme_scripts`. */
export class SapArtifacts {
  /** The requests that changed something, or should have. */
  readonly changes: Array<{ readonly method: string; readonly path: string; readonly body?: unknown }> = [];
  options: SapArtifactsOptions = {};

  constructor(readonly artifacts: Record<string, StoredArtifact>) {}

  readonly respond: StubResponder = (request) => {
    const { method, url, body } = request;
    const path = decodeURIComponent(url.pathname).replace(/^\/api\/v1\//, "");
    const query = decodeURIComponent(url.search.replaceAll("+", " "));
    const sent = body === undefined ? undefined : (JSON.parse(body) as Record<string, string>);
    if (method !== "GET") this.changes.push({ method, path: path + query, ...(sent && { body: sent }) });
    const own = this.options.before?.(request);
    if (own) return own;

    const [, kind = "", id, rest = ""] =
      /^(Integration|ScriptCollection)DesigntimeArtifacts?(?:\(Id='([^']*)',Version='active'\))?(.*)$/.exec(path) ?? [];
    if (!kind) return undefined;
    if (rest === "SaveAsVersion") {
      return this.change(this.artifacts[`${kind} ${quoted(url.searchParams.get("Id"))}`], 200, (artifact) => {
        artifact.version = quoted(url.searchParams.get("SaveAsVersion"));
        artifact.files[MANIFEST] = manifest(artifact.version);
      });
    }
    if (id === undefined) return this.create(kind, sent);
    const artifact = this.artifacts[`${kind} ${id}`];
    if (!artifact) return sapError(404, "Not found");
    if (method === "GET") {
      if (rest === "/$value") return new Response(Uint8Array.from(this.archive(artifact)));
      if (rest === "/Configurations") {
        const results = Object.entries(artifact.parameters).map(([name, value]) => ({
          ParameterKey: name,
          ParameterValue: value,
          DataType: "xsd:string",
        }));
        return Response.json({ d: { results } });
      }
      return Response.json({ d: { Id: id, Name: id, PackageId: artifact.packageId, Version: artifact.version } });
    }
    const [, parameter] = /^\/\$links\/Configurations\('(.*)'\)$/.exec(rest) ?? [];
    if (parameter !== undefined) {
      return this.change(artifact, 202, () => {
        artifact.parameters[parameter.replaceAll("''", "'")] = sent?.["ParameterValue"] ?? "";
        const lines = Object.entries(artifact.parameters).map(([name, value]) => `${name}=${value}\n`);
        artifact.files[PARAMETERS] = lines.join("");
      });
    }
    return this.resource(artifact, method, rest, url, sent);
  };

  private create(kind: string, sent: Record<string, string> = {}): Response {
    const { Id = "", PackageId = "" } = sent;
    const key = `${kind} ${Id}`;
    if (this.artifacts[key]) return sapError(500, "There is one already");
    this.artifacts[key] = flowWith({}, { packageId: PackageId, version: "1.0.0" });
    return this.change(this.artifacts[key], 201, () => undefined);
  }

  private resource(
    artifact: StoredArtifact,
    method: string,
    rest: string,
    url: URL,
    sent: Record<string, string> = {},
  ): Response {
    const content = Buffer.from(sent["ResourceContent"] ?? "", "base64");
    const pathOf = (name: string, type: string, referenced: string | null | undefined) =>
      `${RESOURCES}${referenced ?? FOLDERS[type]}/${name}`;
    if (method === "POST" && rest === "/Resources") {
      const { Name = "", ResourceType = "", ReferencedResourceType } = sent;
      const path = pathOf(Name, ResourceType, ReferencedResourceType);
      if (artifact.files[path] !== undefined) return sapError(409, "There is one already");
      return this.change(artifact, 201, () => (artifact.files[path] = content));
    }
    const [, name, type = ""] = /^\/\$links\/Resources\(Name='(.*)',ResourceType='(\w+)'\)$/.exec(rest) ?? [];
    if (name === undefined) return sapError(400, "No such operation");
    const path = pathOf(name.replaceAll("''", "'"), type, url.searchParams.get("ReferencedResourceType"));
    if (artifact.files[path] === undefined) return sapError(404, "Not found");
    if (method === "PUT") return this.change(artifact, 202, () => (artifact.files[path] = content));
    return this.change(artifact, 200, () => delete artifact.files[path]);
  }

  private change(artifact: StoredArtifact | undefined, status: number, apply: (artifact: StoredArtifact) => unknown) {
    if (!artifact) return sapError(404, "Not found");
    apply(artifact);
    this.options.afterChange?.(artifact);
    return new Response(status === 201 ? JSON.stringify({ d: {} }) : null, {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  private archive({ files, shown = files }: StoredArtifact): Buffer {
    return zipOf(Object.entries(shown).map(([path, content]) => ({ path, content })));
  }
}
