/**
 * src/domains/CloudIntegration/tools/queues.ts
 *
 * sap_cpi_manage_messaging_queues: the JMS queues of Cloud Integration, their broker and messages.
 *
 * From SAP's definition (specs/CloudIntegration/MessageStore.yaml): $top and $skip are ignored and
 * $filter is refused, so a message list takes named filters. SAP cuts it at `pageSize` without a word;
 * asking for one message more than is shown tells whether there are others. Numbers and times arrive as
 * text, times in milliseconds. Move and retry apply to the whole queue unless the request says which
 * messages it means (docs/adr/0018).
 */

import { z } from "zod";
import type { BinaryPayload } from "../../../core/apiClient.js";
import { sapObject, usedBy } from "../../../core/agent-audit/identifiers.js";
import { messageState, moveState, queueState } from "../../../core/change-plan/jms.js";
import { ToolInputError } from "../../../core/errors.js";
import { odataKey } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { pointInTime } from "../../../core/point-in-time.js";
import { defineTool } from "../../../core/tools.js";
import { compact } from "./diagnostics-support.js";
import {
  describeBroker,
  describeChange,
  describeMessage,
  describePayload,
  describeQueue,
  queueList,
  queueMessageList,
  queuesOutput,
} from "./queues-output.js";

const BROKER = "/api/v1/JmsBrokers('Broker1')";
const QUEUES = "/api/v1/MessagingQueues";
const MESSAGES = "/api/v1/MessagingMessages";

/** The smallest page that SAP takes. */
const MIN_PAGE_SIZE = 100;

const QUEUE_ACTIONS = ["get_queue", "delete_queue", "list_messages", "retry_messages"] as const;
const MESSAGE_ACTIONS = ["get_message", "delete_message", "get_message_payload"] as const;
const SELECTING_ACTIONS = ["move_messages", "retry_messages"] as const;

/** A blank value could be read as no filter at all, which means every message. */
const text = (description: string) =>
  z.string().max(500).regex(/\S/, "must not be blank").optional().describe(description);

interface FilterArgs {
  readonly correlationId?: string;
  readonly mplId?: string;
  readonly sender?: string;
  readonly receiver?: string;
  readonly messageType?: string;
  readonly applicationId?: string;
  readonly createdAfter?: string;
  readonly createdBefore?: string;
}

interface SelectionArgs extends FilterArgs {
  readonly jmsMessageId?: string;
  readonly messageIds?: readonly string[];
  readonly allMessages?: boolean;
}

/** SAP's named filters, the same for lists, moves and retries. */
function filtersOf(args: FilterArgs): Record<string, string> {
  const { correlationId, mplId, sender, receiver, messageType, applicationId } = args;
  const milliseconds = (name: "createdAfter" | "createdBefore") => pointInTime(name, args[name])?.getTime().toString();
  return compact({
    correlationId,
    mplId,
    sender,
    receiver,
    messageType,
    applicationId,
    createdAfter: milliseconds("createdAfter"),
    createdBefore: milliseconds("createdBefore"),
  });
}

/** The part of a move or a retry that says which messages are meant. */
function selectionOf(args: SelectionArgs): Record<string, string | string[]> {
  const ids = [...new Set([...(args.jmsMessageId ? [args.jmsMessageId] : []), ...(args.messageIds ?? [])])];
  const filters = filtersOf(args);
  const ways = [ids.length > 0, Object.keys(filters).length > 0, args.allMessages === true].filter(Boolean).length;
  if (ways !== 1) {
    throw new ToolInputError(
      `${ways === 0 ? "Say which messages are meant" : "Say in one way only which messages are meant"}: jmsMessageId or messageIds; or filters (correlationId, mplId, sender, receiver, messageType, applicationId, createdAfter, createdBefore); or allMessages: true for every message of the queue. Nothing was changed.`,
    );
  }
  const [first = ""] = ids;
  if (ids.length > 0) return ids.length === 1 ? { jmsMessageId: first } : { jmsMessageIds: ids };
  return filters;
}

