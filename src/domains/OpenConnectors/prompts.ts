/**
 * src/domains/OpenConnectors/prompts.ts
 *
 * Guided MCP prompts of the domain.
 */

import { z } from "zod/v3";
import { definePrompt } from "../../core/domain.js";

export const prompts = [
  definePrompt({
    name: "oc-inspect-connector",
    description:
      "Guided exploration of an Open Connectors connector: authentication, parameters, and supported objects.",
    argsSchema: {
      elementKey: z
        .string()
        .describe("The connector element key to inspect (e.g. 'salesforce', 'hubspot', 'servicenow')"),
    },
    render: (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Please inspect the SAP Open Connectors element "${args.elementKey}":
1. Use 'sap_oc_manage_connector' (action: 'get') to examine the connector's configuration and authentication requirements.
2. Use 'sap_oc_manage_connector' (action: 'get_objects') to list the third-party business objects supported by this element.
3. Review any required setup parameters needed to create an active instance.`,
          },
        },
      ],
    }),
  }),
  definePrompt({
    name: "oc-troubleshoot-instance",
    description: "Diagnoses health and configuration issues with an Open Connectors instance.",
    argsSchema: {
      // MCP prompt arguments are always strings; the value must be numeric.
      instanceId: z
        .string()
        .regex(/^\d+$/, "instanceId must be a numeric id")
        .describe("Numeric instance ID to troubleshoot"),
    },
    render: (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Please diagnose issues with connector instance ID ${args.instanceId}:
1. Use 'sap_oc_manage_instance' (action: 'get') to check if the instance is marked 'valid: true' and review consecutive failure counts.
2. Use 'sap_oc_manage_instance' (action: 'validate') to trigger a live ping test to the underlying vendor API.
3. Check 'sap_oc_manage_job' (action: 'list_disabled_polling') to verify if event polling was suspended due to errors.
4. Review recent errors with 'sap_oc_get_usage_analytics' (category: 'usage', status: 'FAILED').`,
          },
        },
      ],
    }),
  }),
  definePrompt({
    name: "oc-design-vdr",
    description:
      "Guides the architect in designing a canonical Virtual Data Resource (VDR) and mapping vendor field transformations.",
    argsSchema: {
      vdrName: z.string().describe("The canonical resource name (e.g. 'my-contacts', 'my-invoices')"),
    },
    render: (args) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Design and configure the canonical Virtual Data Resource "${args.vdrName}":
1. Check existing VDRs using 'sap_oc_manage_vdr' (action: 'list') or read resource 'sap://oc/vdrs'.
2. Define the unified canonical fields schema.
3. Inspect target connectors using 'sap_oc_manage_connector' (action: 'get_object_metadata') to identify vendor field names.
4. Construct field transformations for each connector using 'sap_oc_manage_vdr' (action: 'create_transformation').`,
          },
        },
      ],
    }),
  }),
];
