/**
 * src/domains/IntegrationAssessment/prompts.ts
 *
 * Guided MCP prompts of the domain.
 */

import { z } from "zod/v3";
import { definePrompt } from "../../core/domain.js";

export const prompts = [
  definePrompt({
    name: "ia-assess-interface-request",
    description:
      "Guides the architect in evaluating an interface request against ISA-M policies and identifying recommended integration technologies.",
    argsSchema: {
      name: z.string().describe("Name or business title of the interface request"),
      sourceApplication: z.string().describe("Source application name or ID"),
      targetApplication: z.string().describe("Target application name or ID"),
      style: z.string().optional().describe("Integration style (e.g. 'Process', 'Data', 'Event', 'Analytics')"),
    },
    render: (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Please assess the integration requirement for interface "${args.name}":
1. Source Application: ${args.sourceApplication}
2. Target Application: ${args.targetApplication}
3. Preferred Style: ${args.style || "To be determined"}

Steps:
1. Use 'sap_ia_query_entities' with entity 'ApplicationInstance' and 'DomainDetermination' to determine the architectural domain (e.g. Cloud2Cloud, OnPremise2Cloud).
2. Use 'sap_ia_query_entities' with entity 'IntegrationPattern' to find matching patterns for domain and style.
3. Use 'sap_ia_query_entities' with entity 'Technology' to review available integration technologies in the landscape.
4. When ready, use 'sap_ia_manage_request' (action: 'create_interface_request') to formalize the decision.`,
          },
        },
      ],
    }),
  }),
  definePrompt({
    name: "ia-audit-technologies",
    description:
      "Performs an architecture audit of all registered integration technologies, active instances, and mapped key characteristics.",
    render: () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Audit the integration technologies registered in SAP Integration Assessment:
1. Read resource 'sap://ia/technologies' (or tool 'sap_ia_query_entities' entity 'Technology') to inspect registered technologies.
2. Cross-reference with 'TechnologyInstance' to identify active deployment instances across cloud and on-premise.
3. Review 'TechnologyKeyCharacteristic' entries to verify recommendation scoring and degree consistency.`,
          },
        },
      ],
    }),
  }),
  definePrompt({
    name: "ia-review-landscape-message-flows",
    description:
      "Analyzes landscape message flows and integration flows between applications to ensure ISA-M architectural governance compliance.",
    argsSchema: {
      domain: z.string().optional().describe("Optional Domain name or ID filter (e.g. 'A2A', 'B2B')"),
    },
    render: (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Review the active landscape message flows in SAP Integration Assessment:
1. Use 'sap_ia_query_entities' with entity 'MessageFlow'${args.domain ? ` filtering by Domain eq '${args.domain}'` : ""} to list configured communications.
2. Inspect related 'SourceApplicationInstance' and 'TargetApplicationInstance' entities.
3. Review associated 'IntegrationFlow' groupings and verify alignment with ISA-M governance principles.`,
          },
        },
      ],
    }),
  }),
];
