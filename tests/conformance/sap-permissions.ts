/**
 * tests/conformance/sap-permissions.ts
 *
 * SAP's side of the permission lists: which permission opens which request. The lists in
 * src/domains/<module>/permissions.ts go by tool, this one goes by resource, as SAP documents it, so
 * the two check each other. Sources, all under
 * https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ :
 *
 *   ISuite_Integrations_APIs/60-Security/tasks-and-permissions-for-cloud-integration-556d557.md
 *   ISuite_Integrations_APIs/{message-processing-logs-827a2d7,message-stores-1aab5e9,security-content-e01d3f0,
 *     partner-directory-0fe80dc,integration-content-d1679a8,external-logging-ad719c1}.md, "Permissions"
 *   ISuite_Integrations_APIs/accessing-api-management-apis-programmatically-24a2c37.md
 *   ISuite_Event_Mesh/service-descriptor-syntax-b70eaad.md
 *
 * SAP names no role for: the endpoints of deployed flows (taken for reading the flows), the status of a
 * deployment (taken for starting it), checks of the design guidelines (taken for reading the artifacts), the
 * log files as an API (the role is that of the monitor's page), moving JMS messages (taken for retrying them),
 * and the content of a JMS message (a role collection only). For a validation it asks for "write permissions
 * to deploy".
 */

type Rule = readonly [request: RegExp, permission: string];

const PARTNER_DIRECTORY = "(?:Partners|AlternativePartners|AuthorizedUsers|StringParameters|BinaryParameters)";
const any = (permission: string): Rule => [/./, permission];

/** Rules on "METHOD /path"; the first that matches counts. */
const RULES: Readonly<Record<string, readonly Rule[]>> = {
  CloudIntegration: [
    [
      /^GET \/api\/v1\/(?:IntegrationPackages|(?:Integration|ScriptCollection|MessageMapping|ValueMapping)DesigntimeArtifacts)\b/,
      "WorkspacePackagesRead",
    ],
    [/^PUT \/api\/v1\/IntegrationDesigntimeArtifacts\(.*\)\/\$links\/Configurations\b/, "WorkspacePackagesConfigure"],
    [
      /^(?:POST|PUT|DELETE) \/api\/v1\/(?:IntegrationPackages|(?:Integration|ScriptCollection)DesigntimeArtifact(?:s|SaveAsVersion))\b/,
      "WorkspacePackagesEdit",
    ],
    [
      /^(?:POST \/api\/v1\/(?:Deploy|Validate)IntegrationDesigntimeArtifact|GET \/api\/v1\/BuildAndDeployStatus)\b/,
      "WorkspaceArtifactsDeploy",
    ],
    [
      /^POST \/api\/v1\/Execute(?:Integration|ScriptCollection)DesigntimeArtifactsGuidelines\b/,
      "WorkspacePackagesRead",
    ],
    [/^DELETE \/api\/v1\/IntegrationRuntimeArtifacts\b/, "MonitoringArtifactsDeploy"],
    [
      /^GET \/api\/v1\/(?:IntegrationRuntimeArtifacts|ServiceEndpoints|MessageProcessingLog\w*|KeystoreEntries|UserCredentials|OAuth2ClientCredentials|CertificateUserMappings|LogFiles)\b/,
      "MonitoringDataRead",
    ],
    [/^GET \/api\/v1\/ExternalLoggingActivationStatus\b/, "ExternalLoggingActivationRead"],
    [/^GET \/api\/v1\/MessagingMessages\(.*\)\/\$value$/, "MessagePayloadsRead"],
    [/^GET \/api\/v1\/(?:DataStores|DataStoreEntries|JmsBrokers|Messaging\w+)\b/, "DataStoresAndQueuesRead"],
    [/^GET \/api\/v1\/Variables\b/, "DataStorePayloadsRead"],
    [/^DELETE \/api\/v1\/(?:DataStoreEntries|Variables|Messaging\w+)\b/, "DataStoresAndQueuesDelete"],
    [/^POST \/api\/v1\/(?:Move|Retry)MessagingMessages$/, "QueuesRetry"],
    [new RegExp(`^GET /api/v1/${PARTNER_DIRECTORY}\\b`), "AuthGroup_TenantPartnerDirectoryConfigurator"],
  ],
  APIManagement: [
    [/^GET \/apiportal\/api\/1\.0\/Management\.svc\/Applications\([^/]*\)\?.*app_key/, "APIPortal.Administrator"],
    [/^GET /, "APIPortal.Guest"],
    any("APIPortal.Administrator"),
  ],
  EventMesh: [
    [/^POST \/sap-event-mesh\/sap\/ems\/v1\/events$/, "publishFilter"],
    [/^\w+ \/sap-event-mesh\/rest\/api\/v1\//, "message client"],
    [/^POST \/messagingrest\/v1\/queues\/[^/]+\/messages\/(?:consumption|[^/]+\/acknowledgement)$/, "subscribeFilter"],
    [/^POST \/messagingrest\/v1\/(?:queues|topics)\/[^/]+\/messages$/, "publishFilter"],
  ],
  IntegrationAssessment: [any("service key")],
  OpenConnectors: [any("OpenConnectors_User")],
  EdgeIntegrationCell: [
    [/^GET \/local\/api\/eic\/v1\//, "IntegrationCellOperationCockpitRead"],
    [/^\w+ \/local\/api\/eic\/v1\//, "IntegrationCellOperationCockpitWrite"],
    [new RegExp(`/api/v1/${PARTNER_DIRECTORY}\\b`), "AuthGroup_TenantPartnerDirectoryConfigurator"],
    [/^GET \/local\/api\/v1\/(?:MessageStoreEntr\w+|MessagingMessages)\(.*\)\/\$value$/, "MessagePayloadsRead"],
    [/^GET \/local\/api\/v1\/(?:MessageProcessingLogs|MessageStoreEntr\w+)\b/, "MonitoringDataRead"],
    [/^GET \/local\/api\/v1\/(?:DataStoreEntries\(.*\)\/\$value$|Variables\b)/, "DataStorePayloadsRead"],
    [/^GET \/local\/api\/v1\/(?:DataStores|DataStoreEntries|JmsBrokers|Messaging\w+)\b/, "DataStoresAndQueuesRead"],
    [/^DELETE \/local\/api\/v1\/Messaging\w+/, "DataStoresAndQueuesDelete"],
    [/^POST \/local\/api\/v1\/\w*(?:[Rr]etry|[Mm]ove)\w*/, "QueuesRetry"],
  ],
};

/** The permission SAP asks for; undefined when the table above doesn't know the request. */
export function permissionFor(domain: string, request: string): string | undefined {
  return RULES[domain]?.find(([pattern]) => pattern.test(request))?.[1];
}

/** APIPortal.Administrator may do everything APIPortal.Guest may. */
export const INCLUDED: Readonly<Record<string, readonly string[]>> = {
  "APIPortal.Administrator": ["APIPortal.Guest"],
};
