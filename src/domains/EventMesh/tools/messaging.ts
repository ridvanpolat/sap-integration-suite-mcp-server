/**
 * src/domains/EventMesh/tools/messaging.ts
 *
 * sap_em_publish_message, sap_em_consume_message, sap_em_acknowledge_message.
 */

import { z } from "zod";
import { unchecked } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { pathSegment } from "../../../core/odata.js";
import { EM_PATHS, resolveEmPath } from "../shared.js";

/**
 * Quality of service, required by the REST messaging API. Publishing accepts only 0. Consuming with
 * 1 ("at least once") keeps the message in the queue until it is acknowledged and returns the message
 * ID that the acknowledgement needs; 0 removes the message on delivery.
 */
const PUBLISH_QOS = { "x-qos": "0" };
const CONSUME_QOS = { "x-qos": "1" };

const NO_MESSAGE_READ = unchecked("Event Mesh shows a message only to whoever takes it from the queue");

export const messagingTools = [
  defineTool({
    name: "sap_em_publish_message",
    description: "Publish messages synchronously to an Event Mesh queue, topic, or CloudEvents endpoint.",
    access: { level: "write" },
    changes: unchecked("Publishing adds a message and changes nothing that is there"),
    inputSchema: {
      destinationType: z
        .enum(["queue", "topic", "cloudevent"])
        .describe("Type of destination: queue, topic, or cloudevent"),
      destination: z.string().describe("Queue name or topic path (e.g. 'orders/created' or 'sales.events')"),
      payload: z.unknown().optional().describe("Message payload body (JSON object, string, or binary data)"),
      contentType: z
        .string()
        .optional()
        .default("application/json")
        .describe("Payload MIME type (defaults to 'application/json')"),
      cloudEventOptions: z
        .object({
          source: z.string().optional().describe("CloudEvents source URI (e.g. '/sap/s4/order')"),
          type: z.string().optional().describe("CloudEvents type (e.g. 'sap.s4.beh.order.Created.v1')"),
          id: z.string().optional().describe("CloudEvents unique event ID"),
          subject: z.string().optional().describe("CloudEvents subject filter"),
        })
        .optional()
        .describe("CloudEvents metadata attributes (used when destinationType is 'cloudevent')"),
    },
    identifiers: { destinationType: "targets.destination_type", destination: "targets.destination" },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.destinationType === "queue") {
        const encodedQueue = pathSegment(args.destination);
        const path = resolveEmPath(`queues/${encodedQueue}/messages`, EM_PATHS.MESSAGING);
        const res = await client.post(path, args.payload, undefined, {
          ...PUBLISH_QOS,
          "Content-Type": args.contentType || "application/json",
        });
        return ctx.ok(
          res.data || {
            success: true,
            destinationType: "queue",
            destination: args.destination,
          },
        );
      }

      if (args.destinationType === "topic") {
        const encodedTopic = pathSegment(args.destination);
        const path = resolveEmPath(`topics/${encodedTopic}/messages`, EM_PATHS.MESSAGING);
        const res = await client.post(path, args.payload, undefined, {
          ...PUBLISH_QOS,
          "Content-Type": args.contentType || "application/json",
        });
        return ctx.ok(
          res.data || {
            success: true,
            destinationType: "topic",
            destination: args.destination,
          },
        );
      }

      if (args.destinationType === "cloudevent") {
        const ceId = args.cloudEventOptions?.id || `ce_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;

        const structuredEvent = {
          specversion: "1.0",
          id: ceId,
          source: args.cloudEventOptions?.source || "/sap/mcp/event-mesh",
          type: args.cloudEventOptions?.type || args.destination || "sap.event.generic",
          subject: args.cloudEventOptions?.subject,
          time: new Date().toISOString(),
          datacontenttype: "application/json",
          data: args.payload,
        };

        const path = resolveEmPath("events", EM_PATHS.EVENTS);
        const res = await client.post(path, structuredEvent, undefined, {
          "Content-Type": "application/cloudevents+json",
        });
        const serverResponse = res.data && typeof res.data === "object" ? res.data : { response: res.data };
        return ctx.ok({
          ...serverResponse,
          success: true,
          destinationType: "cloudevent",
          eventId: ceId,
          eventType: structuredEvent.type,
        });
      }

      return ctx.fail("INVALID_REQUEST", `Unsupported destinationType: ${String(args.destinationType)}`);
    },
  }),
  defineTool({
    name: "sap_em_consume_message",
    description: "Consume messages from a specified Event Mesh queue, with optional automatic acknowledgement.",
    access: {
      // Acknowledging removes the message from the queue.
      classify: (args) => ((args["autoAcknowledge"] ?? false) === false ? "write" : "destructive"),
      levels: ["write", "destructive"],
      // The result carries the message body.
      payload: true,
    },
    changes: NO_MESSAGE_READ,
    inputSchema: {
      queueName: z.string().describe("The name of the queue to consume messages from"),
      autoAcknowledge: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Acknowledge the message upon retrieval, which removes it from the queue (defaults to false: the message stays in the queue and is delivered again; acknowledge it later with sap_em_acknowledge_message and the returned messageId)",
        ),
    },
    identifiers: { queueName: "targets.queue_name" },
    handler: async (args, ctx) => {
      const client = ctx.client;
      // Read before the first request, so that a plan knows that it counts (docs/adr/0021, section 1).
      const { autoAcknowledge } = args;
      const encodedQueue = pathSegment(args.queueName);
      const path = resolveEmPath(`queues/${encodedQueue}/messages/consumption`, EM_PATHS.MESSAGING);

      const res = await client.request({ method: "POST", path, headers: CONSUME_QOS, responseType: "content" });
      const messageId = res.headers["x-message-id"];

      let ackStatus = "not_acknowledged";
      if (autoAcknowledge && messageId) {
        const ackPath = resolveEmPath(
          `queues/${encodedQueue}/messages/${pathSegment(messageId)}/acknowledgement`,
          EM_PATHS.MESSAGING,
        );
        await client.post(ackPath);
        ackStatus = "acknowledged";
      }

      return ctx.ok({
        queue: args.queueName,
        messageId: messageId || "unknown",
        acknowledgement: ackStatus,
        payload: res.data,
      });
    },
  }),
  defineTool({
    name: "sap_em_acknowledge_message",
    description:
      "Acknowledge a message consumed with sap_em_consume_message, which removes it from the queue. Pass the queue name and the messageId that sap_em_consume_message returned.",
    // Acknowledging removes the message from the queue.
    access: { level: "destructive" },
    changes: NO_MESSAGE_READ,
    inputSchema: {
      queueName: z.string().describe("The name of the queue the message was consumed from"),
      messageId: z.string().min(1).describe("The messageId returned by sap_em_consume_message"),
    },
    identifiers: { queueName: "targets.queue_name", messageId: "targets.message_id" },
    handler: async (args, ctx) => {
      const path = resolveEmPath(
        `queues/${pathSegment(args.queueName)}/messages/${pathSegment(args.messageId)}/acknowledgement`,
        EM_PATHS.MESSAGING,
      );
      await ctx.client.post(path);
      return ctx.ok({ queue: args.queueName, messageId: args.messageId, acknowledgement: "acknowledged" });
    },
  }),
];
