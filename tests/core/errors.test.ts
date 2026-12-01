/**
 * tests/core/errors.test.ts
 *
 * The error model (ADR 0007): stable codes, sanitized messages.
 */

import { describe, it, expect } from "vitest";
import { ERROR_CODES, SapApiError, ToolInputError, errorCodeForStatus, toErrorResult } from "../../src/core/errors.js";
import { ODataInputError } from "../../src/core/odata.js";

function text(result: { content: Array<{ text: string }> }): string {
  return result.content[0]?.text ?? "";
}

describe("error model", () => {
  it.each([
    [400, "UPSTREAM_BAD_REQUEST"],
    [401, "UPSTREAM_UNAUTHORIZED"],
    [403, "UPSTREAM_FORBIDDEN"],
    [404, "UPSTREAM_NOT_FOUND"],
    [409, "UPSTREAM_CONFLICT"],
    [412, "UPSTREAM_CONFLICT"],
    [413, "PAYLOAD_TOO_LARGE"],
    [429, "UPSTREAM_RATE_LIMITED"],
    [502, "UPSTREAM_UNAVAILABLE"],
    [503, "UPSTREAM_UNAVAILABLE"],
    [504, "UPSTREAM_UNAVAILABLE"],
    [500, "UPSTREAM_ERROR"],
    [418, "UPSTREAM_ERROR"],
  ])("maps HTTP %i to %s", (status, code) => {
    expect(errorCodeForStatus(status)).toBe(code);
  });

  it("prefixes every result with a known code", () => {
    const results = [
      toErrorResult(
        new SapApiError({ message: "m", status: 404, statusText: "Not Found", url: "https://x.test/a", method: "GET" }),
      ),
      toErrorResult(new ToolInputError("bad")),
      toErrorResult(new ODataInputError("bad key")),
      toErrorResult(Object.assign(new Error("aborted"), { name: "AbortError" })),
      toErrorResult(new Error("boom")),
      toErrorResult("plain string"),
    ];
    for (const r of results) {
      expect(r.isError).toBe(true);
      const code = /^\[([A-Z_]+)\] /.exec(text(r))?.[1];
      expect(ERROR_CODES).toContain(code);
    }
    expect(text(results[1] as never)).toBe("[INVALID_REQUEST] bad");
    expect(text(results[2] as never)).toBe("[INVALID_REQUEST] bad key");
    expect(text(results[3] as never)).toMatch(/^\[CANCELLED\]/);
    expect(text(results[4] as never)).toBe("[INTERNAL_ERROR] Unexpected error: boom");
  });

  it("keeps the SAP message, masks query values and bounds the body", () => {
    const error = new SapApiError({
      message: "Artifact not found",
      status: 404,
      statusText: "Not Found",
      url: "https://tenant.example.test/api/v1/X?$filter=Name eq 'secret-name'&$top=5",
      method: "GET",
      responseBody: {
        error: { message: { value: "Artifact not found" }, innererror: { trace: "t".repeat(5000), password: "pw-1" } },
      },
    });
    const out = text(toErrorResult(error));
    expect(out).toMatch(/^\[UPSTREAM_NOT_FOUND\] SAP API Error \[404 Not Found\]: Artifact not found/);
    expect(out).toContain("Path: /api/v1/X?$filter=…&$top=…");
    expect(out).not.toContain("secret-name");
    expect(out).not.toContain("tenant.example.test");
    expect(out).not.toContain("pw-1");
    expect(out.length).toBeLessThan(1_800);
  });

  it("honours an explicit code on SapApiError", () => {
    const error = new SapApiError({
      message: "timeout",
      status: 504,
      statusText: "Gateway Timeout",
      url: "https://x.test/",
      method: "GET",
      code: "UPSTREAM_TIMEOUT",
    });
    expect(text(toErrorResult(error))).toMatch(/^\[UPSTREAM_TIMEOUT\]/);
  });
});
