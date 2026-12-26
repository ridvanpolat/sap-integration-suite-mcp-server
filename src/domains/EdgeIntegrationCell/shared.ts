/**
 * src/domains/EdgeIntegrationCell/shared.ts
 *
 * Paths, enums and helpers shared by the EdgeIntegrationCell tool groups.
 */

import { z } from "zod";
import type { EnvConfig } from "../../config/env.js";
import { fileIn, FileText } from "../../core/base64.js";
import { hexKeyValue, odataKey } from "../../core/odata.js";
import type { ToolContext } from "../../core/tools.js";
import { ToolInputError, type McpToolResult } from "../../core/errors.js";

// ---------------------------------------------------------------------------
// Base Paths & Path Resolution
// ---------------------------------------------------------------------------

export const EIC_PATHS = {
  COMPONENTS_JOBS: "/local/api/eic/v1",
  LOCAL_CORE: "/local/api/v1",
} as const;

/**
 * Root of the partner directory. SAP publishes it twice (docs/adr/0015): at the edge host for
 * reading, and through its cloud access, where SAP_EIC_URL names a runtime location, with changes.
 */
export function partnerDirectoryRoot(config: EnvConfig | undefined, change = false): string {
  if (/\/location\/[^/]+/.test(config?.eic.url ?? "")) return "/api/v1";
  if (!change) return EIC_PATHS.LOCAL_CORE;
  throw new ToolInputError(
    "SAP offers the partner directory at the edge host for reading only. Changes go through SAP's cloud access: SAP_EIC_URL=https://<API host>/location/<runtime location>, which serves the partner directory alone.",
    "NOT_AVAILABLE",
  );
}

// ---------------------------------------------------------------------------
// Enums & Constants from Generated Metadata
// ---------------------------------------------------------------------------

export const EicQueryableEntities = [
  "Components",
  "Jobs",
  "MessageProcessingLogs",
  "MessagingQueues",
  "DataStores",
  "DataStoreEntries",
  "Variables",
  "AlternativePartners",
  "AuthorizedUsers",
  "BinaryParameters",
  "StringParameters",
  "Partners",
] as const;

export type EicQueryableEntity = (typeof EicQueryableEntities)[number];

export const ActionIds = [
  "CleanupDiagnostics",
  "CleanupDataStoreEntries",
  "EdgeUpdateExpiringRefreshTokens",
  "CleanupMonitoringData",
  "ConsolidateMPLAggregationData",
  "CleanupTraceEntries",
  "UpdateMplStatus",
  "CALMDataTransferCommand",
] as const;

// ---------------------------------------------------------------------------
// Partner Directory Schema & Types
// ---------------------------------------------------------------------------

export const PartnerDirectorySchema = {
  action: z
    .enum([
      "list_partners",
      "delete_partner",
      "list_alternative_partners",
      "get_alternative_partner",
      "create_alternative_partner",
      "update_alternative_partner",
      "delete_alternative_partner",
      "list_authorized_users",
      "get_authorized_user",
      "create_authorized_user",
      "update_authorized_user",
      "delete_authorized_user",
      "list_string_parameters",
      "get_string_parameter",
      "create_string_parameter",
      "update_string_parameter",
      "delete_string_parameter",
      "list_binary_parameters",
      "get_binary_parameter",
      "create_binary_parameter",
      "update_binary_parameter",
      "delete_binary_parameter",
    ])
    .describe("Action on partner directory"),
  pid: z.string().optional().describe("Partner ID (Pid)"),
  user: z.string().optional().describe("Authorized user name"),
  agency: z.string().optional().describe("Agency for alternative partner"),
  scheme: z.string().optional().describe("Scheme for alternative partner"),
  id: z.string().optional().describe("Identification / Parameter ID"),
  hexagency: z.string().optional().describe("Hexagency key, as list_alternative_partners shows it"),
  hexscheme: z.string().optional().describe("Hexscheme key, as list_alternative_partners shows it"),
  hexid: z.string().optional().describe("Hexid key, as list_alternative_partners shows it"),
  value: z.string().optional().describe("Parameter value. For a binary parameter, its content in base64"),
  contentType: z.string().optional().describe("Content type for binary parameter"),
  filter: z.string().optional().describe("OData $filter expression"),
  select: z.string().optional().describe("OData $select property names"),
  orderBy: z.string().optional().describe("OData $orderby expression"),
  top: z.number().int().min(1).max(50).optional().describe("Max items to return"),
  skip: z.number().int().min(0).optional().describe("Items to skip"),
};

