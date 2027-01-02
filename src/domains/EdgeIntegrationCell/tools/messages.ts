/**
 * src/domains/EdgeIntegrationCell/tools/messages.ts
 *
 * sap_eic_get_message_processing_logs, sap_eic_manage_message_store, sap_eic_manage_messaging_queues.
 */

import { sapObject, usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { messageState, moveState, queueState } from "../../../core/change-plan/jms.js";
import { ToolInputError } from "../../../core/errors.js";
import { defineTool } from "../../../core/tools.js";
import { odataKey } from "../../../core/odata.js";
import { epochMilliseconds, requireLimit } from "../../../core/queue-times.js";
import { listOf } from "../../../core/schema.js";
import { EIC_PATHS } from "../shared.js";

/** SAP's named filters, the same for lists, moves and retries. */
const TEXT_FILTERS = ["correlationId", "sender", "receiver", "mplId", "messageType", "applicationId"] as const;
const TIME_FILTERS = ["createdAfter", "createdBefore"] as const;
const FILTERS = [...TEXT_FILTERS, ...TIME_FILTERS];

type FilterArgs = Readonly<Partial<Record<(typeof FILTERS)[number], string>>>;

interface SelectionArgs extends FilterArgs {
  readonly jmsMessageId?: string;
  readonly messageIds?: readonly string[];
  readonly allMessages?: boolean;
}

/** An empty one would lift a limit without a word. The older filters take one all the same, because programs may send it. */
const filter = (description: string) => z.string().regex(/\S/, "must not be blank").optional().describe(description);

/** The filters as SAP takes them, with times in milliseconds. An empty one is none. */
function filtersOf(args: FilterArgs): Record<string, string> {
  const texts = TEXT_FILTERS.map((name) => [name, args[name]] as const);
  const times = TIME_FILTERS.map((name) => [name, epochMilliseconds(name, args[name])] as const);
  return Object.fromEntries([...texts, ...times].flatMap(([name, value]) => (value ? [[name, value]] : [])));
}

/** A blank value could be read as no limit at all, so it counts as none. */
const isLimit = (value: string | undefined) => value !== undefined && value.trim() !== "";

/**
 * The messages that a move or a retry is about, as SAP takes them: by ID, or by filters
 * (specs/EdgeIntegrationCell/sap-int-eic-message-store-v1.yaml). Without either SAP takes the whole
 * queue, so that has to be said (docs/adr/0018, section 2): a call that forgot its limit looks the same.
 */
function selectionOf(args: SelectionArgs): Record<string, unknown> {
  const { jmsMessageId } = args;
  const messageIds = args.messageIds?.filter(isLimit);
  const ids = {
    ...(messageIds?.length && { jmsMessageIds: messageIds }),
    ...(isLimit(jmsMessageId) && { jmsMessageId }),
  };
  const filters = Object.fromEntries(Object.entries(filtersOf(args)).filter(([, value]) => isLimit(value)));
  const [byId, byFilter] = [ids, filters].map((way) => Object.keys(way).length > 0);
  const given = [jmsMessageId, args.messageIds, ...FILTERS.map((name) => args[name])];
  if (!byId && !byFilter && given.some((value) => value !== undefined)) {
    throw new ToolInputError(
      "The message ID or filter is empty. Give it a value, or leave it out and set allMessages: true if the whole queue is meant. Nothing was sent.",
    );
  }
  const ways = [byId, byFilter, args.allMessages].filter(Boolean).length;
  if (ways !== 1) {
    throw new ToolInputError(
      `${ways === 0 ? "Say which messages are meant" : "Say in one way only which messages are meant"}: jmsMessageId or messageIds; or filters (${FILTERS.join(", ")}); or allMessages: true for every message of the queue. Nothing was sent.`,
    );
  }
  if (byFilter) requireLimit(filters);
  return { ...ids, ...filters };
}

export const messagesTools = [
  defineTool({
    name: "sap_eic_get_message_processing_logs",
    description:
      "Query, inspect, and troubleshoot local Edge Integration Cell Message Processing Logs (MPLs), error stacks, headers, and attachments.",
    access: { level: "read" },
    inputSchema: {
      action: z
        .enum([
          "list",
          "count",
          "get",
          "error_information",
          "adapter_attributes",
          "custom_header_properties",
          "attachments",
          "message_store_entries",
        ])
        .describe("Action on message processing logs"),
      messageGuid: z.string().optional().describe("Message Processing Log GUID"),
      filter: z.string().optional().describe("OData $filter expression (e.g. Status eq 'FAILED')"),
      select: z.string().optional().describe("OData $select property names"),
      orderBy: z.string().optional().describe("OData $orderby expression (e.g. LogEnd desc)"),
      top: z.number().int().min(1).max(50).optional().describe("Max items to return"),
      skip: z.number().int().min(0).optional().describe("Items to skip"),
      expand: z.string().optional().describe("OData $expand navigation property"),
      inlinecount: z.enum(["allpages", "none"]).optional().describe("Include total count in inlinecount"),
      rawValue: z.boolean().optional().describe("Retrieve raw error text via $value endpoint"),
    },
    identifiers: {
      messageGuid: usedBy(
        {
          action: [
            "get",
            "error_information",
            "adapter_attributes",
            "custom_header_properties",
            "attachments",
            "message_store_entries",
          ],
        },
        sapObject.message,
      ),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const q: Record<string, string | number | undefined> = {};
      if (args.filter) q["$filter"] = args.filter;
      if (args.select) q["$select"] = args.select;
      if (args.orderBy) q["$orderby"] = args.orderBy;
      if (args.top !== undefined) q["$top"] = args.top;
      if (args.skip !== undefined) q["$skip"] = args.skip;
      if (args.expand) q["$expand"] = args.expand;
      if (args.inlinecount) q["$inlinecount"] = args.inlinecount;

      const base = EIC_PATHS.LOCAL_CORE;
      const mId = args.messageGuid ?? "";

      switch (args.action) {
        case "list": {
          const res = await client.get(`${base}/MessageProcessingLogs`, q);
          return ctx.ok(res.data, res);
        }
        case "count":
          return ctx.answer(await client.get(`${base}/MessageProcessingLogs/$count`, q));
        case "get":
          if (!mId) return ctx.fail("INVALID_REQUEST", "messageGuid is required");
          return ctx.answer(await client.get(`${base}/MessageProcessingLogs${odataKey(mId)}`, q));
        case "error_information": {
          if (!mId) return ctx.fail("INVALID_REQUEST", "messageGuid is required");
          const path = args.rawValue
            ? `${base}/MessageProcessingLogs${odataKey(mId)}/ErrorInformation/$value`
            : `${base}/MessageProcessingLogs${odataKey(mId)}/ErrorInformation`;
          return ctx.answer(await client.get(path));
        }
        case "adapter_attributes":
          if (!mId) return ctx.fail("INVALID_REQUEST", "messageGuid is required");
          return ctx.answer(await client.get(`${base}/MessageProcessingLogs${odataKey(mId)}/AdapterAttributes`, q));
        case "custom_header_properties":
          if (!mId) return ctx.fail("INVALID_REQUEST", "messageGuid is required");
          return ctx.answer(
            await client.get(`${base}/MessageProcessingLogs${odataKey(mId)}/CustomHeaderProperties`, q),
          );
        case "attachments":
          if (!mId) return ctx.fail("INVALID_REQUEST", "messageGuid is required");
          return ctx.answer(await client.get(`${base}/MessageProcessingLogs${odataKey(mId)}/Attachments`));
        case "message_store_entries":
          if (!mId) return ctx.fail("INVALID_REQUEST", "messageGuid is required");
          return ctx.answer(await client.get(`${base}/MessageProcessingLogs${odataKey(mId)}/MessageStoreEntries`));
      }
    },
  }),
  defineTool({
    name: "sap_eic_manage_message_store",
    description:
      "Inspect persisted message store entries, payloads ($value), attachments, and properties in Edge Integration Cell.",
    access: {
      level: "read",
      payload: { field: "action", values: ["get_entry_payload", "get_attachment_payload"] },
    },
    inputSchema: {
      action: z
        .enum([
          "get_entry",
          "get_entry_payload",
          "list_entry_properties",
          "get_entry_property",
          "list_attachments",
          "get_attachment",
          "get_attachment_payload",
          "list_attachment_properties",
          "get_attachment_property",
        ])
        .describe("Action on message store"),
      entryId: z.string().optional().describe("Message Store Entry ID"),
      attachmentId: z.string().optional().describe("Message Store Attachment ID"),
      propertyName: z.string().optional().describe("Property name for entry or attachment"),
    },
    identifiers: {
      entryId: usedBy(
        {
          action: ["get_entry", "get_entry_payload", "list_entry_properties", "get_entry_property", "list_attachments"],
        },
        "targets.entry_id",
      ),
      attachmentId: usedBy(
        {
          action: ["get_attachment", "get_attachment_payload", "list_attachment_properties", "get_attachment_property"],
        },
        "targets.attachment_id",
      ),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const base = EIC_PATHS.LOCAL_CORE;
      const eId = args.entryId ?? "";
      const aId = args.attachmentId ?? "";
      const prop = args.propertyName ?? "";

      switch (args.action) {
        case "get_entry":
          if (!eId) return ctx.fail("INVALID_REQUEST", "entryId is required");
          return ctx.answer(await client.get(`${base}/MessageStoreEntries${odataKey(eId)}`));
        case "get_entry_payload":
          if (!eId) return ctx.fail("INVALID_REQUEST", "entryId is required");
          return ctx.answer(await client.get(`${base}/MessageStoreEntries${odataKey(eId)}/$value`));
        case "list_entry_properties":
          if (!eId) return ctx.fail("INVALID_REQUEST", "entryId is required");
          return ctx.answer(await client.get(`${base}/MessageStoreEntries${odataKey(eId)}/Properties`));
        case "get_entry_property":
          if (!eId || !prop) return ctx.fail("INVALID_REQUEST", "entryId and propertyName are required");
          return ctx.answer(
            await client.get(`${base}/MessageStoreEntryProperties${odataKey({ MessageId: eId, Name: prop })}`),
          );
        case "list_attachments":
          if (!eId) return ctx.fail("INVALID_REQUEST", "entryId is required");
          return ctx.answer(await client.get(`${base}/MessageStoreEntries${odataKey(eId)}/Attachments`));
        case "get_attachment":
          if (!aId) return ctx.fail("INVALID_REQUEST", "attachmentId is required");
          return ctx.answer(await client.get(`${base}/MessageStoreEntryAttachments${odataKey(aId)}`));
        case "get_attachment_payload":
          if (!aId) return ctx.fail("INVALID_REQUEST", "attachmentId is required");
          return ctx.answer(await client.get(`${base}/MessageStoreEntryAttachments${odataKey(aId)}/$value`));
        case "list_attachment_properties":
          if (!aId) return ctx.fail("INVALID_REQUEST", "attachmentId is required");
          return ctx.answer(await client.get(`${base}/MessageStoreEntryAttachments${odataKey(aId)}/Properties`));
        case "get_attachment_property":
          if (!aId || !prop) return ctx.fail("INVALID_REQUEST", "attachmentId and propertyName are required");
          return ctx.answer(
            await client.get(
              `${base}/MessageStoreEntryAttachmentProperties${odataKey({ AttachmentId: aId, Name: prop })}`,
            ),
          );
      }
    },
  }),
  defineTool({
    name: "sap_eic_manage_messaging_queues",
    description:
      "Monitor JMS/Solace broker status, queues, messages, payloads, and execute message move or retry actions.",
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
      move_messages: moveState(EIC_PATHS.LOCAL_CORE),
      retry_messages: queueState(EIC_PATHS.LOCAL_CORE),
      delete_queue: queueState(EIC_PATHS.LOCAL_CORE),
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
        .describe("Action on broker, queue, or messages"),
      queueName: z.string().optional().describe("Messaging queue name"),
      jmsMessageId: z.string().optional().describe("JMS Message ID"),
      forceDelete: z.boolean().optional().describe("Force queue deletion"),
      sourceQueue: z.string().optional().describe("Source queue name"),
      targetQueue: z.string().optional().describe("Target queue name"),
      messageIds: listOf(z.string()).optional().describe("Array of JMS message IDs"),
      correlationId: z.string().optional().describe("Correlation ID filter"),
      sender: z.string().optional().describe("Sender filter"),
      receiver: z.string().optional().describe("Receiver filter"),
      mplId: z.string().optional().describe("MPL GUID filter"),
      messageType: filter("Only messages with this application message type (list, move, retry)"),
      applicationId: filter("Only messages with this application message ID (list, move, retry)"),
      createdAfter: filter(
        "Only messages stored after this time, ISO 8601 with a zone, e.g. 2026-12-24T08:00:00Z (list, move, retry)",
      ),
      createdBefore: filter("Only messages stored before this time, ISO 8601 with a zone (list, move, retry)"),
      allMessages: z
        .boolean()
        .optional()
        .describe("Set to true to move or retry every message of the queue; needed when no ID and no filter is given"),
      pageSize: z.number().int().min(1).max(50).optional().describe("Capped page size"),
      expand: z.string().optional().describe("OData expand property"),
    },
    identifiers: {
      queueName: usedBy(
        {
          action: [
            "get_queue",
            "delete_queue",
            "list_messages",
            "get_message",
            "delete_message",
            "get_message_payload",
            "retry_messages",
          ],
        },
        "targets.queue_name",
      ),
      jmsMessageId: usedBy(
        {
          action: [
            "list_messages",
            "get_message",
            "delete_message",
            "get_message_payload",
            "move_messages",
            "retry_messages",
          ],
        },
        "targets.jms_message_id",
      ),
      sourceQueue: usedBy({ action: ["move_messages"] }, "targets.source_queue_name"),
      targetQueue: usedBy({ action: ["move_messages"] }, "targets.target_queue_name"),
      messageIds: usedBy({ action: ["move_messages", "retry_messages"] }, "targets.jms_message_ids"),
      allMessages: usedBy({ action: ["move_messages", "retry_messages"] }, "targets.all_messages"),
      mplId: usedBy({ action: ["list_messages", "move_messages", "retry_messages"] }, sapObject.message),
      correlationId: usedBy({ action: ["list_messages", "move_messages", "retry_messages"] }, sapObject.correlation),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const base = EIC_PATHS.LOCAL_CORE;

      if (args.action === "move_messages") {
        if (!args.sourceQueue || !args.targetQueue)
          return ctx.fail("INVALID_REQUEST", "sourceQueue and targetQueue required");
        const body = { sourceQueue: args.sourceQueue, targetQueue: args.targetQueue, ...selectionOf(args) };
        return ctx.ok((await client.post(`${base}/MoveMessagingMessages`, body)).data);
      }

      const qName = args.queueName ?? "";
      const messageKey = () => odataKey({ jmsMessageId: args.jmsMessageId ?? "", queueName: qName });

      switch (args.action) {
        case "broker_status": {
          const q: Record<string, string | undefined> = {};
          if (args.expand) q["$expand"] = args.expand;
          return ctx.answer(await client.get(`${base}/JmsBrokers('Broker1')`, q));
        }
        case "list_queues":
          return ctx.answer(await client.get(`${base}/MessagingQueues`));
        case "get_queue":
          if (!qName) return ctx.fail("INVALID_REQUEST", "queueName is required");
          return ctx.answer(await client.get(`${base}/MessagingQueues${odataKey(qName)}`));
        case "delete_queue": {
          if (!qName) return ctx.fail("INVALID_REQUEST", "queueName is required");
          const q: Record<string, string | undefined> = {};
          if (args.forceDelete !== undefined) q["forceDelete"] = String(args.forceDelete);
          await client.delete(`${base}/MessagingQueues${odataKey(qName)}`, q);
          return ctx.ok({ success: true, deletedQueue: args.queueName });
        }
        case "list_messages": {
          if (!qName) return ctx.fail("INVALID_REQUEST", "queueName is required");
          const q = {
            jmsMessageId: args.jmsMessageId === "" ? undefined : args.jmsMessageId,
            ...filtersOf(args),
            pageSize: args.pageSize,
          };
          return ctx.answer(await client.get(`${base}/MessagingQueues${odataKey(qName)}/MessagingMessages`, q));
        }
        case "get_message":
          if (!qName || !args.jmsMessageId) return ctx.fail("INVALID_REQUEST", "queueName and jmsMessageId required");
          return ctx.answer(await client.get(`${base}/MessagingMessages${messageKey()}`));
        case "delete_message":
          if (!qName || !args.jmsMessageId) return ctx.fail("INVALID_REQUEST", "queueName and jmsMessageId required");
          await client.delete(`${base}/MessagingMessages${messageKey()}`);
          return ctx.ok({ success: true, deletedMessageId: args.jmsMessageId });
        case "get_message_payload":
          if (!qName || !args.jmsMessageId) return ctx.fail("INVALID_REQUEST", "queueName and jmsMessageId required");
          return ctx.answer(await client.get(`${base}/MessagingMessages${messageKey()}/$value`));
        case "retry_messages": {
          if (!args.queueName) return ctx.fail("INVALID_REQUEST", "queueName is required");
          const body = { queueName: args.queueName, ...selectionOf(args) };
          return ctx.ok((await client.post(`${base}/RetryMessagingMessages`, body)).data);
        }
      }
    },
  }),
];
