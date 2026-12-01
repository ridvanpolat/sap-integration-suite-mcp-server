/**
 * src/domains/APIManagement/prompts.ts
 *
 * Guided MCP prompts of the domain.
 */

import { z } from "zod/v3";
import { definePrompt } from "../../core/domain.js";

export const prompts = [
  definePrompt({
    name: "apim-troubleshoot-proxy",
    description: "Investigates errors, latency bottlenecks, and policy failures on an API Proxy.",
    argsSchema: {
      proxyName: z.string().describe("The name of the API Proxy to troubleshoot"),
    },
    render: (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Please diagnose issues with API Proxy "${args.proxyName}":\n1. Use 'sap_apim_manage_proxy' (action: 'get' and 'list_policies') to inspect configured policies and routing rules.\n2. Query 'sap_apim_get_analytics' (metric: 'error_rates', apiProxy: '${args.proxyName}') to analyze HTTP error codes and failing policy steps.`,
          },
        },
      ],
    }),
  }),
  definePrompt({
    name: "apim-audit-api-products",
    description: "Audits API Products, publication status, quota limits, and associated API Proxies.",
    render: () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Perform an audit of SAP API Management Products. Check which products are published, verify rate limits and quotas, and inspect associated API proxies using 'sap_apim_manage_product'.",
          },
        },
      ],
    }),
  }),
  definePrompt({
    name: "apim-inspect-provider",
    description: "Inspects backend API Provider destinations, host parameters, and SSL connection security.",
    argsSchema: {
      providerName: z.string().describe("The name of the backend API Provider destination to inspect"),
    },
    render: (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Inspect the backend API Provider destination "${args.providerName}" using 'sap_apim_manage_provider'. Verify host, port, authentication type, and SSL settings.`,
          },
        },
      ],
    }),
  }),
];
