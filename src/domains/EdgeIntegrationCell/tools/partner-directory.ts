/**
 * src/domains/EdgeIntegrationCell/tools/partner-directory.ts
 *
 * sap_eic_manage_partner_directory.
 */

import { usedBy, type Arguments } from "../../../core/agent-audit/identifiers.js";
import { OTHER_FIELDS_UNKNOWN, target, type StateReader } from "../../../core/change-plan/state.js";
import { hexText, odataKey } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { isSecretParameterName } from "../../../core/redaction.js";
import { defineTool } from "../../../core/tools.js";
import { PartnerDirectorySchema, handlePartnerDirectoryAction } from "../shared.js";

/** The calls that name one alternative partner by its key. */
const BY_KEY = { action: ["get_alternative_partner", "update_alternative_partner", "delete_alternative_partner"] };

/** An entry that a call would create: the change goes to the list, the read to the key. */
const created = (keyOf: (args: Arguments) => string) =>
  target({ at: (args, { path }) => path.slice(0, path.lastIndexOf("/") + 1) + keyOf(args) });

const hexOf = (value: unknown) => hexText(String(value));
const parameterKey = ({ pid, id }: Arguments) => odataKey({ Pid: String(pid), Id: String(id) });

/** SAP offers no read for one partner, only the list. */
const partnerState: StateReader = async ({ args, change, client }) => {
  const list = change.path.slice(0, change.path.indexOf("("));
  const { items, complete } = await readCollection<{ Pid?: unknown }>(client, list);
  const exists = items.some(({ Pid: pid }) => pid === args["pid"]);
  if (exists || complete) return { state: { checked: true, exists } };
  return { state: { checked: false, reason: "SAP has more partners than were read, and this one isn't among them" } };
};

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
    changes: {
      create_alternative_partner: created(({ agency, scheme, id }) => {
        const key = { Hexagency: hexOf(agency), Hexscheme: hexOf(scheme), Hexid: hexOf(id) };
        return `AlternativePartners${odataKey(key)}`;
      }),
      update_alternative_partner: target(),
      delete_alternative_partner: target(),
      create_authorized_user: created(({ user }) => `AuthorizedUsers${odataKey(String(user))}`),
      update_authorized_user: target(),
      delete_authorized_user: target(),
      create_string_parameter: created((args) => `StringParameters${parameterKey(args)}`),
      update_string_parameter: target(),
      delete_string_parameter: target(),
      create_binary_parameter: created((args) => `BinaryParameters${parameterKey(args)}`),
      update_binary_parameter: target({ note: OTHER_FIELDS_UNKNOWN }),
      delete_binary_parameter: target(),
      delete_partner: partnerState,
    },
    inputSchema: PartnerDirectorySchema,
    fileArguments: { create_binary_parameter: ["value"], update_binary_parameter: ["value"] },
    secretArguments: ({ action, id }) =>
      String(action).endsWith("_string_parameter") && isSecretParameterName(String(id), true) ? ["value"] : [],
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
