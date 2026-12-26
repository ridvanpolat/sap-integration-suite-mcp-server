/**
 * src/domains/APIManagement/tools/apis.ts
 *
 * sap_apim_manage_proxy, sap_apim_manage_product, sap_apim_manage_provider.
 */

import { hostIn, usedBy, type Arguments } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { OTHER_FIELDS_UNKNOWN, target } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { odataKey } from "../../../core/odata.js";
import { putInBatch } from "../batch.js";
import { listLinked, resolvePath } from "../shared.js";

/** Properties an update of an API product carries, as in SAP's example of the batch request. */
const PRODUCT_FIELDS = [
  "name",
  "title",
  "shortText",
  "scope",
  "description",
  "version",
  "status_code",
  "isRestricted",
  "isPublished",
  "quotaCount",
  "quotaInterval",
  "quotaTimeUnit",
] as const;

/**
 * What a new API provider gets when the caller doesn't say otherwise. The input schema only publishes these
 * values and doesn't apply them, because an update must not set what the caller doesn't name.
 */
const NEW_PROVIDER = { port: 443, authType: "Basic", useSSL: true } as const;

/** The object that a call names, for a plan of a change that is sent to another address. */
const named =
  (kind: string) =>
  ({ name }: Arguments) =>
    resolvePath(`${kind}${odataKey(String(name))}`);

export const apisTools = [
  defineTool({
    name: "sap_apim_manage_proxy",
    description: "Inspect, configure, list policies, or delete API Proxies in SAP API Management.",
    access: {
      field: "action",
      actions: { get: "read", list_endpoints: "read", list_policies: "read", create: "write", delete: "destructive" },
    },
    changes: { create: target({ at: named("APIProxies") }), delete: target() },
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
    identifiers: {
      name: "targets.api_proxy_name",
      targetUrl: usedBy({ action: ["create"] }, hostIn("targets.target_host")),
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
        case "list_endpoints":
          return listLinked(ctx, `APIProxies${proxyKey}`, "proxyEndPoints");
        case "list_policies":
          return listLinked(ctx, `APIProxies${proxyKey}`, "policies");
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
    changes: {
      create: target({ at: named("APIProducts") }),
      publish: target({ at: named("APIProducts") }),
      delete: target(),
    },
    inputSchema: {
      action: z
        .enum(["get", "list_proxies", "create", "delete", "publish"])
        .describe("Action to perform on the API Product"),
      name: z.string().describe("Technical name of the API Product (e.g. 'Orders_Enterprise_Product')"),
      title: z.string().optional().describe("Display title for the API Product"),
      description: z.string().optional().describe("Product description"),
      quotaCount: z
        .number()
        .int()
        .optional()
        .describe("Allowed requests per quota interval (1000 if you leave it out)"),
      quotaInterval: z.number().int().optional().default(1).describe("Quota interval (e.g. 1)"),
      quotaTimeUnit: z.enum(["minute", "hour", "day", "month"]).optional().default("month").describe("Quota time unit"),
      scope: z.enum(["public", "internal", "restricted"]).optional().default("public").describe("Access scope"),
    },
    identifiers: { name: "targets.api_product_name" },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const prodKey = odataKey(args.name);

      switch (args.action) {
        case "get": {
          const path = resolvePath(`APIProducts${prodKey}`);
          const res = await client.get(path);
          return ctx.ok(res.data);
        }
        case "list_proxies":
          return listLinked(ctx, `APIProducts${prodKey}`, "apiProxies");
        case "create": {
          const payload = {
            name: args.name,
            title: args.title || args.name,
            description: args.description || "",
            quotaCount: args.quotaCount ?? 1000,
            quotaInterval: args.quotaInterval,
            quotaTimeUnit: args.quotaTimeUnit || "month",
            scope: args.scope || "public",
            isPublished: false,
          };
          const path = resolvePath("APIProducts");
          const res = await client.post(path, payload);
          return ctx.ok(res.data);
        }
        case "publish": {
          // The update replaces the product, so it carries the properties the product has now.
          const { data } = await client.get<Record<string, unknown> | null>(resolvePath(`APIProducts${prodKey}`));
          const product: Record<string, unknown> = {
            ...Object.fromEntries(PRODUCT_FIELDS.map((field) => [field, data?.[field]])),
            name: args.name,
            status_code: "PUBLISHED",
            isPublished: true,
          };
          await putInBatch(client, `APIProducts${odataKey({ name: args.name })}`, product);
          return ctx.ok({ success: true, publishedProduct: args.name });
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
    changes: {
      create: target({ at: named("APIProviders") }),
      update: target({ note: OTHER_FIELDS_UNKNOWN }),
      delete: target(),
    },
    inputSchema: {
      action: z.enum(["get", "create", "update", "delete"]).describe("Action to perform on the API Provider"),
      name: z.string().describe("Technical name of the API Provider (e.g. 'S4HANA_Cloud_Backend')"),
      host: z.string().optional().describe("Backend host address (e.g. 'my-s4hana.s4hana.ondemand.com')"),
      port: z
        .number()
        .int()
        .optional()
        .meta({ description: "Backend port (443 for a new provider if you leave it out)", default: NEW_PROVIDER.port }),
      pathPrefix: z.string().optional().describe("Base URL path prefix (e.g. '/sap/opu/odata/sap')"),
      authType: z.enum(["None", "Basic", "OAuth2", "ClientCertificate"]).optional().meta({
        description: "Authentication type (Basic for a new provider if you leave it out)",
        default: NEW_PROVIDER.authType,
      }),
      useSSL: z.boolean().optional().meta({
        description: "Whether to enforce SSL/TLS encryption (true for a new provider if you leave it out)",
        default: NEW_PROVIDER.useSSL,
      }),
      description: z.string().optional().describe("Description of the API provider destination"),
    },
    identifiers: {
      name: "targets.api_provider_name",
      host: usedBy({ action: ["create", "update"] }, hostIn("targets.target_host")),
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
            port: args.port ?? NEW_PROVIDER.port,
            pathPrefix: args.pathPrefix || "",
            authType: args.authType ?? NEW_PROVIDER.authType,
            useSSL: args.useSSL ?? NEW_PROVIDER.useSSL,
          };
          const path = resolvePath("APIProviders");
          const res = await client.post(path, payload);
          return ctx.ok(res.data);
        }
        case "update": {
          const { host, port, pathPrefix, authType, useSSL, description } = args;
          const path = resolvePath(`APIProviders${provKey}`);
          const res = await client.put(path, { host, port, pathPrefix, authType, useSSL, description });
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
