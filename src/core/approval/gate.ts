/**
 * src/core/approval/gate.ts
 *
 * Lets a change through only with a person's approval (docs/adr/0021, sections 3 to 6). There is one gate for
 * the process, because an approval works once. A deployment without approvals has none.
 */

import type { CallToolResult, InputRequiredResult } from "@modelcontextprotocol/server";
import type { EnvConfig } from "../../config/env.js";
import type { IdentifiedRequest } from "../caller.js";
import { observe, requestDigest, type ChangeCall } from "../change-plan/plan.js";
import { STATE_CHANGED, type ChangeState } from "../change-plan/state.js";
import { errorCodeOf, ToolInputError } from "../errors.js";
import type { Logger } from "../logger.js";
import { ConfirmCheck, stateKeySource } from "./confirm.js";
import { GrantCheck } from "./grant.js";
import type { Reservation } from "./used-ids.js";

/** What the records of a change say about its approval. */
export interface ApprovalRecord {
  readonly mode: "confirm" | "grant";
  readonly id: string;
  readonly digest: string;
  /** Who approved, and who vouches for that. Only `grant` proves it. */
  readonly approver?: string;
  readonly issuer?: string;
  readonly ticket?: string;
}

export interface ProposedChange {
  readonly call: ChangeCall;
  readonly request: IdentifiedRequest | undefined;
}

/** An approval that fits the change and hasn't been used. This call holds it. */
export interface HeldApproval {
  readonly record: ApprovalRecord;
  readonly reservation: Reservation;
  /** Reading the state takes time. From this time on, the approval doesn't count any more. */
  readonly expiresAt: number;
  /** What SAP has, which is what was approved. Known once the state has been read. */
  readonly state?: ChangeState;
}

export type ToolAnswer = CallToolResult | InputRequiredResult;

export const isQuestion = (answer: ToolAnswer): answer is InputRequiredResult =>
  answer["resultType"] === "input_required";

/** The call ends here. `asked`: with a question to the user. */
export interface EndedByGate {
  readonly answer: ToolAnswer;
  readonly asked?: ApprovalRecord;
}

/** How a mode looks for the approval of a change. It throws a ToolInputError when there is none that counts. */
export interface ApprovalCheck {
  readonly mode: ApprovalRecord["mode"];
  /** `request`: the first half of the change's digest. */
  check(change: ProposedChange, request: string): Promise<HeldApproval | EndedByGate>;
}

const TOO_LATE = "The approval has expired while SAP was being read. Nothing was changed.";

export class ApprovalGate {
  constructor(private readonly approvals: ApprovalCheck) {}

  /**
   * Call it right before a change. Nothing but reads has gone to SAP when it is done. The caller uses the
   * approval up when the change starts, and releases it when the change doesn't.
   */
  async decide(change: ProposedChange): Promise<HeldApproval | EndedByGate> {
    const held = await this.approvals.check(change, requestDigest(change.call));
    if ("answer" in held) return held;
    try {
      const observed = await observe(change.call);
      if ("refused" in observed) {
        held.reservation.release();
        return { answer: observed.refused };
      }
      if (!held.record.digest.endsWith(`.${observed.stateDigest}`))
        throw new ToolInputError(STATE_CHANGED, "PLAN_STALE");
      if (Date.now() >= held.expiresAt) throw new ToolInputError(TOO_LATE, "APPROVAL_INVALID");
      return { ...held, state: observed.state };
    } catch (error) {
      held.reservation.release();
      throw error;
    }
  }

  /** The error of the protocol that a client gets instead of the answer, if it can't be asked. */
  errorFor(answer: ToolAnswer, request: IdentifiedRequest | undefined): Error | undefined {
    if (this.approvals.mode !== "confirm" || isQuestion(answer)) return undefined;
    if (!answer.isError || errorCodeOf(answer) !== "APPROVAL_REQUIRED") return undefined;
    return request?.dialog?.cannotAsk?.("This server asks the user before every change");
  }
}

/** How clients reach this process. */
export interface InboundAccess {
  readonly transport: "stdio" | "streamable-http";
  /** Without it nobody signs in. */
  readonly auth?:
    | {
        /** The public URL of this server. */
        readonly resourceUrl: string;
        readonly clockToleranceSeconds: number;
      }
    | undefined;
}

/** Throws when the deployment can't check the approvals that it asks for: it must not start then. */
export function createApprovalGate(
  { approval }: Pick<EnvConfig, "approval">,
  { transport, auth }: InboundAccess,
  logger: Logger,
): ApprovalGate | undefined {
  if (approval.mode === "off") return undefined;
  if (approval.mode === "confirm") {
    const key = stateKeySource(approval, transport, (state, message) =>
      logger[state === "replaced" ? "info" : "warn"]("approval.state_key", { state, message }),
    );
    return new ApprovalGate(new ConfirmCheck(key));
  }
  if (!auth) {
    throw new Error(
      "MCP_APPROVAL=grant needs the HTTP transport with MCP_AUTH_ISSUER. Where nobody signs in, the server can't tell the caller from the person who approves.",
    );
  }
  const { issuer, jwksUri } = approval;
  if (issuer === undefined) throw new Error("MCP_APPROVAL=grant needs MCP_APPROVAL_ISSUER");
  return new ApprovalGate(
    new GrantCheck({
      issuer,
      jwksUri,
      audience: auth.resourceUrl,
      clockToleranceSeconds: auth.clockToleranceSeconds,
      onKeysUnavailable: (error) => logger.warn("approval.keys", { state: "unavailable", message: error.message }),
    }),
  );
}
