/**
 * src/domains/CloudIntegration/tools/content-change.ts
 *
 * One change of an artifact, from the arguments of a call to the request that SAP gets, and what differs in the artifact
 * afterwards (docs/adr/0023). Until that request everything here only reads.
 */

import { z } from "zod";
import type { RequestOptions, SapClient } from "../../../core/apiClient.js";
import { FileText } from "../../../core/base64.js";
import { differenceOf } from "../../../core/change-plan/difference.js";
import { ifThere, type StateReader } from "../../../core/change-plan/state.js";
import { HASH_FORM } from "../../../core/content-hash.js";
import { errorCodeOf, SapApiError, ToolInputError, toErrorResult } from "../../../core/errors.js";
import { odataKey, odataString } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import type { ZipFile } from "../../../core/zip.js";
import { artifactPath, readArtifact, type SavedArtifact } from "./artifact-files.js";
import {
  CHANGEABLE,
  checkedText,
  checkNewValue,
  checkParameter,
  newResource,
  resourceAt,
  type Resource,
} from "./content-rules.js";
import { compact } from "./diagnostics-support.js";
import { changesOf, factsOf, type FileChange, type FileFacts } from "./file-changes.js";
import { describeParameter } from "./flow-content.js";
import type { Row } from "./flow-endpoints.js";

export const CHANGES = [
  "create",
  "add_resource",
  "replace_resource",
  "delete_resource",
  "set_parameter",
  "save_version",
] as const;

export const changeInput = {
  action: z.enum(CHANGES).describe("What to change"),
  artifactType: z.enum(CHANGEABLE).describe("Kind of the artifact"),
  artifactId: z.string().min(1).max(200).describe("Technical ID of the artifact"),
  expectedContentHash: z
    .string()
    .regex(HASH_FORM, "64 hexadecimal digits")
    .optional()
    .describe("content_hash of the artifact as you have read it (required, except for create)"),
  packageId: z.string().min(1).optional().describe("Package for the new artifact (required for create)"),
  name: z.string().min(1).optional().describe("Display name of the new artifact, if it isn't the ID (create)"),
  path: z
    .string()
    .min(1)
    .optional()
    .describe("Path of the file, as the list of files shows it (required for replace_resource and delete_resource)"),
  fileName: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Name of the new file with its ending, e.g. enrich.groovy; SAP picks the folder (required for add_resource)",
    ),
  content: z
    .string()
    .min(1)
    .optional()
    .describe("The whole text of the file (required for add_resource and replace_resource)"),
  parameter: z.string().min(1).optional().describe("Name of the externalized parameter (required for set_parameter)"),
  value: z.string().max(10_000).optional().describe("New value of the parameter (required for set_parameter)"),
  newVersion: z
    .string()
    .regex(/^\d{1,9}\.\d{1,9}\.\d{1,9}$/, "Three numbers with dots, e.g. 1.0.6")
    .optional()
    .describe("Number of the version to save, e.g. 1.0.6 (required for save_version)"),
};

export type ChangeArgs = z.infer<z.ZodObject<typeof changeInput>>;

const NEEDED: Readonly<Record<ChangeArgs["action"], ReadonlyArray<keyof ChangeArgs>>> = {
  create: ["packageId"],
  add_resource: ["expectedContentHash", "fileName", "content"],
  replace_resource: ["expectedContentHash", "path", "content"],
  delete_resource: ["expectedContentHash", "path"],
  set_parameter: ["expectedContentHash", "parameter", "value"],
  save_version: ["expectedContentHash", "newVersion"],
};

/** Reads only what the action needs, because a plan names the arguments that a call has for nothing. */
function need<K extends keyof ChangeArgs>(args: ChangeArgs, name: K): NonNullable<ChangeArgs[K]> {
  const value = args[name];
  if (value === undefined) throw new ToolInputError(`${name} is required for ${args.action}`);
  return value;
}

/** What can be said about a call without a request to SAP. */
function checkArguments(args: ChangeArgs): void {
  for (const name of NEEDED[args.action]) need(args, name);
  if (args.action !== "set_parameter") return;
  if (args.artifactType !== "integration_flow") {
    throw new ToolInputError("Only integration flows have externalized parameters.");
  }
  checkParameter(need(args, "parameter"), need(args, "value"));
}

