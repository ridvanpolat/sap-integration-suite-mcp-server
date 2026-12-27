/**
 * src/domains/CloudIntegration/tools/content-changing.ts
 *
 * sap_cpi_change_artifact_content: one change of an integration flow or a script collection (docs/adr/0023). Offered only
 * with MCP_ALLOW_CONTENT_WRITES=true, and made only in the packages of MCP_WRITE_PACKAGES.
 */

import { z } from "zod";
import { CONTENT_CHANGE_TOOL } from "../../../config/content.js";
import { sapObject, usedBy } from "../../../core/agent-audit/identifiers.js";
import { CONTENT_HASH, fileHash } from "../../../core/content-hash.js";
import { ToolInputError } from "../../../core/errors.js";
import { itemSchema, toolOutputSchema, untrustedSchema, untrustedTexts, type DataFor } from "../../../core/results.js";
import { defineTool } from "../../../core/tools.js";
import { maybeDone } from "../../../core/unknown-outcome.js";
import { artifactName, artifactPath } from "./artifact-files.js";
import {
  artifactOf,
  changeInput,
  CHANGES,
  contentState,
  prepare,
  readAfter,
  type After,
  type ChangeArgs,
  type Prepared,
} from "./content-change.js";
import { CHANGEABLE } from "./content-rules.js";
import { compact } from "./diagnostics-support.js";
import { FILE_CHANGES } from "./file-changes.js";
import { calls, notYetShownBy } from "./not-yet-shown.js";

/** Files that a result names. A call changes one, and SAP perhaps a few others with it. */
const MAX_FILES = 100;

const changedSchema = itemSchema(
  z.object({
    action: z.enum(CHANGES),
    artifact_type: z.enum(CHANGEABLE),
    content_hash: z
      .string()
      .nullable()
      .describe(
        "The artifact as it is now, for the next change. Null when SAP doesn't show the change yet; notes say why",
      ),
    content_hash_format: z.literal(CONTENT_HASH),
    previous_content_hash: z.string().optional().describe("The artifact before this change"),
    changed_files: z
      .array(
        z.object({
          change: z.enum(FILE_CHANGES),
          bytes: z.int().optional(),
          sha256: z.string().optional(),
          untrusted: untrustedSchema("path"),
        }),
      )
      .optional()
      .describe("Every file that differs from before, whoever has changed it"),
    notes: z.array(z.string()).optional(),
    untrusted: untrustedSchema("package_id", "artifact_id", "path", "file_name", "parameter", "new_version"),
  }),
  {},
);

/** What the call was about. It looks at no argument that the action doesn't use. */
const namedBy = (args: ChangeArgs) => {
  const { action } = args;
  return {
    path: action === "replace_resource" || action === "delete_resource" ? args.path : undefined,
    fileName: action === "add_resource" ? args.fileName : undefined,
    parameter: action === "set_parameter" ? args.parameter : undefined,
    newVersion: action === "save_version" ? args.newVersion : undefined,
  };
};

/** The result, as text and as `structuredContent`. */
function resultOf(args: ChangeArgs, { packageId, before }: Prepared, { hash, files, notes: found }: After) {
  const { action, artifactType, artifactId } = args;
  const named = namedBy(args);
  const shown = files?.slice(0, MAX_FILES);
  const notes = [
    ...found,
    ...(files && files.length > MAX_FILES ? [`${files.length} files differ. The first ${MAX_FILES} are named.`] : []),
  ];
  const text = {
    ...compact({ action, artifactType, artifactId, packageId, ...named }),
    contentHash: hash ? { format: CONTENT_HASH, value: hash } : null,
    ...compact({
      previousContentHash: before?.hash,
      changedFiles: shown?.map(({ path, change, file }) =>
        compact({ path, change, bytes: file?.bytes, sha256: file?.sha256 }),
      ),
      notes: notes.length > 0 ? notes : undefined,
    }),
  };
  const structured: DataFor<typeof changedSchema> = {
    item: {
      action,
      artifact_type: artifactType,
      content_hash: hash ?? null,
      content_hash_format: CONTENT_HASH,
      previous_content_hash: before?.hash,
      changed_files: shown?.map(({ path, change, file }) => ({
        change,
        bytes: file?.bytes,
        sha256: file?.sha256,
        untrusted: untrustedTexts({ path }),
      })),
      notes: notes.length > 0 ? notes : undefined,
      untrusted: untrustedTexts({
        package_id: packageId,
        artifact_id: artifactId,
        path: named.path,
        file_name: named.fileName,
        parameter: named.parameter,
        new_version: named.newVersion,
      }),
    },
  };
  return { text, structured };
}

