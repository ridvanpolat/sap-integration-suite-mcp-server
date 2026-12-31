/**
 * src/domains/APIManagement/tools/operations.ts
 *
 * sap_apim_get_analytics, sap_apim_manage_certificate_store.
 */

import { usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { defineTool } from "../../../core/tools.js";
import { odataAnd, odataEq, odataKey } from "../../../core/odata.js";
import { APIM_PATHS, resolvePath } from "../shared.js";

export const operationsTools = [
  defineTool({
    name: "sap_apim_get_analytics",
    description:
      "Retrieve API traffic analytics, call volume metrics, error rates, and response latency from SAP API Management.",
    access: { level: "read" },
    inputSchema: {
      metric: z
        .enum(["traffic_summary", "error_rates", "latency_analysis", "proxy_performance"])
        .describe("Type of analytics metric report to retrieve"),
      apiProxy: z.string().optional().describe("Filter analytics by specific API Proxy name"),
      top: z.number().int().min(1).max(50).optional().default(20).describe("Max number of analytic records to return"),
      timeZone: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe("Time zone of the year, month, day and hour in the records (defaults to UTC)"),
    },
    identifiers: { apiProxy: "targets.api_proxy_name" },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const query: Record<string, string | number | undefined> = {
        $top: args.top || 20,
      };

      const proxyFilter = args.apiProxy ? odataEq("ApiProxy", args.apiProxy) : undefined;
      if (proxyFilter) {
        query["$filter"] = proxyFilter;
      }

      switch (args.metric) {
        case "traffic_summary":
          query["$select"] = "ApiProxy,ResponseCode,CallCount,Year,Month,Day,Hour";
          break;
        case "error_rates":
          query["$select"] = "ApiProxy,ResponseCode,Errors,PolicyError,TargetError,CallCount";
          query["$filter"] = odataAnd(proxyFilter, "ResponseCode ge 400");
          break;
        case "latency_analysis":
          query["$select"] = "ApiProxy,ResponseTime,TargetResponseTime,PolicyResponseTime,CallCount";
          break;
        case "proxy_performance":
          query["$select"] = "ApiProxy,ResponseTime,ResponseCode,CallCount,CacheHit";
          break;
      }

      const path = resolvePath(`Results${odataKey(args.timeZone ?? "UTC")}/Set`, APIM_PATHS.ANALYTICS);
      const res = await client.get(path, query);
      return ctx.ok(res.data, res.hasMore);
    },
  }),
  defineTool({
    name: "sap_apim_manage_certificate_store",
    description: "Inspect Keystores, Truststores, and Certificates in SAP API Management.",
    access: { level: "read" },
    inputSchema: {
      action: z
        .enum(["list_stores", "get_store", "list_certificates"])
        .describe("Action to perform on Certificate Stores"),
      storeName: z.string().optional().describe("Name of the Certificate Store (required for get_store)"),
      storeType: z
        .enum(["KeyStore", "TrustStore"])
        .optional()
        .describe("Filter stores by type (KeyStore or TrustStore)"),
    },
    identifiers: {
      storeName: usedBy({ action: ["get_store", "list_certificates"] }, "targets.certificate_store_name"),
      storeType: usedBy({ action: ["list_stores"] }, "targets.store_type"),
    },
    handler: async (args, ctx) => {
      if (args.action === "list_certificates") {
        return ctx.fail(
          "NOT_AVAILABLE",
          "SAP offers no request that lists the certificates of a store. The API Management UI shows them; get_store returns the store itself.",
        );
      }
      const client = ctx.client;

      if (args.action === "list_stores") {
        const query: Record<string, string | undefined> = {};
        if (args.storeType) {
          query["$filter"] = odataEq("storeType", args.storeType);
        }
        const path = resolvePath("CertificateStores");
        const res = await client.get(path, query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.storeName) {
        return ctx.fail("INVALID_REQUEST", `storeName is required for action: ${String(args.action)}`);
      }

      const storeKey = odataKey(args.storeName);

      if (args.action === "get_store") {
        const path = resolvePath(`CertificateStores${storeKey}`);
        const res = await client.get(path);
        return ctx.ok(res.data);
      }

      return ctx.fail("INVALID_REQUEST", `Unsupported store action: ${String(args.action)}`);
    },
  }),
];
