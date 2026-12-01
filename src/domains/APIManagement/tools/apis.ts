/**
 * src/domains/APIManagement/tools/apis.ts
 *
 * sap_apim_manage_proxy, sap_apim_manage_product, sap_apim_manage_provider.
 */

import { z } from "zod/v3";
import { defineTool } from "../../../core/tools.js";
import { odataKey } from "../../../core/odata.js";
import { resolvePath } from "../shared.js";

export const apisTools = [
  defineTool({
    name: "sap_apim_manage_proxy",
    description: "Inspect, configure, list policies, or delete API Proxies in SAP API Management.",
    access: {
      field: "action",
      actions: { get: "read", list_endpoints: "read", list_policies: "read", create: "write", delete: "destructive" },
    },
    inputSchema: {
      action: z
        .enum(["get", "list_endpoints", "list_policies", "create", "delete"])
        .describe("Action to perform on the API Proxy"),
      name: z.string().describe("Technical name of the API Proxy (e.g. 'Customer_API_v1')"),
      title: z.string().optional().describe("Display title for creation"),
      description: z.string().optional().describe("Detailed description of the API proxy"),
      apiProvider: z.string().optional().describe("Associated backend API Provider name"),
      basePath: z.string().optional().describe("Virtual host entry base path (e.g. '/customer/v1')"),
      targetUrl: z.string().optional().describe("Target backend URL for the proxy"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const proxyKey = odataKey(args.name);

      switch (args.action) {
        case "get": {
          const path = resolvePath(`APIProxies${proxyKey}`);
          const res = await client.get(path);
          return ctx.ok(res.data);
        }
        case "list_endpoints": {
          const path = resolvePath(`APIProxies${proxyKey}/proxyEndPoints`);
          const res = await client.get(path);
          return ctx.ok(res.data, res.hasMore);
        }
        case "list_policies": {
          const path = resolvePath(`APIProxies${proxyKey}/policies`);
          const res = await client.get(path);
          return ctx.ok(res.data, res.hasMore);
        }
        case "create": {
          const payload = {
            name: args.name,
            title: args.title || args.name,
            description: args.description || "",
            service_code: "REST",
            proxyEndPoints: args.basePath
              ? [
                  {
                    name: "default",
                    base_path: args.basePath,
                  },
                ]
              : undefined,
            targetEndPoints: args.targetUrl
              ? [
                  {
                    name: "default",
                    url: args.targetUrl,
                  },
                ]
              : undefined,
          };
          const path = resolvePath("APIProxies");
          const res = await client.post(path, payload);
          return ctx.ok(res.data);
        }
        case "delete": {
          const path = resolvePath(`APIProxies${proxyKey}`);
          await client.delete(path);
          return ctx.ok({ success: true, deletedProxy: args.name });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported proxy action: ${String(args.action)}`);
      }
    },
  }),
  defineTool({
    name: "sap_apim_manage_product",
    description:
      "Inspect, bundle proxies, set rate limits and quotas, publish, or delete API Products in SAP API Management.",
    access: {
      field: "action",
      actions: { get: "read", list_proxies: "read", create: "write", publish: "write", delete: "destructive" },
    },
    inputSchema: {
      action: z
        .enum(["get", "list_proxies", "create", "delete", "publish"])
        .describe("Action to perform on the API Product"),
      name: z.string().describe("Technical name of the API Product (e.g. 'Orders_Enterprise_Product')"),
      title: z.string().optional().describe("Display title for the API Product"),
      description: z.string().optional().describe("Product description"),
      quotaCount: z.number().int().optional().describe("Allowed requests per quota interval (e.g. 1000)"),
      quotaInterval: z.number().int().optional().default(1).describe("Quota interval (e.g. 1)"),
      quotaTimeUnit: z.enum(["minute", "hour", "day", "month"]).optional().default("month").describe("Quota time unit"),
      scope: z.enum(["public", "internal", "restricted"]).optional().default("public").describe("Access scope"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const prodKey = odataKey(args.name);

      switch (args.action) {
        case "get": {
          const path = resolvePath(`APIProducts${prodKey}`);
          const res = await client.get(path);
          return ctx.ok(res.data);
        }
        case "list_proxies": {
          const path = resolvePath(`APIProducts${prodKey}/apiProxies`);
          const res = await client.get(path);
          return ctx.ok(res.data, res.hasMore);
        }
        case "create": {
          const payload = {
            name: args.name,
            title: args.title || args.name,
            description: args.description || "",
            quotaCount: args.quotaCount || 1000,
            quotaInterval: args.quotaInterval || 1,
            quotaTimeUnit: args.quotaTimeUnit || "month",
            scope: args.scope || "public",
            isPublished: false,
          };
          const path = resolvePath("APIProducts");
          const res = await client.post(path, payload);
          return ctx.ok(res.data);
        }
        case "publish": {
          const path = resolvePath(`APIProducts${prodKey}`);
          const res = await client.put(path, { isPublished: true, life_cycle: "published" });
          return ctx.ok(res.data || { success: true, publishedProduct: args.name });
        }
        case "delete": {
          const path = resolvePath(`APIProducts${prodKey}`);
          await client.delete(path);
          return ctx.ok({ success: true, deletedProduct: args.name });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported product action: ${String(args.action)}`);
      }
    },
  }),
  defineTool({
    name: "sap_apim_manage_provider",
    description:
      "Inspect, configure, update, or delete backend API Providers (connectivity destinations) in SAP API Management.",
    access: { field: "action", actions: { get: "read", create: "write", update: "write", delete: "destructive" } },
    inputSchema: {
      action: z.enum(["get", "create", "update", "delete"]).describe("Action to perform on the API Provider"),
      name: z.string().describe("Technical name of the API Provider (e.g. 'S4HANA_Cloud_Backend')"),
      host: z.string().optional().describe("Backend host address (e.g. 'my-s4hana.s4hana.ondemand.com')"),
      port: z.number().int().optional().default(443).describe("Backend port (defaults to 443)"),
      pathPrefix: z.string().optional().describe("Base URL path prefix (e.g. '/sap/opu/odata/sap')"),
      authType: z
        .enum(["None", "Basic", "OAuth2", "ClientCertificate"])
        .optional()
        .default("Basic")
        .describe("Authentication type"),
      useSSL: z.boolean().optional().default(true).describe("Whether to enforce SSL/TLS encryption"),
      description: z.string().optional().describe("Description of the API provider destination"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const provKey = odataKey(args.name);

      switch (args.action) {
        case "get": {
          const path = resolvePath(`APIProviders${provKey}`);
          const res = await client.get(path);
          return ctx.ok(res.data);
        }
        case "create": {
          const payload = {
            name: args.name,
            title: args.name,
            description: args.description || "",
            host: args.host || "",
            port: args.port || 443,
            pathPrefix: args.pathPrefix || "",
            authType: args.authType || "Basic",
            useSSL: args.useSSL !== false,
          };
          const path = resolvePath("APIProviders");
          const res = await client.post(path, payload);
          return ctx.ok(res.data);
        }
        case "update": {
          const payload: Record<string, unknown> = {};
          if (args.host) payload["host"] = args.host;
          if (args.port) payload["port"] = args.port;
          if (args.pathPrefix !== undefined) payload["pathPrefix"] = args.pathPrefix;
          if (args.authType) payload["authType"] = args.authType;
          if (args.description !== undefined) payload["description"] = args.description;

          const path = resolvePath(`APIProviders${provKey}`);
          const res = await client.put(path, payload);
          return ctx.ok(res.data || { success: true, updatedProvider: args.name });
        }
        case "delete": {
          const path = resolvePath(`APIProviders${provKey}`);
          await client.delete(path);
          return ctx.ok({ success: true, deletedProvider: args.name });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported provider action: ${String(args.action)}`);
      }
    },
  }),
];
