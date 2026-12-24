/**
 * tests/core/access-and-redaction.test.ts
 *
 * Access classification, scope hierarchy, the per-call authorization step and
 * the redaction helpers.
 */

import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  DEFAULT_SCOPES,
  classifyAccess,
  deriveAnnotations,
  expandScopes,
  scopeSatisfied,
  type AccessSpec,
} from "../../src/core/access.js";
import { authorizeCall, DEFAULT_TOOL_POLICY, runToolCall, defineTool } from "../../src/core/tools.js";
import { REDACTED, isSensitiveKey, redactSensitive, redactUrl, sanitizeHeaders } from "../../src/core/redaction.js";
import type { SapApiClient } from "../../src/core/apiClient.js";

const actionSpec: AccessSpec = { field: "action", actions: { get: "read", create: "write", delete: "destructive" } };

describe("access classification", () => {
  it("classifies by dispatch field and fails safe for unknown actions", () => {
    expect(classifyAccess(actionSpec, { action: "get" })).toBe("read");
    expect(classifyAccess(actionSpec, { action: "delete" })).toBe("destructive");
    expect(classifyAccess(actionSpec, { action: "unknown" })).toBe("destructive");
    expect(classifyAccess(actionSpec, {})).toBe("destructive");
    // Names that every object has are no actions of the tool.
    for (const action of ["constructor", "toString", "__proto__"]) {
      expect(classifyAccess(actionSpec, { action }), action).toBe("destructive");
    }
  });

  it("derives annotations", () => {
    expect(deriveAnnotations({ level: "read" })).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(deriveAnnotations(actionSpec, { idempotent: false, openWorld: true })).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(deriveAnnotations({ level: "write" })).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it("applies the scope hierarchy destructive ⊇ write ⊇ read", () => {
    expect(expandScopes(["sap.destructive"], DEFAULT_SCOPES).sort()).toEqual([
      "sap.destructive",
      "sap.read",
      "sap.write",
    ]);
    expect(scopeSatisfied("read", ["sap.write"], DEFAULT_SCOPES)).toBe(true);
    expect(scopeSatisfied("write", ["sap.read"], DEFAULT_SCOPES)).toBe(false);
    expect(scopeSatisfied("destructive", ["sap.write"], DEFAULT_SCOPES)).toBe(false);
    expect(scopeSatisfied("destructive", ["sap.destructive"], DEFAULT_SCOPES)).toBe(true);
  });
});

describe("per-call authorization", () => {
  const readOnly = { ...DEFAULT_TOOL_POLICY, profile: "read-only" as const };
  const scoped = { ...DEFAULT_TOOL_POLICY, enforceScopes: true };

  it("blocks non-read calls in the read-only profile", () => {
    expect(authorizeCall("t", "read", "get", readOnly, undefined)).toBeUndefined();
    expect(authorizeCall("t", "write", "create", readOnly, undefined)?.content[0]?.text).toMatch(
      /^\[FORBIDDEN_BY_PROFILE\]/,
    );
  });

  it("requires the scope of the classified level when scopes are enforced", () => {
    expect(authorizeCall("t", "read", undefined, scoped, ["sap.read"])).toBeUndefined();
    expect(authorizeCall("t", "destructive", "delete", scoped, ["sap.write"])?.content[0]?.text).toContain(
      '"sap.destructive"',
    );
    expect(authorizeCall("t", "read", undefined, scoped, undefined)?.content[0]?.text).toMatch(
      /^\[INSUFFICIENT_SCOPE\]/,
    );
  });

  it("rejects before resolving the client or calling the handler", async () => {
    let resolved = 0;
    let called = 0;
    const tool = defineTool({
      name: "t",
      description: "d",
      inputSchema: { action: z.string() },
      identifiers: {},
      access: actionSpec,
      handler: () => {
        called++;
        return Promise.resolve({ content: [] });
      },
    });
    const result = await runToolCall(
      tool,
      { action: "delete" },
      {},
      {
        resolveClient: () => {
          resolved++;
          return {} as SapApiClient;
        },
        policy: readOnly,
      },
    );
    expect(result.isError).toBe(true);
    expect(resolved).toBe(0);
    expect(called).toBe(0);
  });
});

describe("the structured form of a result", () => {
  const tool = defineTool({
    name: "t",
    description: "d",
    inputSchema: {},
    identifiers: {},
    access: { level: "read" },
    redactKeys: ["pin"],
    handler: (_args, ctx) => {
      const found = { user: "shop", password: "hunter2", pin: "1234" };
      return Promise.resolve(ctx.ok(found, { structured: { item: { untrusted: found } } }));
    },
  });
  const deps = { resolveClient: () => ({}) as SapApiClient };
  const call = (redactSecrets: boolean) =>
    runToolCall(tool, {}, {}, { ...deps, policy: { ...DEFAULT_TOOL_POLICY, redactSecrets } });

  it("masks what the text masks, also in a tool that declares its schema", async () => {
    const masked = { user: "shop", password: REDACTED, pin: REDACTED };
    const result = await call(true);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(masked, null, 2) }]);
    expect(result.structuredContent).toEqual({ source: {}, item: { untrusted: masked } });
  });

  it("shows the values when the operator switched masking off", async () => {
    expect(JSON.stringify((await call(false)).structuredContent)).toContain("hunter2");
  });
});

describe("redaction", () => {
  it.each([
    ["password", true],
    ["oauth.api.secret", true],
    ["oauth.user.refresh_token", true],
    ["app_key", true],
    ["client_secret", true],
    ["apiKey", true],
    ["TokenUrl", false],
    ["token_type", false],
    ["$skiptoken", false],
    ["nextPageToken", false],
    ["apiKeyName", false],
    ["name", false],
    ["UserCredentials", false],
  ])("isSensitiveKey(%s) = %s", (key, expected) => {
    expect(isSensitiveKey(key)).toBe(expected);
  });

  it("masks nested values and extra keys without mutating the input", () => {
    const input = { a: { password: "p", list: [{ value: "v", name: "n" }] }, empty: { secret: "" } };
    const out = redactSensitive(input, { extraKeys: ["value"] });
    expect(out).toEqual({ a: { password: REDACTED, list: [{ value: REDACTED, name: "n" }] }, empty: { secret: "" } });
    expect(input.a.password).toBe("p");
    expect(redactSensitive(input, { enabled: false })).toBe(input);
  });

  it("redacts URLs and headers", () => {
    expect(redactUrl("https://u:p@host.test/a/b?x=1&y=2&x=3")).toBe("/a/b?x=…&y=…");
    expect(redactUrl("https://host.test/a", { keepOrigin: true })).toBe("https://host.test/a");
    expect(redactUrl("not a url")).toBe("[unparseable URL]");
    expect(sanitizeHeaders({ Authorization: "Bearer x", Accept: "a" })).toEqual({
      Authorization: REDACTED,
      Accept: "a",
    });
  });
});
