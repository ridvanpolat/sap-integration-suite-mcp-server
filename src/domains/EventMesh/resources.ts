/**
 * src/domains/EventMesh/resources.ts
 *
 * MCP resources of the domain (read-only snapshots).
 */

import { EM_PATHS, resolveEmPath } from "./shared.js";
import type { ResourceDefinition } from "../../core/domain.js";

export const resources: ResourceDefinition[] = [
  {
    name: "em-queues",
    uri: "sap://em/queues",
    label: "Event Mesh queues",
    load: async (client) => {
      const path = resolveEmPath("queues", EM_PATHS.MGMT);
      const res = await client.get(path);

      return res.data;
    },
  },
  {
    name: "em-subscriptions",
    uri: "sap://em/subscriptions",
    label: "Event Mesh subscriptions",
    load: async (client) => {
      const path = resolveEmPath("subscriptions", EM_PATHS.MGMT);
      const res = await client.get(path);

      return res.data;
    },
  },
];
