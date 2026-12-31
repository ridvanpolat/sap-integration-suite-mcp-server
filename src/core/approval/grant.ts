/**
 * src/core/approval/grant.ts
 *
 * MCP_APPROVAL=grant: the call carries an approval that an issuer signed (docs/adr/0021, section 5). The
 * issuer is trusted to sign only for a person who has seen the plan. The server checks that the approval is
 * for this change, this caller and this server, and that nobody has used it.
 */

import type { AuthInfo } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import { z } from "zod";
import { DIGEST } from "../change-plan/plan.js";
import { ToolInputError } from "../errors.js";
import { IssuerKeys, loadJose, type KeySet } from "../issuer-keys.js";
import type { ApprovalCheck, HeldApproval, ProposedChange } from "./gate.js";
import { UsedIds } from "./used-ids.js";

/** The approval's place in `_meta` of the call. */
export const APPROVAL_META_KEY = "io.github.ridvanpolat/approval";
/** No other token of the issuer passes for an approval (https://www.rfc-editor.org/rfc/rfc8725#section-3.11). */
export const APPROVAL_TYPE = "change-approval+jwt";
export const MAX_VALIDITY_SECONDS = 15 * 60;

/** A shared secret would let whoever checks an approval also make one. */
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];

/** Each of these ends up in the records. */
const person = z.string().regex(/^[^\p{Other}\p{Line_Separator}\p{Paragraph_Separator}]{1,256}$/u);
const word = z.string().regex(/^[^\s\p{Other}]{1,200}$/u);

const claimsSchema = z.object({
  sub: person,
  client_id: z.string().min(1),
  jti: word,
  iat: z.number(),
  exp: z.number(),
  digest: z.string().regex(DIGEST),
  ticket: word.optional(),
});

const invalid = (message: string) => new ToolInputError(`${message} Nothing was changed.`, "APPROVAL_INVALID");

const NOT_VALID = "The approval isn't one of the issuer that this server trusts, or it was altered.";
const UNAVAILABLE =
  "The approval can't be checked now, because the keys of its issuer can't be fetched. It isn't used up.";

export interface GrantOptions {
  readonly issuer: string;
  readonly jwksUri?: string | undefined;
  /** The public URL of this server. */
  readonly audience: string;
  readonly clockToleranceSeconds: number;
  readonly onKeysUnavailable: (error: Error) => void;
}

export class GrantCheck implements ApprovalCheck {
  readonly mode = "grant";
  private readonly used = new UsedIds();
  private readonly keys: IssuerKeys;
  /** What was used before is not known. */
  private readonly startedAt = Date.now() / 1000;

  constructor(private readonly options: GrantOptions) {
    this.keys = new IssuerKeys(options);
  }

  async check({ request }: ProposedChange, change: string): Promise<HeldApproval> {
    const token = (request?._meta as Record<string, unknown> | undefined)?.[APPROVAL_META_KEY];
    if (token === undefined) {
      const text = `This server makes a change only with the approval of a person. Plan the change with sap_plan_change, have its digest approved, and send the signed approval in _meta as "${APPROVAL_META_KEY}". Nothing was changed.`;
      throw new ToolInputError(text, "APPROVAL_REQUIRED");
    }
    if (typeof token !== "string") throw invalid("The approval isn't a signed token.");

    const { issuer, clockToleranceSeconds: tolerance } = this.options;
    const { sub, client_id, jti, iat, exp, digest, ticket } = this.claimsOf(await this.verify(token));
    // The previous process may have accepted it, with a clock of the issuer that was ahead.
    if (iat <= this.startedAt + tolerance) {
      throw invalid("The approval was issued before this server started, so nobody knows whether it was used.");
    }
    this.checkCaller(request?.authInfo, sub, client_id);
    if (!digest.startsWith(`${change}.`)) {
      throw invalid("The approval is for another change: the tenant, the tool or an argument isn't the one approved.");
    }
    const expiresAt = (exp + tolerance) * 1000;
    const reservation = this.used.reserve(jti, expiresAt + 1000);
    if (!reservation) throw invalid("The approval was used already, or another call is using it.");
    return {
      record: { mode: "grant", id: jti, digest, approver: sub, issuer, ...(ticket !== undefined && { ticket }) },
      reservation,
      expiresAt,
    };
  }

  /** The signature, and what every token of this kind has. */
  private async verify(token: string): Promise<JWTPayload> {
    const { issuer, audience, clockToleranceSeconds } = this.options;
    const { jwtVerify, errors } = await loadJose();
    let keys: KeySet;
    try {
      keys = await this.keys.get();
    } catch (error) {
      throw this.keysUnavailable(error);
    }
    try {
      const { payload } = await jwtVerify(token, keys, {
        typ: APPROVAL_TYPE,
        algorithms: ALGORITHMS,
        issuer,
        audience,
        clockTolerance: clockToleranceSeconds,
        // Also refuses one that was issued in the future.
        maxTokenAge: MAX_VALIDITY_SECONDS,
        requiredClaims: ["exp", "iat"],
      });
      return payload;
    } catch (error) {
      if (error instanceof errors.JWTExpired) throw invalid("The approval has expired.");
      if (error instanceof errors.JWTClaimValidationFailed) {
        if (error.claim === "aud") throw invalid("The approval is for another server.");
        if (error.claim === "iat") throw invalid("The approval has no time of issue, or one in the future.");
      }
      if (error instanceof errors.JOSEError && /^ERR_(JW[ST]_|JOSE_(ALG|NOT)|JWKS_(NO|MULTIPLE)_)/.test(error.code)) {
        throw invalid(NOT_VALID);
      }
      throw this.keysUnavailable(error);
    }
  }

  private keysUnavailable(error: unknown): ToolInputError {
    this.options.onKeysUnavailable(error instanceof Error ? error : new Error(String(error)));
    return invalid(UNAVAILABLE);
  }

  private claimsOf(payload: JWTPayload): z.infer<typeof claimsSchema> {
    // `jwtVerify` is content when this server is one of several.
    if (Array.isArray(payload.aud) && payload.aud.length !== 1)
      throw invalid("The approval isn't for this server alone.");
    const { success, data, error } = claimsSchema.safeParse(payload);
    if (!success) {
      const names = [...new Set(error.issues.map(({ path }) => String(path[0])))];
      throw invalid(`The approval lacks a usable value for ${names.join(", ")}.`);
    }
    // Somebody who acts for a person isn't that person (https://www.rfc-editor.org/rfc/rfc8693#section-4.1).
    if (payload["act"] !== undefined)
      throw invalid("The approval was given on behalf of somebody. A person has to approve.");
    if (data.exp - data.iat > MAX_VALIDITY_SECONDS) throw invalid("The approval is valid for more than 15 minutes.");
    return data;
  }

  /** An agent never approves: neither the client that calls nor the application that signed in. */
  private checkCaller(auth: AuthInfo | undefined, approver: string, client: string): void {
    const { application, programIds } = auth?.extra ?? {};
    if (typeof application !== "string" || client !== application) {
      throw invalid("The approval is for another client than the one that calls.");
    }
    if (!Array.isArray(programIds) || programIds.includes(approver)) {
      throw invalid("The approval comes from the client that uses it. A person has to approve.");
    }
  }
}