export const artifactOf = ({ artifactType: type, artifactId: id }: ChangeArgs): SavedArtifact => ({
  type,
  id,
  version: "active",
});

// ---------------------------------------------------------------------------
// The artifact as it is
// ---------------------------------------------------------------------------

const NOT_ALLOWED = "This deployment may not change this package. MCP_WRITE_PACKAGES names those that it may.";
const CHANGED =
  "The artifact has changed since you have read it, so nothing was changed. Read it again, and decide again what to do.";
const NO_CONTENT =
  "SAP doesn't hand out the content of this artifact, which is so for packages that can only be configured. Nobody could tell what a change does to it, so it can't be changed here.";
const NO_HASH = "A file name in this artifact has a control character, so it can't be changed here.";

interface Current {
  readonly packageId: string;
  readonly savedVersion: unknown;
  readonly files: readonly ZipFile[];
  readonly hash: string;
}

/** Whether the artifacts of a package may be changed. */
export type PackageRule = (packageId: string) => boolean;

/** Nothing is downloaded from a package that isn't allowed. */
async function readCurrent(client: SapClient, args: ChangeArgs, isAllowed: PackageRule): Promise<Current> {
  const expected = need(args, "expectedContentHash");
  const artifact = artifactOf(args);
  const { data } = await client.get<Row | null>(artifactPath(artifact));
  const { PackageId: packageId, Version: savedVersion } = data ?? {};
  if (typeof packageId !== "string" || !isAllowed(packageId)) {
    throw new ToolInputError(NOT_ALLOWED, "FORBIDDEN_BY_PROFILE");
  }
  const { files, hash } = await readArtifact(client, artifact).catch((error: unknown) => {
    if (error instanceof SapApiError && error.status === 400) throw new ToolInputError(NO_CONTENT, "NOT_AVAILABLE");
    throw error;
  });
  if (hash === undefined) throw new ToolInputError(NO_HASH, "NOT_AVAILABLE");
  if (hash !== expected) throw new ToolInputError(CHANGED, "CONTENT_CHANGED");
  return { packageId, savedVersion, files, hash };
}

// ---------------------------------------------------------------------------
// The change
// ---------------------------------------------------------------------------

/** What SAP gets, and how to tell afterwards that it did what it should. */
interface Change {
  readonly request: RequestOptions;
  /** Whether the change is about the file at this path. */
  readonly isAbout: (path: string) => boolean;
  /** The file as it should be then. */
  readonly content?: Buffer;
  /** Its text now and then. */
  readonly texts?: readonly [before: string, after: string];
  /** The parameter as it is now. */
  readonly parameter?: object | undefined;
  readonly notes?: readonly string[];
}

const linked = (saved: string, { name, type, referencedType }: Resource) => ({
  path: `${saved}/$links/Resources${odataKey({ Name: name, ResourceType: type })}`,
  ...(referencedType && { query: { ReferencedResourceType: referencedType } }),
});

const asFile = (content: Buffer) => new FileText(content.toString("base64"), content);

/** The parameter that a call names, as SAP has it now. */
async function parameterOf(args: ChangeArgs, client: SapClient): Promise<Row | undefined> {
  const { items } = await readCollection<Row>(client, `${artifactPath(artifactOf(args))}/Configurations`);
  return items.find((entry) => entry["ParameterKey"] === args.parameter);
}

async function parameterChange(args: ChangeArgs, client: SapClient, saved: string): Promise<Change> {
  const [name, value] = [need(args, "parameter"), need(args, "value")];
  const row = await parameterOf(args, client);
  const parameter = row && describeParameter(row);
  if (!parameter) throw new ToolInputError("The integration flow has no externalized parameter with this name.");
  const { ParameterValue: before } = row;
  if (before === value) throw new ToolInputError("The parameter has this value already.");
  return {
    request: {
      method: "PUT",
      path: `${saved}/$links/Configurations${odataKey(name)}`,
      body: { ParameterValue: value },
    },
    isAbout: (path) => /(?:^|\/)parameters\.prop$/.test(path),
    parameter,
    notes: checkNewValue(value, parameter, typeof before === "string" ? before : ""),
  };
}

