/**
 * src/domains/OpenConnectors/permissions.ts
 *
 * The user and organization secrets belong to a person, who needs this role collection and has to be
 * a member of the Open Connectors account:
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite/60-Security/identity-and-access-management-for-open-connectors-d6c2716.md
 */

import type { SapPermission } from "../../core/permissions.js";

export const permissions: readonly SapPermission[] = [
  {
    name: "OpenConnectors_User",
    opens: "everything the user of the secrets may do",
    probe: { path: "/elements/api-v2/hubs", query: { pageSize: 1 } },
    calls: {
      sap_oc_manage_connector: "all",
      sap_oc_manage_instance: "all",
      sap_oc_manage_vdr: "all",
      sap_oc_manage_formula: "all",
      sap_oc_manage_hub: "all",
      sap_oc_manage_job: "all",
      sap_oc_get_usage_analytics: "all",
    },
  },
];
