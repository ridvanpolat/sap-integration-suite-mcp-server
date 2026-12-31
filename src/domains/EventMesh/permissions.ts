/**
 * src/domains/EventMesh/permissions.ts
 *
 * A message client (service *SAP Integration Suite, Event Mesh*, plan `message-client`) has no roles.
 * The `rules` of its service descriptor say where it may publish and consume; managing queues needs
 * none of them:
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Event_Mesh/service-descriptor-syntax-b70eaad.md
 */

import type { SapPermission } from "../../core/permissions.js";

export const permissions: readonly SapPermission[] = [
  {
    name: "message client",
    opens: "queues, subscriptions and webhooks",
    probe: { path: "/sap-event-mesh/rest/api/v1/queues" },
    calls: {
      sap_em_manage_queue: "all",
      sap_em_manage_queue_subscription: "all",
      sap_em_manage_webhook_subscription: "all",
      sap_em_manage_webhook_credentials: "all",
    },
  },
  {
    name: "publishFilter",
    opens: "publishing to the queues and topics it names",
    calls: { sap_em_publish_message: "all" },
  },
  {
    name: "subscribeFilter",
    opens: "consuming from the queues it names",
    calls: { sap_em_consume_message: "all", sap_em_acknowledge_message: "all" },
  },
];
