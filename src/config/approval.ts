/**
 * src/config/approval.ts
 *
 * Whether a change needs a person's approval (docs/adr/0021, section 3), and what it takes to check one.
 */

import { isAbsolute } from "node:path";
import { z } from "zod";
import { secureUrl } from "./shared.js";

/** The key signs what a client holds between a question and its answer. */
export const STATE_KEY_BYTES = 32;

export const ApprovalEnvSchema = z
  .object({
    mode: z.enum(["off", "confirm", "grant"], "MCP_APPROVAL is off, confirm or grant").optional(),
    /** `iss` of the approvals that count. */
    issuer: secureUrl("MCP_APPROVAL_ISSUER").optional(),
    /** Discovered from the issuer's metadata when absent. */
    jwksUri: secureUrl("MCP_APPROVAL_JWKS_URI").optional(),
    stateKey: z
      .string()
      .refine(
        (key) => Buffer.byteLength(key) >= STATE_KEY_BYTES,
        `MCP_STATE_KEY takes ${STATE_KEY_BYTES} bytes or more`,
      )
      .optional(),
    stateKeyFile: z.string().refine(isAbsolute, "MCP_STATE_KEY_FILE takes the absolute path of a file").optional(),
  })
  .superRefine(({ mode, issuer, jwksUri, stateKey, stateKeyFile }, ctx) => {
    const issue = (field: string, message: string) => ctx.addIssue({ code: "custom", path: [field], message });
    // Somebody who sets one of these expects that changes need an approval.
    if (mode === undefined && (issuer ?? jwksUri ?? stateKey ?? stateKeyFile) !== undefined) {
      issue("mode", "MCP_APPROVAL isn't set, so no change would need an approval. Set it to confirm, grant or off");
    }
    if (mode === "grant" && issuer === undefined) issue("issuer", "MCP_APPROVAL=grant needs MCP_APPROVAL_ISSUER");
    if (stateKey !== undefined && stateKeyFile !== undefined) {
      issue("stateKey", "Set MCP_STATE_KEY or MCP_STATE_KEY_FILE, not both");
    }
  })
  .transform(({ mode = "off", ...rest }) => ({ mode, ...rest }));

export type ApprovalConfig = z.infer<typeof ApprovalEnvSchema>;

export const approvalEnv = (e: Record<string, string | undefined>) => ({
  mode: e["MCP_APPROVAL"] || undefined,
  issuer: e["MCP_APPROVAL_ISSUER"] || undefined,
  jwksUri: e["MCP_APPROVAL_JWKS_URI"] || undefined,
  stateKey: e["MCP_STATE_KEY"] || undefined,
  stateKeyFile: e["MCP_STATE_KEY_FILE"] || undefined,
});
