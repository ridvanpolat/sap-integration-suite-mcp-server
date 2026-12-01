/**
 * src/domains/EdgeIntegrationCell/prompts.ts
 *
 * Guided MCP prompts of the domain.
 */

import { z } from "zod/v3";
import { definePrompt } from "../../core/domain.js";

export const prompts = [
  definePrompt({
    name: "eic-troubleshoot-component",
    description:
      "Analyze and troubleshoot unhealthy Edge Integration Cell components, pods, restart counts, events, and metrics.",
    argsSchema: {
      componentId: z.string().optional().describe("Target Component ID (e.g. 'WORKER', 'SOLACE', 'REDIS')"),
      podName: z.string().optional().describe("Target Kubernetes pod name"),
    },
    render: (args) => {
      const guidance = args.componentId
        ? `Investigate Edge Integration Cell component "${args.componentId}":
1. Check overall component status with 'sap_eic_manage_component' (action: 'get', componentId: '${args.componentId}').
2. List pods and check readiness/restart count with action 'list_pods'.
3. For failing pod ${args.podName || "[podName]"}, inspect events with action 'pod_events' and metrics with action 'pod_metrics'.
4. If pods are in CrashLoopBackOff or degraded state, consider restarting with action 'restart'.`
        : `Audit all Edge Integration Cell components using 'sap_eic_manage_component' (action: 'list'). Filter for OverallStatus 'WARN' or 'ERROR'. Examine pod restart counts and events for unhealthy components.`;

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: guidance,
            },
          },
        ],
      };
    },
  }),
  definePrompt({
    name: "eic-troubleshoot-failed-messages",
    description:
      "Guide root-cause analysis for failed message processing logs on Edge Integration Cell, inspect error stack traces, and manage error queues.",
    argsSchema: {
      messageGuid: z.string().optional().describe("MPL Message GUID to inspect"),
      queueName: z.string().optional().describe("JMS/messaging queue to inspect"),
    },
    render: (args) => {
      const guidance = args.messageGuid
        ? `Investigate failed message GUID "${args.messageGuid}" on Edge Integration Cell:
1. Retrieve error information stack trace using 'sap_eic_get_message_processing_logs' (action: 'error_information', messageGuid: '${args.messageGuid}', rawValue: true).
2. Check adapter attributes and custom headers using actions 'adapter_attributes' and 'custom_header_properties'.
3. Check persisted message store entries using action 'message_store_entries'.
4. If stored in a messaging queue, inspect or retry the message using 'sap_eic_manage_messaging_queues'.`
        : `Check recent failed messages using 'sap_eic_get_message_processing_logs' (action: 'list', filter: "Status eq 'FAILED'") or resource 'sap://eic/failed-messages'. Identify recurring errors, failing adapters, and evaluate queues using 'sap_eic_manage_messaging_queues'.`;

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: guidance,
            },
          },
        ],
      };
    },
  }),
  definePrompt({
    name: "eic-audit-edge-node",
    description:
      "Perform a comprehensive operational health audit of an Edge Integration Cell node across components, broker queues, background jobs, and data stores.",
    argsSchema: {},
    render: () => {
      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Perform a complete Edge Integration Cell operational audit:
1. Components & Pods: Read resource 'sap://eic/components' or tool 'sap_eic_manage_component' (action: 'list'). Verify all components report OverallStatus 'OK'.
2. Messaging Broker & Queues: Read resource 'sap://eic/queues' and tool 'sap_eic_manage_messaging_queues' (action: 'broker_status', expand: 'QueueStates'). Verify broker capacity and check for queue backlogs.
3. Background Maintenance Jobs: Read resource 'sap://eic/jobs' or tool 'sap_eic_manage_job' (action: 'list'). Check LastExecutionState is 'COMPLETED' and verify next run times.
4. Data Stores: Read resource 'sap://eic/data-stores' and check for overdue messages using 'sap_eic_manage_data_stores' (action: 'list_data_stores', overdueOnly: true).`,
            },
          },
        ],
      };
    },
  }),
];
