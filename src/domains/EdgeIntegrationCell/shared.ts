/**
 * src/domains/EdgeIntegrationCell/shared.ts
 *
 * Paths, enums and helpers shared by the EdgeIntegrationCell tool groups.
 */

import { z } from "zod/v3";
import { odataKey } from "../../core/odata.js";
import type { ToolContext } from "../../core/tools.js";
import type { McpToolResult } from "../../core/errors.js";

// ---------------------------------------------------------------------------
// Base Paths & Path Resolution
// ---------------------------------------------------------------------------

export const EIC_PATHS = {
  COMPONENTS_JOBS: "/local/api/eic/v1",
  LOCAL_CORE: "/local/api/v1",
  PARTNER_DIRECTORY: "/api/v1",
} as const;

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
  hexagency: z.string().optional().describe("Hexagency key"),
  hexscheme: z.string().optional().describe("Hexscheme key"),
  hexid: z.string().optional().describe("Hexid key"),
  value: z.string().optional().describe("Parameter value"),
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

type Query = Record<string, string | number | undefined>;

function alternativePartnerKey(args: PartnerDirArgs): string {
  return odataKey({ Hexagency: args.hexagency ?? "", Hexscheme: args.hexscheme ?? "", Hexid: args.hexid ?? "" });
}

async function handlePartnerUsersAndAlt(
  ctx: ToolContext,
  base: string,
  args: PartnerDirArgs,
  q: Query,
): Promise<McpToolResult> {
  const client = ctx.client;
  const hasAltKey = Boolean(args.hexagency && args.hexscheme && args.hexid);
  switch (args.action) {
    case "list_partners":
      return ctx.ok((await client.get(`${base}/Partners`)).data);
    case "delete_partner":
      if (!args.pid) return ctx.fail("INVALID_REQUEST", "pid is required");
      await client.delete(`${base}/Partners${odataKey(args.pid)}`);
      return ctx.ok({ success: true, deletedPartner: args.pid });
    case "list_alternative_partners": {
      const res = await client.get(`${base}/AlternativePartners`, q);
      return ctx.ok(res.data, res.hasMore);
    }
    case "get_alternative_partner":
      if (!hasAltKey) return ctx.fail("INVALID_REQUEST", "hexagency, hexscheme, hexid required");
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
      if (!hasAltKey || !args.pid) return ctx.fail("INVALID_REQUEST", "hexagency, hexscheme, hexid, pid required");
      return ctx.ok(
        (await client.put(`${base}/AlternativePartners${alternativePartnerKey(args)}`, { Pid: args.pid })).data || {
          success: true,
        },
      );
    case "delete_alternative_partner":
      if (!hasAltKey) return ctx.fail("INVALID_REQUEST", "hexagency, hexscheme, hexid required");
      await client.delete(`${base}/AlternativePartners${alternativePartnerKey(args)}`);
      return ctx.ok({ success: true, deleted: true });
    case "list_authorized_users": {
      const res = await client.get(`${base}/AuthorizedUsers`, q);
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

async function handleParameters(
  ctx: ToolContext,
  base: string,
  args: PartnerDirArgs,
  q: Query,
): Promise<McpToolResult> {
  const client = ctx.client;
  const hasKey = Boolean(args.pid && args.id);
  const key = () => odataKey({ Pid: args.pid ?? "", Id: args.id ?? "" });
  switch (args.action) {
    case "list_string_parameters": {
      const res = await client.get(`${base}/StringParameters`, q);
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
      const res = await client.get(`${base}/BinaryParameters`, q);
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
            Value: args.value,
          })
        ).data,
      );
    case "update_binary_parameter": {
      if (!hasKey) return ctx.fail("INVALID_REQUEST", "pid and id required");
      const body: Record<string, string> = {};
      if (args.contentType) body["ContentType"] = args.contentType;
      if (args.value !== undefined) body["Value"] = args.value;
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
  const base = EIC_PATHS.PARTNER_DIRECTORY;
  const q: Query = {};
  if (args.filter) q["$filter"] = args.filter;
  if (args.select) q["$select"] = args.select;
  if (args.orderBy) q["$orderby"] = args.orderBy;
  if (args.top !== undefined) q["$top"] = args.top;
  if (args.skip !== undefined) q["$skip"] = args.skip;

  if (args.action.includes("parameter")) {
    return handleParameters(ctx, base, args, q);
  }
  return handlePartnerUsersAndAlt(ctx, base, args, q);
}
