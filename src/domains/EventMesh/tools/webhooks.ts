/**
 * src/domains/EventMesh/tools/webhooks.ts
 *
 * sap_em_manage_webhook_subscription, sap_em_manage_webhook_credentials.
 */

import { hostIn, usedBy, type Arguments } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { target } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { pathSegment } from "../../../core/odata.js";
import { EM_PATHS, resolveEmPath, checkWebhookEndpoint } from "../shared.js";

/** A webhook subscription without what Event Mesh sets when it can't reach the endpoint. */
const subscription = {
  at: ({ subscriptionName }: Arguments) =>
    resolveEmPath(`subscriptions/${pathSegment(String(subscriptionName))}`, EM_PATHS.MGMT),
  without: [
    "handshakeStatus",
    "subscriptionStatusReason",
    "lastSuccessfulDelivery",
    "lastFailedDelivery",
    "lastFailedDeliveryReason",
  ],
};
const subscriptionState = target({ ...subscription, impact: { status: "subscriptionStatus" } });
/** Whether it is paused is what a pause or a resumption changes. */
const pausedState = target(subscription);

export const webhooksTools = [
  defineTool({
    name: "sap_em_manage_webhook_subscription",
    description:
      "Manage webhook push subscriptions: list subscriptions, get details, create push endpoints, trigger verification handshakes, update state (pause/resume), or delete.",
    access: {
      field: "action",
      actions: {
        list: "read",
        get: "read",
        create: "write",
        update_state: "write",
        handshake: "write",
        delete: "destructive",
      },
    },
    changes: {
      create: subscriptionState,
      update_state: pausedState,
      handshake: subscriptionState,
      delete: subscriptionState,
    },
    openWorld: true,
    inputSchema: {
      action: z
        .enum(["list", "get", "create", "update_state", "handshake", "delete"])
        .describe("Webhook subscription action to execute"),
      subscriptionName: z
        .string()
        .optional()
        .describe("Name of the webhook subscription (required for get, update_state, handshake, delete)"),
      queueName: z.string().optional().describe("Source queue name to pull messages from (for create or list filter)"),
      webhookUrl: z
        .string()
        .url()
        .optional()
        .describe("Destination HTTP/HTTPS webhook callback URL (required for create)"),
      qos: z
        .number()
        .int()
        .min(0)
        .max(1)
        .optional()
        .default(1)
        .describe("Quality of Service (0 = At-most-once, 1 = At-least-once)"),
      state: z.enum(["pause", "resume"]).optional().describe("New state when action is update_state"),
      exemptHandshake: z
        .boolean()
        .optional()
        .default(false)
        .describe("Exempt webhook endpoint from handshake validation"),
    },
    identifiers: {
      subscriptionName: usedBy(
        { action: ["get", "create", "update_state", "handshake", "delete"] },
        "targets.subscription_name",
      ),
      queueName: usedBy({ action: ["list", "create"] }, "targets.queue_name"),
      webhookUrl: usedBy({ action: ["create"] }, hostIn("targets.webhook_host")),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.action === "list") {
        const query: Record<string, string | undefined> = {};
        if (args.queueName) query["queue-name"] = args.queueName;
        const path = resolveEmPath("subscriptions", EM_PATHS.MGMT);
        const res = await client.get(path, query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (args.action === "create") {
        if (!args.subscriptionName || !args.queueName || !args.webhookUrl) {
          return ctx.fail("INVALID_REQUEST", "subscriptionName, queueName, and webhookUrl are required for create");
        }
        const rejection = checkWebhookEndpoint(args.webhookUrl, ctx.config?.emWebhookAllowedHosts ?? []);
        if (rejection) return ctx.fail("INVALID_REQUEST", rejection, { quoted: true });
        const payload = {
          name: args.subscriptionName,
          address: args.queueName,
          qos: args.qos ?? 1,
          pushConfig: {
            type: "HTTP",
            endpoint: args.webhookUrl,
            exemptHandshake: Boolean(args.exemptHandshake),
          },
        };
        const path = resolveEmPath("subscriptions", EM_PATHS.MGMT);
        const res = await client.post(path, payload);
        return ctx.ok(res.data);
      }

      if (!args.subscriptionName) {
        return ctx.fail("INVALID_REQUEST", "subscriptionName is required for action: " + args.action);
      }

      const encodedSub = pathSegment(args.subscriptionName);

      switch (args.action) {
        case "get": {
          const path = resolveEmPath(`subscriptions/${encodedSub}`, EM_PATHS.MGMT);
          const res = await client.get(path);
          return ctx.ok(res.data);
        }
        case "update_state": {
          if (!args.state) {
            return ctx.fail("INVALID_REQUEST", "state ('pause' or 'resume') is required for update_state");
          }
          const path = resolveEmPath(`subscriptions/${encodedSub}/state`, EM_PATHS.MGMT);
          const res = await client.put(path, { action: args.state });
          return ctx.ok(res.data || { success: true, subscription: args.subscriptionName, state: args.state });
        }
        case "handshake": {
          const path = resolveEmPath(`subscriptions/${encodedSub}/handshake`, EM_PATHS.MGMT);
          const res = await client.post(path);
          return ctx.ok(res.data || { success: true, handshakeTriggered: args.subscriptionName });
        }
        case "delete": {
          const path = resolveEmPath(`subscriptions/${encodedSub}`, EM_PATHS.MGMT);
          await client.delete(path);
          return ctx.ok({ success: true, deletedSubscription: args.subscriptionName });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported webhook action: ${String(args.action)}`);
      }
    },
  }),
  defineTool({
    name: "sap_em_manage_webhook_credentials",
    description: "Inspect, review status, or delete webhook credentials stored in Event Mesh.",
    access: { field: "action", actions: { list: "read", get: "read", get_status: "read", delete: "destructive" } },
    changes: { delete: target() },
    idempotent: true,
    inputSchema: {
      action: z.enum(["list", "get", "get_status", "delete"]).describe("Credential management action to perform"),
      credentialName: z
        .string()
        .optional()
        .describe("Name of the credential reference (required for get, get_status, delete)"),
    },
    identifiers: { credentialName: usedBy({ action: ["get", "get_status", "delete"] }, "targets.credential_name") },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.action === "list") {
        const path = resolveEmPath("webhook-credentials", EM_PATHS.MGMT);
        const res = await client.get(path);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.credentialName) {
        return ctx.fail("INVALID_REQUEST", "credentialName is required for action: " + args.action);
      }

      const encodedCred = pathSegment(args.credentialName);

      switch (args.action) {
        case "get": {
          const path = resolveEmPath(`webhook-credentials/${encodedCred}`, EM_PATHS.MGMT);
          const res = await client.get(path);
          return ctx.ok(res.data);
        }
        case "get_status": {
          const path = resolveEmPath(`webhook-credentials/${encodedCred}/status`, EM_PATHS.MGMT);
          const res = await client.get(path);
          return ctx.ok(res.data);
        }
        case "delete": {
          const path = resolveEmPath(`webhook-credentials/${encodedCred}`, EM_PATHS.MGMT);
          await client.delete(path);
          return ctx.ok({ success: true, deletedCredential: args.credentialName });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported credential action: ${String(args.action)}`);
      }
    },
  }),
];
