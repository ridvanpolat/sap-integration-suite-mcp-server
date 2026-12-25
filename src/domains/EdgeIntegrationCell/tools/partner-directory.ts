/**
 * src/domains/EdgeIntegrationCell/tools/partner-directory.ts
 *
 * sap_eic_manage_partner_directory.
 */

import { usedBy } from "../../../core/agent-audit/identifiers.js";
import { defineTool } from "../../../core/tools.js";
import { PartnerDirectorySchema, handlePartnerDirectoryAction } from "../shared.js";

/** The calls that name one alternative partner by its key. */
const BY_KEY = { action: ["get_alternative_partner", "update_alternative_partner", "delete_alternative_partner"] };

export const partnerDirectoryTools = [
  defineTool({
    name: "sap_eic_manage_partner_directory",
    description:
      "Manage B2B Partner Directory entities (Partners, Alternative Partners, Authorized Users, String & Binary Parameters) on Edge Integration Cell.",
    access: {
      field: "action",
      actions: {
        list_partners: "read",
        list_alternative_partners: "read",
        get_alternative_partner: "read",
        list_authorized_users: "read",
        get_authorized_user: "read",
        list_string_parameters: "read",
        get_string_parameter: "read",
        list_binary_parameters: "read",
        get_binary_parameter: "read",
        create_alternative_partner: "write",
        update_alternative_partner: "write",
        create_authorized_user: "write",
        update_authorized_user: "write",
        create_string_parameter: "write",
        update_string_parameter: "write",
        create_binary_parameter: "write",
        update_binary_parameter: "write",
        delete_partner: "destructive",
        delete_alternative_partner: "destructive",
        delete_authorized_user: "destructive",
        delete_string_parameter: "destructive",
        delete_binary_parameter: "destructive",
      },
    },
    inputSchema: PartnerDirectorySchema,
    identifiers: {
      pid: usedBy(
        {
          action: [
            "delete_partner",
            "create_alternative_partner",
            "update_alternative_partner",
            "create_authorized_user",
            "update_authorized_user",
            "get_string_parameter",
            "create_string_parameter",
            "update_string_parameter",
            "delete_string_parameter",
            "get_binary_parameter",
            "create_binary_parameter",
            "update_binary_parameter",
            "delete_binary_parameter",
          ],
        },
        "targets.partner_id",
      ),
      id: usedBy(
        {
          action: [
            "create_alternative_partner",
            "get_string_parameter",
            "create_string_parameter",
            "update_string_parameter",
            "delete_string_parameter",
            "get_binary_parameter",
            "create_binary_parameter",
            "update_binary_parameter",
            "delete_binary_parameter",
          ],
        },
        "targets.id",
      ),
      user: usedBy(
        {
          action: ["get_authorized_user", "create_authorized_user", "update_authorized_user", "delete_authorized_user"],
        },
        "targets.user_name",
      ),
      agency: usedBy({ action: ["create_alternative_partner"] }, "targets.agency"),
      scheme: usedBy({ action: ["create_alternative_partner"] }, "targets.scheme"),
      hexagency: usedBy(BY_KEY, "targets.hexagency"),
      hexscheme: usedBy(BY_KEY, "targets.hexscheme"),
      hexid: usedBy(BY_KEY, "targets.hexid"),
    },
    handler: async (args, ctx) => {
      return await handlePartnerDirectoryAction(ctx, args);
    },
  }),
];
