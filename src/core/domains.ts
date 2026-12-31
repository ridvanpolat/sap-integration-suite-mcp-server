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

/** One API of a domain, as SAP publishes it (docs/adr/0015). */
export interface SapService {
  /** Path of the service on a tenant, from the server entries of SAP's definitions in specs/. */
  readonly root: string;
  /**
   * How writes get their CSRF token: "fetch" reads it at the service root, as SAP documents;
   * "on-demand" does so once SAP refuses a write with `X-CSRF-Token: Required`, for services whose
   * definition doesn't mention a token; "none" for services without writes or without a token.
   */
  readonly csrf: "fetch" | "on-demand" | "none";
  /** Base URLs at which SAP offers this service, and no other of the domain. Unset: any other base URL. */
  readonly onlyAt?: RegExp;
  /** Resources that SAP offers in one environment of SAP BTP only, as its definitions say. */
  readonly onlyIn?: Readonly<Partial<Record<BtpEnvironment, readonly string[]>>>;
}

export type BtpEnvironment = "Cloud Foundry" | "Neo";

/** Hosts that show the environment a tenant runs in. Behind a gateway or a custom host it isn't known. */
export const ENVIRONMENT_HOSTS: Readonly<Record<BtpEnvironment, RegExp>> = {
  "Cloud Foundry": /\.cfapps\./,
  Neo: /[-.]tmn\..+\.ondemand\.com$/,
};

/** The environment that a host shows, if it does. */
export const environmentAt = (host: string): BtpEnvironment | undefined =>
  (Object.keys(ENVIRONMENT_HOSTS) as BtpEnvironment[]).find((name) => ENVIRONMENT_HOSTS[name].test(host));

export interface DomainManifestEntry {
  /** Stable machine key (tool routing, export tool, logs, metrics). */
  readonly key: string;
  readonly displayName: string;
  /** Key of the domain block in EnvConfig. */
  readonly configKey: string;
  /** Prefix of the environment variables, e.g. SAP_CPI -> SAP_CPI_URL. */
  readonly envPrefix: string;
  readonly auth: DomainAuthKind;
  /** Published services of the domain. A request outside of them is not sent. */
  readonly services: readonly SapService[];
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
    services: [
      {
        root: "/api/v1",
        csrf: "fetch",
        onlyIn: {
          "Cloud Foundry": [
            "ArchivingConfigurations",
            "ArchivingKeyPerformanceIndicators",
            "B2BArchivingConfigurations",
            "B2BArchivingKeyPerformanceIndicators",
            "ExternalLoggingActivationStatus",
          ],
          Neo: ["CertificateUserMappings", "SecureParameters"],
        },
      },
    ],
    module: "CloudIntegration",
  },
  {
    key: "api-management",
    displayName: "API Management",
    configKey: "apim",
    envPrefix: "SAP_APIM",
    auth: "oauth2",
    services: [
      { root: "/apiportal/api/1.0/Management.svc", csrf: "fetch" },
      { root: "/apiportal/api/1.0/AccessControl.svc", csrf: "none" },
      { root: "/apiportal/operations/1.0/Configuration.svc", csrf: "none" },
      { root: "/api/1.0/AnalyticsService", csrf: "none" },
      { root: "/odata/1.0/data.svc", csrf: "none" },
      { root: "/apidiscovery/v1", csrf: "none" },
      { root: "/configuration/v1/sap.graph", csrf: "none" },
    ],
    module: "APIManagement",
  },
  {
    key: "event-mesh",
    displayName: "Event Mesh",
    configKey: "em",
    envPrefix: "SAP_EM",
    auth: "oauth2",
    services: [
      { root: "/sap-event-mesh/rest/api/v1", csrf: "none" },
      { root: "/sap-event-mesh/sap/ems/v1", csrf: "none" },
      { root: "/messagingrest/v1", csrf: "none" },
    ],
    module: "EventMesh",
  },
  {
    key: "integration-assessment",
    displayName: "Integration Assessment",
    configKey: "ia",
    envPrefix: "SAP_IA",
    auth: "oauth2",
    services: [
      { root: "/intas/entities/v1", csrf: "on-demand" },
      { root: "/intas/management/v1", csrf: "on-demand" },
    ],
    module: "IntegrationAssessment",
  },
  {
    key: "open-connectors",
    displayName: "Open Connectors",
    configKey: "oc",
    envPrefix: "SAP_OC",
    auth: "open-connectors",
    services: [{ root: "/elements/api-v2", csrf: "none" }],
    module: "OpenConnectors",
  },
  {
    key: "edge-integration-cell",
    displayName: "Edge Integration Cell",
    configKey: "eic",
    envPrefix: "SAP_EIC",
    auth: "oauth2",
    services: [
      { root: "/local/api/v1", csrf: "fetch" },
      { root: "/local/api/eic/v1", csrf: "fetch" },
      // Partner directory through SAP's cloud access instead of the edge host.
      { root: "/api/v1", csrf: "fetch", onlyAt: /\/location\/[^/]+$/ },
    ],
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
