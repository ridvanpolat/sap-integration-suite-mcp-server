/**
 * src/core/domains.ts
 *
 * The domain manifest: the single place that lists the SAP Integration Suite
 * domains (docs/adr/0001). Configuration parsing, registration, the export
 * tool and the client factory all derive from it. Adding a domain means one
 * entry here plus the domain folder `src/domains/<module>/`.
 *
 * This module imports nothing, so every layer can depend on it without cycles.
 */

export type DomainAuthKind = "oauth2" | "open-connectors";

export interface DomainManifestEntry {
  /** Stable machine key (tool routing, export tool, logs, metrics). */
  readonly key: string;
  readonly displayName: string;
  /** Key of the domain block in EnvConfig. */
  readonly configKey: string;
  /** Prefix of the environment variables, e.g. SAP_CPI -> SAP_CPI_URL. */
  readonly envPrefix: string;
  readonly auth: DomainAuthKind;
  readonly csrf: { readonly enabled: boolean; readonly fetchPath: string };
  /** Folder under src/domains/ whose index module exports the domain module. */
  readonly module: string;
}

export const DOMAIN_MANIFEST = [
  {
    key: "cloud-integration",
    displayName: "Cloud Integration",
    configKey: "cpi",
    envPrefix: "SAP_CPI",
    auth: "oauth2",
    csrf: { enabled: true, fetchPath: "/api/v1/" },
    module: "CloudIntegration",
  },
  {
    key: "api-management",
    displayName: "API Management",
    configKey: "apim",
    envPrefix: "SAP_APIM",
    auth: "oauth2",
    csrf: { enabled: true, fetchPath: "/apiportal/api/1.0/Management.svc/" },
    module: "APIManagement",
  },
  {
    key: "event-mesh",
    displayName: "Event Mesh",
    configKey: "em",
    envPrefix: "SAP_EM",
    auth: "oauth2",
    csrf: { enabled: false, fetchPath: "/" },
    module: "EventMesh",
  },
  {
    key: "integration-assessment",
    displayName: "Integration Assessment",
    configKey: "ia",
    envPrefix: "SAP_IA",
    auth: "oauth2",
    csrf: { enabled: true, fetchPath: "/intas/entities/v1/" },
    module: "IntegrationAssessment",
  },
  {
    key: "open-connectors",
    displayName: "Open Connectors",
    configKey: "oc",
    envPrefix: "SAP_OC",
    auth: "open-connectors",
    csrf: { enabled: false, fetchPath: "/" },
    module: "OpenConnectors",
  },
  {
    key: "edge-integration-cell",
    displayName: "Edge Integration Cell",
    configKey: "eic",
    envPrefix: "SAP_EIC",
    auth: "oauth2",
    csrf: { enabled: true, fetchPath: "/api/v1/" },
    module: "EdgeIntegrationCell",
  },
] as const satisfies readonly DomainManifestEntry[];

export type DomainEntry = (typeof DOMAIN_MANIFEST)[number];
export type DomainKey = DomainEntry["key"];
export type DomainConfigKey = DomainEntry["configKey"];

export const DOMAIN_KEYS = DOMAIN_MANIFEST.map((d) => d.key) as [DomainKey, ...DomainKey[]];

export function manifestEntry(key: DomainKey): DomainEntry;
export function manifestEntry(key: string): DomainEntry | undefined;
export function manifestEntry(key: string): DomainEntry | undefined {
  return DOMAIN_MANIFEST.find((d) => d.key === key);
}
