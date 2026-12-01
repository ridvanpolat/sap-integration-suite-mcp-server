/**
 * src/domains/EventMesh/prompts.ts
 *
 * Guided MCP prompts of the domain.
 */

import { z } from "zod/v3";
import { definePrompt } from "../../core/domain.js";

export const prompts = [
  definePrompt({
    name: "em-troubleshoot-queue",
    description:
      "Diagnoses queue backlog, message congestion, unacknowledged message spikes, and dead-letter queues in SAP Event Mesh.",
    argsSchema: {
      queueName: z.string().describe("The name of the Event Mesh queue to troubleshoot"),
    },
    render: (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Please diagnose message delivery and queue performance for Event Mesh queue "${args.queueName}":\n1. Use 'sap_em_manage_queue' (action: 'get') to check current 'messageCount', 'queueSizeInBytes', and 'unacknowledgedMessageCount'.\n2. Use 'sap_em_manage_queue_subscription' (action: 'list') to verify topic bindings.\n3. Check attached webhook subscriptions using 'sap_em_manage_webhook_subscription' (action: 'list', queueName: '${args.queueName}') to identify handshake failures or paused states.`,
          },
        },
      ],
    }),
  }),
  definePrompt({
    name: "em-audit-webhook-subscriptions",
    description: "Audits all Event Mesh webhook push subscriptions, handshake statuses, and delivery health.",
    render: () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Perform an audit of all SAP Event Mesh webhook subscriptions using 'sap_em_manage_webhook_subscription' (action: 'list') or resource 'sap://em/subscriptions'. Check for subscriptions with failed delivery statuses or unverified handshakes.",
          },
        },
      ],
    }),
  }),
];
