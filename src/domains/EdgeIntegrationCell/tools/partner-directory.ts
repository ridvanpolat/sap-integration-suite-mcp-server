/**
 * src/domains/EdgeIntegrationCell/tools/partner-directory.ts
 *
 * sap_eic_manage_partner_directory.
 */

import { defineTool } from "../../../core/tools.js";
import { PartnerDirectorySchema, handlePartnerDirectoryAction } from "../shared.js";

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
      pid: "targets.partner_id",
      id: "targets.id",
      user: "targets.user_name",
      agency: "targets.agency",
      scheme: "targets.scheme",
      hexagency: "targets.hexagency",
      hexscheme: "targets.hexscheme",
      hexid: "targets.hexid",
    },
    handler: async (args, ctx) => {
      return await handlePartnerDirectoryAction(ctx, args);
    },
  }),
];