export type PartnerDirArgs = {
  action: string;
  pid?: string;
  user?: string;
  agency?: string;
  scheme?: string;
  id?: string;
  hexagency?: string;
  hexscheme?: string;
  hexid?: string;
  value?: string;
  contentType?: string;
  filter?: string;
  select?: string;
  orderBy?: string;
  top?: number;
  skip?: number;
};

/** The query options of a list. A change doesn't look at them, so that its plan can say that they don't count. */
export function queryOptions(args: {
  readonly filter?: string | undefined;
  readonly select?: string | undefined;
  readonly expand?: string | undefined;
  readonly orderBy?: string | undefined;
  readonly top?: number | undefined;
  readonly skip?: number | undefined;
  readonly count?: boolean | undefined;
}): Record<string, string | number | boolean> {
  const { filter, select, expand, orderBy, top, skip, count } = args;
  return {
    ...(filter && { $filter: filter }),
    ...(select && { $select: select }),
    ...(expand && { $expand: expand }),
    ...(orderBy && { $orderby: orderBy }),
    ...(top !== undefined && { $top: top }),
    ...(skip !== undefined && { $skip: skip }),
    ...(count !== undefined && { $count: count }),
  };
}

function alternativePartnerKey(args: PartnerDirArgs): string {
  return odataKey({
    Hexagency: hexKeyValue("hexagency", args.hexagency ?? ""),
    Hexscheme: hexKeyValue("hexscheme", args.hexscheme ?? ""),
    Hexid: hexKeyValue("hexid", args.hexid ?? ""),
  });
}

async function handlePartnerUsersAndAlt(ctx: ToolContext, base: string, args: PartnerDirArgs): Promise<McpToolResult> {
  const client = ctx.client;
  const hasAltKey = () => Boolean(args.hexagency && args.hexscheme && args.hexid);
  switch (args.action) {
    case "list_partners":
      return ctx.ok((await client.get(`${base}/Partners`)).data);
    case "delete_partner":
      if (!args.pid) return ctx.fail("INVALID_REQUEST", "pid is required");
      await client.delete(`${base}/Partners${odataKey(args.pid)}`);
      return ctx.ok({ success: true, deletedPartner: args.pid });
    case "list_alternative_partners": {
      const res = await client.get(`${base}/AlternativePartners`, queryOptions(args));
      return ctx.ok(res.data, res.hasMore);
    }
    case "get_alternative_partner":
      if (!hasAltKey()) return ctx.fail("INVALID_REQUEST", "hexagency, hexscheme, hexid required");
      return ctx.ok((await client.get(`${base}/AlternativePartners${alternativePartnerKey(args)}`)).data);
    case "create_alternative_partner":
      if (!args.agency || !args.scheme || !args.id || !args.pid)
        return ctx.fail("INVALID_REQUEST", "agency, scheme, id, pid required");
      return ctx.ok(
        (
          await client.post(`${base}/AlternativePartners`, {
            Agency: args.agency,
            Scheme: args.scheme,
            Id: args.id,
            Pid: args.pid,
          })
        ).data,
      );
    case "update_alternative_partner":
      if (!hasAltKey() || !args.pid) return ctx.fail("INVALID_REQUEST", "hexagency, hexscheme, hexid, pid required");
      return ctx.ok(
        (await client.put(`${base}/AlternativePartners${alternativePartnerKey(args)}`, { Pid: args.pid })).data || {
          success: true,
        },
      );
    case "delete_alternative_partner":
      if (!hasAltKey()) return ctx.fail("INVALID_REQUEST", "hexagency, hexscheme, hexid required");
      await client.delete(`${base}/AlternativePartners${alternativePartnerKey(args)}`);
      return ctx.ok({ success: true, deleted: true });
    case "list_authorized_users": {
      const res = await client.get(`${base}/AuthorizedUsers`, queryOptions(args));
      return ctx.ok(res.data, res.hasMore);
    }
    case "get_authorized_user":
      if (!args.user) return ctx.fail("INVALID_REQUEST", "user is required");
      return ctx.ok((await client.get(`${base}/AuthorizedUsers${odataKey(args.user)}`)).data);
    case "create_authorized_user":
      if (!args.user || !args.pid) return ctx.fail("INVALID_REQUEST", "user and pid required");
      return ctx.ok((await client.post(`${base}/AuthorizedUsers`, { User: args.user, Pid: args.pid })).data);
    case "update_authorized_user":
      if (!args.user || !args.pid) return ctx.fail("INVALID_REQUEST", "user and pid required");
      return ctx.ok(
        (await client.put(`${base}/AuthorizedUsers${odataKey(args.user)}`, { Pid: args.pid })).data || {
          success: true,
        },
      );
    case "delete_authorized_user":
      if (!args.user) return ctx.fail("INVALID_REQUEST", "user is required");
      await client.delete(`${base}/AuthorizedUsers${odataKey(args.user)}`);
      return ctx.ok({ success: true, deletedUser: args.user });
    default:
      return ctx.fail("INVALID_REQUEST", `Unknown action: ${String(args.action)}`);
  }
}