const SAVE_AS_VERSION: Readonly<Record<ChangeArgs["artifactType"], string>> = {
  integration_flow: "/api/v1/IntegrationDesigntimeArtifactSaveAsVersion",
  script_collection: "/api/v1/ScriptCollectionDesigntimeArtifactSaveAsVersion",
};

/** The change that a call asks for, of an artifact that is there. */
async function changeOf(args: ChangeArgs, { files }: Current, client: SapClient): Promise<Change> {
  const { action, artifactType, artifactId } = args;
  const saved = artifactPath(artifactOf(args));
  switch (action) {
    case "add_resource": {
      const { name, type } = newResource(need(args, "fileName"), files, artifactType);
      const { content, text, notes } = checkedText(need(args, "content"));
      const body = { Name: name, ResourceType: type, ResourceContent: asFile(content) };
      return {
        request: { method: "POST", path: `${saved}/Resources`, body },
        isAbout: (path) => path.slice(path.lastIndexOf("/") + 1) === name,
        content,
        texts: ["", text],
        notes,
      };
    }
    case "replace_resource": {
      const path = need(args, "path");
      const { resource, isMarked, text: before } = resourceAt(path, files, artifactType);
      const { content, text, notes } = checkedText(need(args, "content"), before, isMarked);
      if (text === before) throw new ToolInputError("The file has this text already, so there is nothing to change.");
      return {
        request: { method: "PUT", ...linked(saved, resource), body: { ResourceContent: asFile(content) } },
        isAbout: (other) => other === path,
        content,
        texts: [before, text],
        notes,
      };
    }
    case "delete_resource": {
      const path = need(args, "path");
      const { resource, text } = resourceAt(path, files, artifactType);
      return {
        request: { method: "DELETE", ...linked(saved, resource) },
        isAbout: (other) => other === path,
        // Of an empty file there are no lines to show.
        ...(text === "" ? { notes: ["The file is empty."] } : { texts: [text, ""] }),
      };
    }
    case "set_parameter":
      return parameterChange(args, client, saved);
    case "save_version": {
      const query = { Id: odataString(artifactId), SaveAsVersion: odataString(need(args, "newVersion")) };
      return {
        request: { method: "POST", path: SAVE_AS_VERSION[artifactType], query },
        isAbout: (path) => /(?:^|\/)MANIFEST\.MF$/i.test(path),
      };
    }
    case "create":
      throw new Error("There is nothing to change in an artifact that isn't there");
  }
}

/** SAP's rule for names. IDs get a narrower one here, because SAP documents none. */
const NAME = /^[A-Za-z_][A-Za-z0-9_ .-]{0,199}$/;
const ID = /^[A-Za-z_][A-Za-z0-9_.-]{0,199}$/;

async function creationOf(args: ChangeArgs, client: SapClient, isAllowed: PackageRule): Promise<Change> {
  const packageId = need(args, "packageId");
  if (!isAllowed(packageId)) throw new ToolInputError(NOT_ALLOWED, "FORBIDDEN_BY_PROFILE");
  const { artifactId: id, name = id } = args;
  if (!ID.test(id) || !NAME.test(name) || id.endsWith(".") || name.endsWith(".")) {
    throw new ToolInputError(
      'An ID or a name starts with a letter or "_", has letters from A to Z, digits, "_", "-" and ".", and doesn\'t end with ".". A name can have spaces as well.',
    );
  }
  const saved = artifactPath(artifactOf(args));
  if (await ifThere(client.get(saved))) throw new ToolInputError("There is an artifact with this ID already.");
  const collection = saved.slice(0, saved.indexOf("("));
  return {
    request: { method: "POST", path: collection, body: { Name: name, Id: id, PackageId: packageId } },
    isAbout: () => true,
  };
}

/** The request that a call sends, with what it needs afterwards. The files themselves can be forgotten then. */
export interface Prepared {
  readonly change: Change;
  readonly packageId: string;
  /** Missing for an artifact that isn't there yet. */
  readonly before?: { readonly hash: string; readonly files: readonly FileFacts[]; readonly savedVersion: unknown };
}

