/**
 * src/domains/IntegrationAssessment/permissions.ts
 *
 * SAP names no roles for a service key of *Integration Assessment APIs*, plan `default`:
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integration_Assessment/creating-service-instance-and-service-key-to-enable-api-calling-749897f.md
 */

import type { SapPermission } from "../../core/permissions.js";

export const permissions: readonly SapPermission[] = [
  {
    name: "service key",
    opens: "all entities, reading and changing",
    probe: { path: "/intas/entities/v1/Application", query: { $top: 1, $select: "Id" } },
    calls: {
      sap_ia_query_entities: "all",
      sap_ia_get_entity: "all",
      sap_ia_manage_application: "all",
      sap_ia_manage_technology: "all",
      sap_ia_manage_request: "all",
      sap_ia_manage_characteristic: "all",
      sap_ia_manage_content: "all",
    },
  },
];