const NOT_SHOWN_YET =
  "This server has sent a change of this artifact a moment ago, and SAP still shows the content from before. To change that could undo the first change, so nothing was changed. Read the artifact again in a minute or two.";
const MAYBE_CHANGED =
  "SAP may have made this change all the same. Read the artifact before you go on: if its content isn't as before, it has.";
const WAIT = " If it is as before, this server takes the next change of it after two minutes.";

const EXISTING = ["add_resource", "replace_resource", "delete_resource", "set_parameter", "save_version"];

export const contentChangingTools = [
  defineTool({
    name: CONTENT_CHANGE_TOOL,
    description:
      "Changes the saved content of an integration flow or a script collection, one change per call: creates an empty artifact, adds, replaces or deletes a script, mapping or schema, sets the value of an externalized parameter, or saves a version. Messages are processed by what is deployed, so nothing changes for them before somebody deploys the artifact. Every action except create needs expectedContentHash, the content_hash that you got when you read the artifact, and is refused if the content has changed since. The result has the hash for the next change and names every file that differs. Send the whole text of a file, and never one with masked secrets in it.",
    access: {
      field: "action",
      content: "writes",
      actions: {
        create: "write",
        add_resource: "write",
        // SAP doesn't say whether the last saved version keeps the old text.
        replace_resource: "destructive",
        delete_resource: "destructive",
        set_parameter: "write",
        save_version: "write",
      },
    },
    changes: Object.fromEntries(CHANGES.map((action) => [action, contentState])),
    inputSchema: changeInput,
    outputSchema: toolOutputSchema(changedSchema),
    identifiers: {
      artifactType: "targets.artifact_type",
      artifactId: artifactName,
      expectedContentHash: usedBy({ action: EXISTING }, "targets.content_hash"),
      packageId: usedBy({ action: ["create"] }, sapObject.package),
      path: usedBy({ action: ["replace_resource", "delete_resource"] }, "targets.path"),
      fileName: usedBy({ action: ["add_resource"] }, "targets.file_name"),
      parameter: usedBy({ action: ["set_parameter"] }, "targets.parameter"),
      newVersion: usedBy({ action: ["save_version"] }, "targets.new_version"),
    },
    textArguments: ["content"],
    sapRequests: {
      "`create`": "3",
      "`add_resource`, `replace_resource`, `delete_resource` or `save_version`": "4",
      "`set_parameter`": "5",
      "In addition, for a parameter whose new value isn't in the content of the artifact": "1",
    },
    handler: (args, ctx) => {
      const { client, config } = ctx;
      const artifact = artifactPath(artifactOf(args));
      const notYetShown = notYetShownBy(config);
      return calls.run(artifact, async () => {
        const prepared = await prepare(args, client, (id) => {
          // Also of a package that may not be changed.
          ctx.record({ [sapObject.package]: id });
          return config?.content.packages.includes(id) === true;
        });
        const { change, before } = prepared;
        if (before && notYetShown.has(artifact, before.hash))
          throw new ToolInputError(NOT_SHOWN_YET, "CONTENT_CHANGED");
        if (change.content) {
          ctx.record({
            "targets.file_bytes": String(change.content.length),
            "targets.file_sha256": fileHash({ path: "", content: change.content }),
          });
        }
        // Nobody can undo a new version by changing the content that it was made from, so the next change doesn't wait.
        const newVersion = args.action === "save_version" ? args.newVersion : undefined;
        try {
          await client.request(change.request);
        } catch (error) {
          const isHeld = before !== undefined && newVersion === undefined;
          const answer = maybeDone(error, ctx.request, isHeld ? MAYBE_CHANGED + WAIT : MAYBE_CHANGED);
          if (!answer) throw error;
          if (before) notYetShown.add(artifact, before.hash, newVersion);
          return answer;
        }
        const after = await readAfter(client, args, prepared);
        const isShown = after.hash !== undefined && (newVersion === undefined || after.hash !== before?.hash);
        if (before && !isShown) notYetShown.add(artifact, before.hash, newVersion);
        else notYetShown.delete(artifact);
        ctx.record({ "targets.new_content_hash": after.hash });
        const { text, structured } = resultOf(args, prepared, after);
        return ctx.ok(text, { structured });
      });
    },
  }),
];