/** Checks a call against what is in SAP. Refuses one that this deployment doesn't allow. */
export async function prepare(args: ChangeArgs, client: SapClient, isAllowed: PackageRule): Promise<Prepared> {
  checkArguments(args);
  if (args.action === "create") {
    const change = await creationOf(args, client, isAllowed);
    return { change, packageId: need(args, "packageId") };
  }
  const current = await readCurrent(client, args, isAllowed);
  const { packageId, hash, savedVersion } = current;
  return {
    change: await changeOf(args, current, client),
    packageId,
    before: { hash, files: factsOf(current.files), savedVersion },
  };
}

// ---------------------------------------------------------------------------
// Afterwards
// ---------------------------------------------------------------------------

const NOT_YET =
  "SAP has accepted the change and doesn't show it yet. Read the artifact later to see it, and to get the hash for the next change.";
const NOT_IN_ARCHIVE =
  "SAP has the new value of the parameter. The archive with the content of the artifact doesn't show it, so the content hash is the same as before.";
const SAME_VERSION =
  "The content hash is the same as before. In a new version it should be another one, because its manifest names the version. So SAP may not show the version yet.";
const NOT_NAMED = "The file that this call is about isn't among those that differ now.";
const MORE = "More files differ than the one that this call is about. SAP or somebody else has changed them.";
const OTHER_BYTES = "SAP has stored the file, but not byte for byte as it was sent.";

export interface After {
  /** Missing when SAP doesn't show the change yet, or can't be asked. */
  readonly hash?: string | undefined;
  /** Everything that differs, whoever has changed it. Missing for a new artifact. */
  readonly files?: readonly FileChange[] | undefined;
  readonly notes: readonly string[];
}

/** Reads the artifact once more. The change has been made by then, so nothing here makes the call fail. */
export async function readAfter(client: SapClient, args: ChangeArgs, { change, before }: Prepared): Promise<After> {
  const { notes = [], isAbout, content } = change;
  let found;
  let hasValue = false;
  try {
    found = await readArtifact(client, artifactOf(args));
    if (args.action === "set_parameter" && found.hash === before?.hash) {
      hasValue = (await parameterOf(args, client))?.["ParameterValue"] === args.value;
    }
  } catch (error) {
    const code = errorCodeOf(toErrorResult(error));
    return { notes: [...notes, `SAP has accepted the change. The artifact couldn't be read again: ${code}.`] };
  }
  const { files, hash } = found;
  if (hash === undefined) return { notes: [...notes, NO_HASH] };
  if (!before) return { hash, notes };
  if (hash === before.hash) {
    if (args.action === "save_version") return { hash, files: [], notes: [...notes, SAME_VERSION] };
    if (hasValue) return { hash, files: [], notes: [...notes, NOT_IN_ARCHIVE] };
    return { notes: [...notes, NOT_YET] };
  }
  const differing = changesOf(factsOf(files), before.files);
  const about = differing.filter(({ path }) => isAbout(path));
  // Not the first of that name: another folder can have one as well.
  const stored = files.find(({ path }) => path === about[0]?.path)?.content;
  return {
    hash,
    files: differing,
    notes: [
      ...notes,
      ...(about.length === 0 && differing.length > 0 ? [NOT_NAMED] : []),
      ...(differing.length > about.length ? [MORE] : []),
      ...(content && stored && !stored.equals(content) ? [OTHER_BYTES] : []),
    ],
  };
}

// ---------------------------------------------------------------------------
// For a plan
// ---------------------------------------------------------------------------

/** What a change meets, and what it does to a file. */
export const contentState: StateReader = async ({ args, client }) => {
  // The tool has refused a package that isn't allowed by then. SAP's answers are those that it got.
  const { change, packageId, before } = await prepare(args as unknown as ChangeArgs, client, () => true);
  const { texts, parameter, notes = [] } = change;
  // Compared now, so that nobody can approve a change that is too long to be shown.
  const difference = texts && differenceOf(...texts);
  const masked = "In the lines that go, secrets are masked. The new text is shown as it was sent.";
  return {
    state: {
      checked: true,
      exists: before !== undefined,
      ...(before && { content_hash: before.hash }),
      untrusted: compact({ package_id: packageId, saved_version: before?.savedVersion, parameter }),
    },
    note: notes.length > 0 ? notes.join(" ") : undefined,
    details: {
      "What it does to the file": () => ({ difference: difference?.text, ...(difference?.masked && { note: masked }) }),
    },
  };
};
