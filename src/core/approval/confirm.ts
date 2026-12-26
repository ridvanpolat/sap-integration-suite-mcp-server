/**
 * src/core/approval/confirm.ts
 *
 * MCP_APPROVAL=confirm: the client asks its user (docs/adr/0021, section 4). That protects people from
 * surprises and proves nothing, because the client answers for the person.
 */

import { randomBytes, randomUUID } from "node:crypto";
import {
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { STATE_KEY_BYTES, type ApprovalConfig } from "../../config/approval.js";
import { classifyAccess, describeAction } from "../access.js";
import { observe, shownFields } from "../change-plan/plan.js";
import {
  CredentialFileError,
  FileSource,
  fixedSource,
  singleLine,
  type CredentialReport,
  type CredentialSource,
} from "../credentials/source.js";
import { ToolInputError } from "../errors.js";
import type { Dialog } from "./dialog.js";
import type { ApprovalCheck, ApprovalRecord, EndedByGate, HeldApproval, ProposedChange } from "./gate.js";
import { questionText } from "./question.js";
import { UsedIds } from "./used-ids.js";

/** How long an answer counts, from the question on. */
const VALID_SECONDS = 600;
const QUESTION = "approval";

/** What the client holds between the question and the answer. It can read it, and can't change it. */
interface AskedState {
  readonly id: string;
  readonly digest: string;
  /** In milliseconds. The signature ends at the same time, but doesn't say when that is. */
  readonly expiresAt: number;
}

type Key = string | Uint8Array;

/** The key that every replica shares. A process that serves one client over STDIO makes its own. */
export function stateKeySource(
  { stateKey, stateKeyFile }: Pick<ApprovalConfig, "stateKey" | "stateKeyFile">,
  transport: "stdio" | "streamable-http",
  report: CredentialReport,
): CredentialSource<Key> {
  if (stateKey !== undefined) return fixedSource(stateKey);
  if (stateKeyFile !== undefined) {
    const variable = "MCP_STATE_KEY_FILE";
    const parse = (texts: ReadonlyMap<string, string>) => {
      const key = singleLine(texts, variable) ?? "";
      if (Buffer.byteLength(key) >= STATE_KEY_BYTES) return key;
      throw new CredentialFileError([`${variable}: the key takes ${STATE_KEY_BYTES} bytes or more`]);
    };
    return new FileSource<Key>(new Map([[variable, stateKeyFile]]), parse, { report });
  }
  if (transport === "stdio") return fixedSource(randomBytes(STATE_KEY_BYTES));
  throw new Error("MCP_APPROVAL=confirm needs MCP_STATE_KEY or MCP_STATE_KEY_FILE with the HTTP transport");
}

/** An answer counts only for the client and the user who were asked. */
function askedParty({ mcpReq, http }: ServerContext): string {
  const { clientId, extra } = http?.authInfo ?? {};
  return JSON.stringify([mcpReq.method, extra?.["issuer"], clientId, extra?.["subject"]]);
}

const invalid = (message: string) => new ToolInputError(message, "APPROVAL_INVALID");

export class ConfirmCheck implements ApprovalCheck {
  readonly mode = "confirm";
  private readonly used = new UsedIds();
  private codec: { readonly key: Key; readonly codec: RequestStateCodec<AskedState> } | undefined;

  constructor(private readonly key: CredentialSource<Key>) {}

  async check(change: ProposedChange, request: string): Promise<HeldApproval | EndedByGate> {
    const dialog = change.request?.dialog;
    const answered = dialog?.context.mcpReq.requestState<string>();
    if (dialog && answered !== undefined) return this.answer(dialog, answered, request);
    if (dialog?.canAsk) return this.ask(change, dialog, request);
    const text =
      "This server asks the user before every change, and this client can't show questions. Nothing was changed.";
    throw new ToolInputError(text, "APPROVAL_REQUIRED");
  }

  private async ask({ call }: ProposedChange, { context }: Dialog, request: string): Promise<EndedByGate> {
    const { definition, args, service, source } = call;
    const observation = await observe(call);
    if ("refused" in observation) return { answer: observation.refused };
    const { impact, note } = await observation.impact();
    const asked: ApprovalRecord = {
      mode: "confirm",
      id: randomUUID(),
      digest: `${request}.${observation.stateDigest}`,
    };
    const message = questionText({
      source,
      service,
      tool: definition.name,
      action: describeAction(definition.access, args),
      access: classifyAccess(definition.access, args),
      args: shownFields(args, definition),
      observation,
      impact,
      impactNote: note,
    });
    const expiresAt = Date.now() + VALID_SECONDS * 1000;
    const answer = inputRequired({
      requestState: await (await this.currentCodec()).mint({ id: asked.id, digest: asked.digest, expiresAt }, context),
      inputRequests: {
        [QUESTION]: inputRequired.elicit({ message, requestedSchema: { type: "object", properties: {} } }),
      },
    });
    return { answer, asked };
  }

  private async answer({ context }: Dialog, answered: string, request: string): Promise<HeldApproval> {
    const { id, digest, expiresAt } = await (
      await this.currentCodec()
    )
      .verify(answered, context)
      .catch((error: unknown) => {
        const expired = error instanceof Error && error.message === "expired";
        throw invalid(
          expired
            ? "The question was asked too long ago. Call the tool again without the answer to be asked again."
            : "The answer doesn't belong to a question that this server asked this caller.",
        );
      });
    if (!digest.startsWith(`${request}.`)) throw invalid("The user was asked about another change.");
    const reservation = this.used.reserve(id, Date.now() + VALID_SECONDS * 1000);
    if (!reservation) throw invalid("The answer was used already. Every change needs its own.");
    const reply = inputResponse(context.mcpReq.inputResponses, QUESTION);
    if (reply.kind === "elicit" && reply.action === "accept") {
      return { record: { mode: "confirm", id, digest }, reservation, expiresAt };
    }
    if (reply.kind !== "elicit") {
      reservation.release();
      throw invalid("The answer of the user is missing.");
    }
    // A no is final. Whoever thinks better of it is asked again.
    reservation.use();
    throw new ToolInputError(
      reply.action === "decline"
        ? "The user declined the change. Nothing was changed."
        : "The user closed the question without an answer. Nothing was changed.",
      "APPROVAL_DECLINED",
    );
  }

  /** A key from a file can be replaced at any time. Questions that are open then have to be asked again. */
  private async currentCodec(): Promise<RequestStateCodec<AskedState>> {
    await this.key.refresh({ ifChanged: true });
    const key = this.key.current;
    if (this.codec?.key !== key) {
      const codec = createRequestStateCodec<AskedState>({ key, ttlSeconds: VALID_SECONDS, bind: askedParty });
      this.codec = { key, codec };
    }
    return this.codec.codec;
  }
}
