/**
 * src/config/content.ts
 *
 * What a deployment may do with the content of artifacts, such as scripts (docs/adr/0022 and 0023). Whoever can write a
 * script and deploy the flow can run code in the tenant, so changing content takes three settings, and a deployment that
 * could do both without a person doesn't start.
 */

import { z } from "zod";
import { isAllowed, type AllowedTools } from "../core/access.js";
import { envBoolean, envList } from "./shared.js";

export const CONTENT_CHANGE_TOOL = "sap_cpi_change_artifact_content";
const DEPLOY = { tool: "sap_cpi_manage_designtime_artifact", action: "deploy" } as const;

/** Exact, so that nobody expects a placeholder to work, or a semicolon to stand between two. */
const PACKAGE_ID = /^[^\s\p{Other}*?;]{1,200}$/u;

export const ContentEnvSchema = z.object({
  /** Show the files of artifacts (off by default). */
  reads: envBoolean(false),
  /** Change them (off by default). */
  writes: envBoolean(false),
  /** IDs of the packages whose artifacts can be changed. */
  packages: envList().superRefine((entries, ctx) => {
    for (const [index, entry] of entries.entries()) {
      if (PACKAGE_ID.test(entry)) continue;
      // By its position, never its text.
      const message = `MCP_WRITE_PACKAGES takes IDs of packages without placeholders, with commas between them. Entry ${index + 1} isn't one`;
      ctx.addIssue({ code: "custom", message });
    }
  }),
});

export type ContentConfig = z.infer<typeof ContentEnvSchema>;

export const contentEnv = (e: Record<string, string | undefined>) => ({
  reads: e["MCP_ALLOW_CONTENT_READS"],
  writes: e["MCP_ALLOW_CONTENT_WRITES"],
  packages: e["MCP_WRITE_PACKAGES"],
});

interface Deployment {
  readonly content: ContentConfig;
  readonly deployment: { readonly landscape?: string | undefined };
  readonly approval: { readonly mode: string };
  readonly toolProfile: string;
  readonly allowedTools?: AllowedTools | undefined;
}

/** Whether the deployment lets agents change content. One that only plans doesn't. */
export const changesContent = ({ content, toolProfile, allowedTools }: Omit<Deployment, "deployment" | "approval">) =>
  content.writes && toolProfile !== "read-only" && (!allowedTools || allowedTools.has(CONTENT_CHANGE_TOOL));

/**
 * Tools of other services that change what runs without a deployment: a value that a flow reads while it runs can be the
 * style sheet of a mapping, and a step of a formula or a transformation of an object can hold JavaScript.
 */
const CHANGES_AT_RUNTIME = [
  {
    service: "eic",
    tool: "sap_eic_manage_partner_directory",
    actions: [
      "create_string_parameter",
      "update_string_parameter",
      "create_binary_parameter",
      "update_binary_parameter",
    ],
  },
  { service: "oc", tool: "sap_oc_manage_formula", actions: ["create", "update"] },
  { service: "oc", tool: "sap_oc_manage_vdr", actions: ["create_transformation"] },
] as const;

/** Those that a deployment offers together with changes of content, and without a person's approval. */
export function changesAtRuntime(
  config: Omit<Deployment, "deployment"> & Readonly<Record<"eic" | "oc", { readonly url?: string | undefined }>>,
): string[] {
  if (!changesContent(config) || config.approval.mode !== "off") return [];
  return CHANGES_AT_RUNTIME.filter(
    ({ service, tool, actions }) =>
      config[service].url && actions.some((action) => isAllowed(config.allowedTools, tool, action)),
  ).map(({ tool }) => tool);
}

/** Why a deployment that is set to change content must not start: the setting, and a sentence. */
export function contentProblems(config: Deployment): ReadonlyArray<readonly [field: string, message: string]> {
  const { content, deployment, approval, allowedTools } = config;
  if (!content.writes) return [];
  const problems: Array<readonly [string, string]> = [];
  if (content.packages.length === 0) {
    problems.push(["packages", "MCP_ALLOW_CONTENT_WRITES needs MCP_WRITE_PACKAGES, the packages that may be changed"]);
  }
  if (deployment.landscape !== "dev" && deployment.landscape !== "test") {
    problems.push(["writes", "MCP_ALLOW_CONTENT_WRITES needs MCP_LANDSCAPE=dev or MCP_LANDSCAPE=test"]);
  }
  const deploys = isAllowed(allowedTools, DEPLOY.tool, DEPLOY.action);
  if (approval.mode === "off" && deploys && changesContent(config)) {
    const message = `this deployment could write a script and deploy it without a person. Leave ${DEPLOY.tool}:${DEPLOY.action} out with MCP_ALLOWED_TOOLS, or set MCP_APPROVAL to confirm or grant`;
    problems.push(["writes", message]);
  }
  return problems;
}
