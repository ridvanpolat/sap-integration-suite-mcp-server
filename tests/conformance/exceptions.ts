/**
 * tests/conformance/exceptions.ts
 *
 * What the server sends although SAP's definitions in specs/ don't list it (ADR 0015). Every entry
 * says why and links to SAP's documentation. An entry that no request uses fails the test.
 */

const DOCS = "https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs";

export interface RequestException {
  /** Folder under specs/, as in `Operation.domain`. */
  readonly domain: string;
  readonly method: string;
  /** Service root on a tenant, and the path below it in SAP's notation. */
  readonly server: string;
  readonly template: string;
  /** Query options the server may send with it. */
  readonly query: readonly string[];
  readonly reason: string;
  readonly documentation: string;
}

export const REQUEST_EXCEPTIONS: readonly RequestException[] = [
  {
    domain: "CloudIntegration",
    method: "GET",
    server: "/api/v1",
    template: "/MessageProcessingLogs('{MessageGuid}')/Runs",
    query: ["$expand"],
    reason:
      "Runs and RunSteps are part of the data model in SAP's definition, and its example answers link to this path, but it is not listed as an operation. The steps of a message are offered nowhere else.",
    documentation: "https://api.sap.com/api/MessageProcessingLogs/overview",
  },
  {
    domain: "CloudIntegration",
    method: "GET",
    server: "/api/v1",
    template: "/MessageProcessingLogCustomHeaderProperties",
    query: ["$filter", "$expand", "$top", "$skip", "$inlinecount"],
    reason: "SAP documents this request, with $filter and $expand=Log, as the search by a custom header property.",
    documentation: `${DOCS}/use-custom-header-properties-to-search-for-message-processing-logs-d4b5839.md`,
  },
  {
    domain: "APIManagement",
    method: "GET",
    server: "/apiportal/api/1.0/Management.svc",
    template: "/VirtualHosts",
    query: ["$filter", "$select", "$orderby", "$top", "$skip", "$expand"],
    reason: "SAP documents this request as the way to read the ID of a virtual host.",
    documentation: `${DOCS}/configuring-a-custom-domain-for-a-virtual-host-6b9e5a3.md`,
  },
];

/** Query options that SAP documents for one operation, and not in its definition. */
export const OPTION_EXCEPTIONS: readonly RequestException[] = [
  {
    domain: "CloudIntegration",
    method: "GET",
    server: "/api/v1",
    template: "/MessageProcessingLogs",
    query: ["filterCustomHeaderProperties"],
    reason:
      "SAP documents this option for the list of messages, alone and with $filter, as the way to filter it by a custom header property.",
    documentation: `${DOCS}/query-options-99f4b70.md`,
  },
];

/**
 * Query options SAP documents for a whole API instead of per operation. `except` names the entities
 * for which the same page excludes them.
 */
export const GENERAL_QUERY_OPTIONS: Readonly<
  Record<string, { readonly options: readonly string[]; readonly except: RegExp; readonly documentation: string }>
> = {
  CloudIntegration: {
    options: ["$expand", "$filter", "$inlinecount", "$orderby", "$select", "$skip", "$top"],
    except: /^\/(DataStores|DataStoreEntries|Variables)\b/,
    documentation: `${DOCS}/query-options-99f4b70.md`,
  },
};
