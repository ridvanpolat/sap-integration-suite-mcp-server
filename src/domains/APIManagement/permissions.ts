/**
 * src/domains/APIManagement/permissions.ts
 *
 * A service key of *API Management, API portal*, plan `apiportal-apiaccess`, carries one role:
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/accessing-api-management-apis-programmatically-24a2c37.md
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/comprehensive-breakdown-of-role-collections-in-api-management-f3049e2.md
 */

import type { SapPermission } from "../../core/permissions.js";

export const permissions: readonly SapPermission[] = [
  {
    name: "APIPortal.Guest",
    opens: "reading; APIPortal.Administrator includes it",
    probe: { path: "/apiportal/api/1.0/Management.svc/APIProxies", query: { $top: 1, $select: "name" } },
    calls: {
      sap_apim_query_entities: "all",
      sap_apim_manage_proxy: ["get", "list_endpoints", "list_policies"],
      sap_apim_manage_product: ["get", "list_proxies"],
      sap_apim_manage_provider: ["get"],
      sap_apim_manage_key_value_map: ["list_entries", "get_entry"],
      sap_apim_manage_application: ["get", "list_products"],
      sap_apim_get_analytics: "all",
      sap_apim_manage_certificate_store: "all",
    },
  },
  {
    name: "APIPortal.Administrator",
    // SAP restricts application keys and secrets without naming the role that sees them.
    opens: "changes, and application keys",
    calls: {
      sap_apim_manage_proxy: ["create", "delete"],
      sap_apim_manage_product: ["create", "publish", "delete"],
      sap_apim_manage_provider: ["create", "update", "delete"],
      sap_apim_manage_key_value_map: ["create_entry", "delete_entry"],
      sap_apim_manage_application: ["get_api_key"],
    },
  },
];
