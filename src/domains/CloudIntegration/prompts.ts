/**
 * src/domains/CloudIntegration/prompts.ts
 *
 * Guided MCP prompts of the domain.
 */

import { z } from "zod/v3";
import { definePrompt } from "../../core/domain.js";

export const prompts = [
  definePrompt({
    name: "cpi-troubleshoot-failed-messages",
    description:
      "Analyzes recent failed message executions in SAP Cloud Integration and provides root-cause diagnosis.",
    argsSchema: {
      messageGuid: z
        .string()
        .optional()
        .describe("Specific Message GUID to investigate (optional; if omitted, checks recent failures)"),
    },
    render: (args) => {
      const guidance = args.messageGuid
        ? `Investigate failed message GUID: "${args.messageGuid}". Use 'sap_cpi_get_message_processing_logs' with detail: 'error_info' and 'runs' to analyze the failure stack trace and identify the failing step.`
        : `Check recent failed messages using 'sap_cpi_get_message_processing_logs' with status: 'FAILED' (or read resource 'sap://cpi/failed-messages'). Identify recurring error patterns and report them with affected iFlows.`;

      return {
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Please diagnose message execution issues on SAP Cloud Integration.\n\nTask: ${guidance}`,
            },
          },
        ],
      };
    },
  }),
  definePrompt({
    name: "cpi-audit-security-artifacts",
    description: "Audits Keystore certificates, credentials, and user mappings in SAP Cloud Integration.",
    render: () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Perform an audit of SAP Cloud Integration security materials. Use 'sap_cpi_manage_security_material' to list KeystoreEntries, check certificate expiration dates, and list deployed UserCredentials.",
          },
        },
      ],
    }),
  }),
  definePrompt({
    name: "cpi-inspect-package",
    description: "Inspects an Integration Package, its designtime artifacts, and their runtime deployment status.",
    argsSchema: {
      packageId: z.string().describe("The Technical ID of the Integration Package to inspect"),
    },
    render: (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Please inspect the SAP Cloud Integration package "${args.packageId}".\n1. Use 'sap_cpi_manage_package' (action: 'get' and 'list_artifacts') to examine the package metadata and its contained integration flows.\n2. Cross-reference contained iFlows with 'sap_cpi_manage_runtime_artifact' to verify which artifacts are actively deployed and running on worker nodes.`,
          },
        },
      ],
    }),
  }),
];