export const queueTools = [
  defineTool({
    name: "sap_cpi_manage_messaging_queues",
    description:
      "JMS queues of Cloud Integration: broker capacity, queues with their depth, and the messages in a queue with status, retries and processing log. Can also move, retry and delete messages, and delete queues. Retrying or moving a message lets an integration flow process its business document again, so check first whether the receiver already has it.",
    access: {
      field: "action",
      actions: {
        broker_status: "read",
        list_queues: "read",
        get_queue: "read",
        list_messages: "read",
        get_message: "read",
        get_message_payload: "read",
        move_messages: "write",
        retry_messages: "write",
        delete_queue: "destructive",
        delete_message: "destructive",
      },
      payload: { field: "action", values: ["get_message_payload"] },
    },
    changes: {
      move_messages: moveState("/api/v1"),
      retry_messages: queueState("/api/v1"),
      delete_queue: queueState("/api/v1"),
      delete_message: messageState,
    },
    inputSchema: {
      action: z
        .enum([
          "broker_status",
          "list_queues",
          "get_queue",
          "delete_queue",
          "list_messages",
          "get_message",
          "delete_message",
          "get_message_payload",
          "move_messages",
          "retry_messages",
        ])
        .describe("Operation on the broker, a queue or its messages"),
      queueName: text("Name of the queue (required except for broker_status, list_queues and move_messages)"),
      expand: z
        .enum(["QueueStates", "InactiveQueues"])
        .optional()
        .describe("With broker_status: also the capacity state of each queue, or the queues that are stopped"),
      jmsMessageId: text(
        "JMS message ID as list_messages shows it (required with get_message, delete_message and get_message_payload; also selects for list, move and retry)",
      ),
      messageIds: z
        .array(z.string().max(500).regex(/\S/, "must not be blank"))
        .min(1)
        .max(500)
        .optional()
        .describe("JMS message IDs to move or retry"),
      correlationId: text("Only messages with this correlation ID (list, move, retry)"),
      mplId: text("Only messages of this message processing log, by its message GUID (list, move, retry)"),
      sender: text("Only messages with this sender (list, move, retry)"),
      receiver: text("Only messages with this receiver (list, move, retry)"),
      messageType: text("Only messages with this application message type (list, move, retry)"),
      applicationId: text("Only messages with this application message ID (list, move, retry)"),
      createdAfter: text(
        "Only messages stored after this time, ISO 8601 with a zone, e.g. 2026-12-24T08:00:00Z (list, move, retry)",
      ),
      createdBefore: text("Only messages stored before this time, ISO 8601 with a zone (list, move, retry)"),
      allMessages: z
        .boolean()
        .optional()
        .describe("Set to true to move or retry every message of the queue; needed when no ID and no filter is given"),
      sourceQueue: text("Queue to move messages from (required with move_messages)"),
      targetQueue: text(
        "Queue to move messages to (required with move_messages); not a system queue, whose names start with E. or C.",
      ),
      forceDelete: z
        .boolean()
        .optional()
        .describe("With delete_queue: delete the queue together with the messages in it. SAP refuses otherwise"),
      top: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .default(50)
        .describe("Maximum messages that list_messages returns (1-500)"),
    },
    outputSchema: queuesOutput,
    identifiers: {
      queueName: usedBy({ action: [...QUEUE_ACTIONS, ...MESSAGE_ACTIONS] }, "targets.queue_name"),
      jmsMessageId: usedBy(
        { action: ["list_messages", ...MESSAGE_ACTIONS, ...SELECTING_ACTIONS] },
        "targets.jms_message_id",
      ),
      messageIds: usedBy({ action: SELECTING_ACTIONS }, "targets.jms_message_ids"),
      allMessages: usedBy({ action: SELECTING_ACTIONS }, "targets.all_messages"),
      sourceQueue: usedBy({ action: ["move_messages"] }, "targets.source_queue_name"),
      targetQueue: usedBy({ action: ["move_messages"] }, "targets.target_queue_name"),
      mplId: usedBy({ action: ["list_messages", ...SELECTING_ACTIONS] }, sapObject.message),
      correlationId: usedBy({ action: ["list_messages", ...SELECTING_ACTIONS] }, sapObject.correlation),
    },
    handler: async (args, ctx) => {
      const { client } = ctx;
      const { action } = args;

      if (action === "broker_status") {
        const broker = (await client.get<Record<string, unknown>>(BROKER, { $expand: args.expand })).data;
        return ctx.ok(...describeBroker(broker));
      }
      if (action === "list_queues") {
        return ctx.ok(...queueList(await readCollection<Record<string, unknown>>(client, QUEUES)));
      }
      if (action === "move_messages") {
        const { sourceQueue, targetQueue } = args;
        if (!sourceQueue || !targetQueue) {
          return ctx.fail("INVALID_REQUEST", "sourceQueue and targetQueue are required with move_messages");
        }
        const body = { sourceQueue, targetQueue, ...selectionOf(args) };
        const answer = (await client.post("/api/v1/MoveMessagingMessages", body)).data;
        return ctx.ok(...describeChange({ action, queueName: sourceQueue, targetQueue, answer, args }));
      }

      const { queueName } = args;
      if (!queueName) return ctx.fail("INVALID_REQUEST", `queueName is required with ${action}`);
      const queue = `${QUEUES}${odataKey(queueName)}`;

      switch (action) {
        case "get_queue":
          return ctx.ok(...describeQueue((await client.get<Record<string, unknown>>(queue)).data));
        case "delete_queue": {
          const force = args.forceDelete === undefined ? {} : { forceDelete: String(args.forceDelete) };
          const answer = (await client.delete(queue, force)).data;
          return ctx.ok(...describeChange({ action, queueName, answer, args }));
        }
        case "list_messages": {
          const pageSize = Math.max(MIN_PAGE_SIZE, args.top + 1);
          const query = { ...compact({ jmsMessageId: args.jmsMessageId }), ...filtersOf(args), pageSize };
          const page = await readCollection<Record<string, unknown>>(client, `${queue}/MessagingMessages`, query);
          return ctx.ok(...queueMessageList(queueName, page, args.top));
        }
        case "retry_messages": {
          const body = { queueName, ...selectionOf(args) };
          const answer = (await client.post("/api/v1/RetryMessagingMessages", body)).data;
          return ctx.ok(...describeChange({ action, queueName, answer, args }));
        }
      }

      const { jmsMessageId } = args;
      if (!jmsMessageId) return ctx.fail("INVALID_REQUEST", `jmsMessageId is required with ${action}`);
      const message = `${MESSAGES}${odataKey({ jmsMessageId, queueName })}`;

      switch (action) {
        case "get_message":
          return ctx.ok(...describeMessage((await client.get<Record<string, unknown>>(message)).data));
        case "delete_message": {
          const answer = (await client.delete(message)).data;
          return ctx.ok(...describeChange({ action, queueName, jmsMessageId, answer, args }));
        }
        case "get_message_payload": {
          const path = `${message}/$value`;
          const { data } = await client.request<BinaryPayload>({ method: "GET", path, responseType: "binary" });
          return ctx.ok(...describePayload(data, path));
        }
      }
    },
  }),
];
