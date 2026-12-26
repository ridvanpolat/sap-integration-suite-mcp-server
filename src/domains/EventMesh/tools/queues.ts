/**
 * src/domains/EventMesh/tools/queues.ts
 *
 * sap_em_manage_queue, sap_em_manage_queue_subscription.
 */

import { usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { target, type StateReader } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { pathSegment } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { EM_PATHS, resolveEmPath } from "../shared.js";

const queuePath = (name: unknown) => resolveEmPath(`queues/${pathSegment(String(name))}`, EM_PATHS.MGMT);

/** A queue without what its messages change. */
const queueState = target({
  at: ({ queueName }) => queuePath(queueName),
  without: ["unacknowledgedMessageCount"],
  impact: { messages: "messageCount", size_bytes: "queueSizeInBytes" },
});

/** Whether the queue has the topic. SAP offers no read for one subscription. */
const topicState: StateReader = async ({ args, client }) => {
  const { items, complete } = await readCollection<{ topicPattern?: unknown }>(
    client,
    `${queuePath(args["queueName"])}/subscriptions`,
  );
  const exists = items.some(({ topicPattern }) => topicPattern === args["topicPattern"]);
  if (exists || complete) return { state: { checked: true, exists } };
  return {
    state: { checked: false, reason: "The queue has more topics than were read, and this one isn't among them" },
  };
};

export const queuesTools = [
  defineTool({
    name: "sap_em_manage_queue",
    description:
      "Manage Event Mesh message queues: list all queues, inspect queue capacity & unacknowledged message counts, create, update, purge, or delete queues.",
    access: {
      field: "action",
      actions: {
        list: "read",
        get: "read",
        create: "write",
        update: "write",
        purge: "destructive",
        delete: "destructive",
      },
    },
    changes: { create: queueState, update: queueState, purge: queueState, delete: queueState },
    idempotent: true,
    inputSchema: {
      action: z
        .enum(["list", "get", "create", "update", "purge", "delete"])
        .describe(
          "Queue management action to execute. A new queue gets the access type EXCLUSIVE: one consumer at a time receives its messages",
        ),
      queueName: z
        .string()
        .optional()
        .describe("Technical name of the queue (required for get, create, update, purge, delete)"),
      maxQueueSizeInBytes: z
        .number()
        .int()
        .optional()
        .describe("Maximum queue capacity in bytes (e.g. 104857600 for 100MB)"),
      maxMessageSizeInBytes: z
        .number()
        .int()
        .optional()
        .describe("Maximum message size in bytes (e.g. 1048576 for 1MB)"),
      maxRedeliveryCount: z.number().int().optional().describe("Maximum redelivery attempts before dead-lettering"),
      deadMsgQueue: z.string().optional().describe("Optional dead-letter queue name for failed messages"),
      respectTtl: z.boolean().optional().describe("Whether the queue respects message time-to-live"),
    },
    identifiers: {
      queueName: usedBy({ action: ["get", "create", "update", "purge", "delete"] }, "targets.queue_name"),
      deadMsgQueue: usedBy({ action: ["create", "update"] }, "targets.dead_message_queue_name"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.action === "list") {
        const path = resolveEmPath("queues", EM_PATHS.MGMT);
        const res = await client.get(path);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.queueName) {
        return ctx.fail("INVALID_REQUEST", `queueName is required for action: ${String(args.action)}`);
      }

      const encodedQueue = pathSegment(args.queueName);

      switch (args.action) {
        case "get": {
          const path = resolveEmPath(`queues/${encodedQueue}`, EM_PATHS.MGMT);
          const res = await client.get(path);
          return ctx.ok(res.data);
        }
        case "create":
        case "update": {
          // SAP changes only what the request names, so a queue that is there keeps its access type.
          const payload: Record<string, unknown> = args.action === "create" ? { accessType: "EXCLUSIVE" } : {};
          if (args.maxQueueSizeInBytes !== undefined) payload["maxQueueSizeInBytes"] = args.maxQueueSizeInBytes;
          if (args.maxMessageSizeInBytes !== undefined) payload["maxMessageSizeInBytes"] = args.maxMessageSizeInBytes;
          if (args.maxRedeliveryCount !== undefined) payload["maxRedeliveryCount"] = args.maxRedeliveryCount;
          if (args.deadMsgQueue !== undefined) payload["deadMsgQueue"] = args.deadMsgQueue;
          if (args.respectTtl !== undefined) payload["respectTtl"] = args.respectTtl;

          const path = resolveEmPath(`queues/${encodedQueue}`, EM_PATHS.MGMT);
          const res = await client.put(path, payload);
          return ctx.ok(res.data || { success: true, queue: args.queueName });
        }
        case "purge": {
          const path = resolveEmPath(`queues/${encodedQueue}/purge`, EM_PATHS.MGMT);
          await client.delete(path);
          return ctx.ok({ success: true, purgedQueue: args.queueName });
        }
        case "delete": {
          const path = resolveEmPath(`queues/${encodedQueue}`, EM_PATHS.MGMT);
          await client.delete(path);
          return ctx.ok({ success: true, deletedQueue: args.queueName });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported queue action: ${String(args.action)}`);
      }
    },
  }),
  defineTool({
    name: "sap_em_manage_queue_subscription",
    description:
      "Manage topic subscriptions on a queue: bind a queue to topic patterns (supporting wildcards like 'sales/orders/*'), list existing subscriptions, or unsubscribe.",
    access: { field: "action", actions: { list: "read", subscribe: "write", unsubscribe: "destructive" } },
    changes: { subscribe: topicState, unsubscribe: topicState },
    idempotent: true,
    inputSchema: {
      action: z.enum(["list", "subscribe", "unsubscribe"]).describe("Subscription operation to perform"),
      queueName: z.string().describe("Name of the target queue"),
      topicPattern: z
        .string()
        .optional()
        .describe("Topic pattern to bind or unbind (e.g. 'sap/s4/ce/sales/orders/*' or 'notifications/alerts')"),
    },
    identifiers: {
      queueName: "targets.queue_name",
      topicPattern: usedBy({ action: ["subscribe", "unsubscribe"] }, "targets.topic_pattern"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const encodedQueue = pathSegment(args.queueName);

      if (args.action === "list") {
        const path = resolveEmPath(`queues/${encodedQueue}/subscriptions`, EM_PATHS.MGMT);
        const res = await client.get(path);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.topicPattern) {
        return ctx.fail("INVALID_REQUEST", `topicPattern is required for action: ${String(args.action)}`);
      }

      // FIX: encodeURIComponent ignores '*', which Event Mesh requires to be '%2A' for wildcards.
      const encodedTopic = pathSegment(args.topicPattern).replace(/\*/g, "%2A");
      const subPath = resolveEmPath(`queues/${encodedQueue}/subscriptions/${encodedTopic}`, EM_PATHS.MGMT);

      if (args.action === "subscribe") {
        const res = await client.put(subPath);
        return ctx.ok(
          res.data || {
            success: true,
            queue: args.queueName,
            subscribedTopic: args.topicPattern,
          },
        );
      }

      if (args.action === "unsubscribe") {
        await client.delete(subPath);
        return ctx.ok({
          success: true,
          queue: args.queueName,
          unsubscribedTopic: args.topicPattern,
        });
      }

      return ctx.fail("INVALID_REQUEST", `Invalid subscription action: ${String(args.action)}`);
    },
  }),
];