/** SAP takes base64 only (`BinaryParameter.Value`). */
function binaryValue(value: string): FileText {
  const file = fileIn(value);
  if (!file) throw new ToolInputError("The value of a binary parameter has to be base64, and this one isn't.");
  return new FileText(value, file);
}

async function handleParameters(ctx: ToolContext, base: string, args: PartnerDirArgs): Promise<McpToolResult> {
  const client = ctx.client;
  const hasKey = Boolean(args.pid && args.id);
  const key = () => odataKey({ Pid: args.pid ?? "", Id: args.id ?? "" });
  switch (args.action) {
    case "list_string_parameters": {
      const res = await client.get(`${base}/StringParameters`, queryOptions(args));
      return ctx.ok(res.data, res.hasMore);
    }
    case "get_string_parameter":
      if (!hasKey) return ctx.fail("INVALID_REQUEST", "pid and id required");
      return ctx.ok((await client.get(`${base}/StringParameters${key()}`)).data);
    case "create_string_parameter":
      if (!args.pid || !args.id || args.value === undefined)
        return ctx.fail("INVALID_REQUEST", "pid, id, value required");
      return ctx.ok(
        (await client.post(`${base}/StringParameters`, { Pid: args.pid, Id: args.id, Value: args.value })).data,
      );
    case "update_string_parameter":
      if (!hasKey || args.value === undefined) return ctx.fail("INVALID_REQUEST", "pid, id, value required");
      return ctx.ok(
        (await client.put(`${base}/StringParameters${key()}`, { Value: args.value })).data || { success: true },
      );
    case "delete_string_parameter":
      if (!hasKey) return ctx.fail("INVALID_REQUEST", "pid and id required");
      await client.delete(`${base}/StringParameters${key()}`);
      return ctx.ok({ success: true, deletedParameter: args.id });
    case "list_binary_parameters": {
      const res = await client.get(`${base}/BinaryParameters`, queryOptions(args));
      return ctx.ok(res.data, res.hasMore);
    }
    case "get_binary_parameter":
      if (!hasKey) return ctx.fail("INVALID_REQUEST", "pid and id required");
      return ctx.ok((await client.get(`${base}/BinaryParameters${key()}`)).data);
    case "create_binary_parameter":
      if (!args.pid || !args.id || !args.contentType || args.value === undefined) {
        return ctx.fail("INVALID_REQUEST", "pid, id, contentType, value required");
      }
      return ctx.ok(
        (
          await client.post(`${base}/BinaryParameters`, {
            Pid: args.pid,
            Id: args.id,
            ContentType: args.contentType,
            Value: binaryValue(args.value),
          })
        ).data,
      );
    case "update_binary_parameter": {
      if (!hasKey) return ctx.fail("INVALID_REQUEST", "pid and id required");
      const body: Record<string, string | FileText> = {};
      if (args.contentType) body["ContentType"] = args.contentType;
      if (args.value !== undefined) body["Value"] = binaryValue(args.value);
      return ctx.ok((await client.put(`${base}/BinaryParameters${key()}`, body)).data || { success: true });
    }
    case "delete_binary_parameter":
      if (!hasKey) return ctx.fail("INVALID_REQUEST", "pid and id required");
      await client.delete(`${base}/BinaryParameters${key()}`);
      return ctx.ok({ success: true, deletedBinaryParameter: args.id });
    default:
      return ctx.fail("INVALID_REQUEST", `Unknown action: ${String(args.action)}`);
  }
}

export async function handlePartnerDirectoryAction(ctx: ToolContext, args: PartnerDirArgs): Promise<McpToolResult> {
  const base = partnerDirectoryRoot(ctx.config, !/^(list|get)_/.test(args.action));
  if (args.action.includes("parameter")) return handleParameters(ctx, base, args);
  return handlePartnerUsersAndAlt(ctx, base, args);
}
