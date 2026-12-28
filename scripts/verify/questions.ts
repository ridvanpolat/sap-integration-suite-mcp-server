/**
 * scripts/verify/questions.ts
 *
 * Questions that the outcome of a tool doesn't answer: how SAP's log files look, which way to search by a custom
 * header works, whether messages can be filtered by what a flow writes into the log, which form of a request is
 * faster, what the number in a list counts, whether a list by the end of the messages is in order, whether a flow
 * keeps its content hash, whether that covers its parameters, how SAP names and hands out versions, where a script
 * collection keeps its files, which words the result of a guideline check has, and which sign-in an edge runtime
 * accepts. Only reads, and like the rest of the report no value of the tenant.
 */

import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import type { EnvConfig } from "../../src/config/env.js";
import { contentHash } from "../../src/core/content-hash.js";
import type { FetchLike } from "../../src/core/http/transport.js";
import type { BinaryPayload, SapClient } from "../../src/core/http/types.js";
import { SapApiError } from "../../src/core/errors.js";
import { odataAnd, odataEq, odataKey } from "../../src/core/odata.js";
import { readCollection } from "../../src/core/odata-pages.js";
import { readZip, type ZipFile } from "../../src/core/zip.js";
import {
  ARCHIVE_LIMITS,
  artifactPath,
  downloadArchive,
  type ArtifactType,
} from "../../src/domains/CloudIntegration/tools/artifact-files.js";
import { countMessages, epochMs } from "../../src/domains/CloudIntegration/tools/diagnostics-support.js";
import { parseAccessLogLine } from "../../src/domains/CloudIntegration/tools/diagnostics-tenant.js";
import {
  guidelineChecks,
  readGuidelines,
  type GuidelineCheck,
} from "../../src/domains/CloudIntegration/tools/guidelines.js";
import type { Entry } from "./examples.js";
import { patternsOf } from "./names.js";
import { mediaTypeOf } from "./recorder.js";

export interface Answer {
  readonly question: string;
  readonly facts: readonly string[];
}

const MESSAGES = "/api/v1/MessageProcessingLogs";
const HEADERS = "/api/v1/MessageProcessingLogCustomHeaderProperties";
const MAX_LOG_BYTES = 64 * 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const WEEK_MS = 7 * 24 * HOUR_MS;

interface Timed<T> {
  readonly data?: T;
  /** Outcome and time, e.g. `200 in 1.2 s` or `501 UPSTREAM_ERROR in 0.3 s`. */
  readonly said: string;
}

async function timed<T>(read: () => Promise<T>): Promise<Timed<T>> {
  const start = performance.now();
  const seconds = () => `in ${((performance.now() - start) / 1000).toFixed(1)} s`;
  try {
    return { data: await read(), said: `200 ${seconds()}` };
  } catch (error) {
    const said = error instanceof SapApiError ? `${error.status || ""} ${error.code}`.trim() : "no answer";
    return { said: `${said} ${seconds()}` };
  }
}

const list = (client: SapClient, path: string, query: Record<string, string | number | undefined> = {}) =>
  timed(async () => (await readCollection<Entry>(client, path, query)).items);

const textsOf = (entries: readonly Entry[], name: string) =>
  entries.map((entry) => entry[name]).filter((value) => typeof value === "string");

function countBy(values: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].map(([value, count]) => `\`${value}\` (${count})`).join(", ") || "none";
}

/** SAP documents the Log Files API for Neo only (docs/sap-api-policy.md). */
async function logFiles(client: SapClient): Promise<string[]> {
  const all = await list(client, "/api/v1/LogFiles");
  const facts = [`List of all files: ${all.said}, files: ${all.data?.length ?? 0}.`];
  const http = await list(client, "/api/v1/LogFiles", { $filter: odataEq("LogFileType", "http") });
  facts.push(`List with \`LogFileType eq 'http'\`: ${http.said}, files: ${http.data?.length ?? 0}.`);
  const files = all.data ?? [];
  if (files.length === 0) return facts;

  facts.push(`Values of \`LogFileType\`: ${countBy(textsOf(files, "LogFileType"))}.`);
  facts.push(`Names: ${patternsOf(textsOf(files, "Name"), 5).join(", ")}.`);
  facts.push(`Applications: ${patternsOf(textsOf(files, "Application"), 3).join(", ")}.`);

  const newest = [
    ...(http.data?.length ? http.data : files.filter((file) => /http|access/i.test(String(file["Name"])))),
  ]
    .filter((file) => Number(file["Size"]) !== 0)
    .sort((a, b) => (epochMs(b["LastModified"]) ?? 0) - (epochMs(a["LastModified"]) ?? 0))[0];
  if (!newest) return [...facts, "No access log to download."];

  const key = odataKey({ Name: String(newest["Name"]), Application: String(newest["Application"]) });
  const download = await timed(
    async () =>
      (
        await client.request<BinaryPayload>({
          method: "GET",
          path: `/api/v1/LogFiles${key}/$value`,
          responseType: "binary",
          maxResponseBytes: MAX_LOG_BYTES,
        })
      ).data,
  );
  if (!download.data) return [...facts, `Download of the newest access log: ${download.said}.`];

  const bytes = Buffer.from(download.data.base64, "base64");
  const packed =
    bytes[0] === 0x1f && bytes[1] === 0x8b ? "gzip" : bytes.subarray(0, 2).toString() === "PK" ? "zip" : "";
  const text = packed === "gzip" ? gunzipSync(bytes, { maxOutputLength: MAX_LOG_BYTES }) : bytes;
  const size = Number(newest["Size"]);
  const times = (length: number) => `${(size / length).toFixed(2)} ×`;
  const counts =
    size === bytes.length
      ? "the bytes sent"
      : size === text.length
        ? "the bytes unpacked"
        : `something else: ${times(bytes.length)} the bytes sent, ${times(text.length)} the bytes unpacked`;
  facts.push(
    `Download of the newest access log: ${download.said}, ${(bytes.length / 1024).toFixed(0)} KiB, ${packed || "not packed"}, media type \`${mediaTypeOf(download.data.contentType)}\`.`,
    `\`Size\` counts ${counts}.`,
  );
  if (packed !== "zip") {
    const lines = text
      .toString("utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim());
    const read = lines.filter((line) => parseAccessLogLine(line).status !== undefined).length;
    facts.push(
      `The access log tool reads ${read} of ${lines.length} lines.`,
      `Lines: ${patternsOf(lines, 3).join(", ")}.`,
    );
  }
  return facts;
}

/** The tool expands `Log`; SAP also documents a filter on the messages themselves. */
async function customHeaderSearch(client: SapClient): Promise<string[]> {
  const some = await list(client, HEADERS, { $top: 1 });
  const { Id: id, Name: name, Value: value } = some.data?.[0] ?? {};
  if (typeof name !== "string" || typeof value !== "string") {
    return [`List of the properties: ${some.said}. No example on this tenant.`];
  }
  const guids = (entries: readonly Entry[] = []) => new Set(textsOf(entries, "MessageGuid"));
  const expanded = await list(client, HEADERS, {
    $filter: odataAnd(odataEq("Name", name), odataEq("Value", value)),
    $expand: "Log",
    $top: 100,
  });
  const logs = (expanded.data ?? []).map((hit) => hit["Log"]).filter((log) => log !== null && typeof log === "object");
  const text = (raw: string) => `'${raw.replaceAll("'", "''")}'`;
  const direct = await list(client, MESSAGES, {
    filterCustomHeaderProperties: `${text(name)} eq ${text(value)}`,
    $top: 100,
  });
  const facts = [
    `Properties by name and value with \`$expand=Log\`, as the tool asks: ${expanded.said}, hits: ${expanded.data?.length ?? 0}, with their message: ${logs.length}.`,
    `Messages with \`filterCustomHeaderProperties\`: ${direct.said}, messages: ${direct.data?.length ?? 0}.`,
  ];
  const [a, b] = [guids(logs as Entry[]), guids(direct.data)];
  if (a.size > 0 && b.size > 0) {
    const same = a.size === b.size && [...a].every((guid) => b.has(guid));
    facts.push(same ? "Both name the same messages." : "They name different messages.");
  }
  if (typeof id === "string" || typeof id === "number") {
    const one = await timed(() => client.get(`${HEADERS}${odataKey(String(id))}/Log`));
    facts.push(`The message of one property (\`…('id')/Log\`): ${one.said}.`);
  }
  return facts;
}

/** What `messageFilter` takes from SAP's documentation (docs/adr/0027). */
async function messageFilters(client: SapClient): Promise<string[]> {
  const read = (query: Record<string, string | number>) =>
    timed(() =>
      readCollection<Entry>(client, MESSAGES, { $orderby: "LogEnd desc", $inlinecount: "allpages", ...query }),
    );
  const latest = await read({ $top: 200 });
  const messages = latest.data?.items ?? [];
  const facts = [`The latest messages: ${latest.said}, messages: ${messages.length}.`];
  for (const property of ["Sender", "Receiver", "ApplicationMessageType"]) {
    const [value] = textsOf(messages, property).filter(Boolean);
    if (value === undefined) {
      facts.push(`\`${property}\`: none of them has one.`);
      continue;
    }
    const { data, said } = await read({ $filter: odataEq(property, value), $top: 200 });
    const fitting = data?.items.filter((entry) => entry[property] === value).length;
    facts.push(
      `\`${property} eq …\`: ${said}, messages: ${data?.items.length ?? 0}, with this value: ${fitting ?? 0}.`,
    );
  }

  const some = await list(client, HEADERS, { $top: 100 });
  const isPlain = (text: unknown): text is string => typeof text === "string" && text !== "" && !text.includes("'");
  const example = some.data?.find(({ Name: name, Value: value }) => isPlain(name) && isPlain(value));
  if (!example) return [...facts, `Custom header properties: ${some.said}. No example on this tenant.`];
  const byHeader = (value: string) => ({ filterCustomHeaderProperties: `'${String(example["Name"])}' eq '${value}'` });
  const [own, nobodys, next] = [
    await read({ ...byHeader(String(example["Value"])), $top: 1 }),
    await read({ ...byHeader("(a value that no message has)"), $top: 1 }),
    await read({ ...byHeader(String(example["Value"])), $top: 1, $skip: 1 }),
  ];
  const counted = ({ data: { items, total } = { items: [], complete: true } }: typeof own) => {
    const number =
      total === undefined ? "none" : total > items.length ? "more" : total === items.length ? "as many" : "fewer";
    return `messages: ${items.length}, their number: ${number}`;
  };
  return [
    ...facts,
    `\`filterCustomHeaderProperties\`, one message: ${own.said}, ${counted(own)}.`,
    `With a value that no message has: ${nobodys.said}, ${counted(nobodys)}. SAP ignores the option if it has messages or more.`,
    `With the first value and \`$skip=1\`: ${next.said}, ${counted(next)}.`,
  ];
}

/** SAP recommends asking for an ID without other filters; the search by business key adds them. */
async function idFilters(client: SapClient): Promise<string[]> {
  const latest = await list(client, MESSAGES, { $top: 1, $select: "CorrelationId", $orderby: "LogStart desc" });
  const id = latest.data?.[0]?.["CorrelationId"];
  if (typeof id !== "string") return [`Latest message: ${latest.said}. No example on this tenant.`];
  const since = new Date(Date.now() - WEEK_MS).toISOString().slice(0, 19);
  const query = { $top: 10, $inlinecount: "allpages" };
  const alone = await list(client, MESSAGES, { ...query, $filter: odataEq("CorrelationId", id) });
  const combined = await list(client, MESSAGES, {
    ...query,
    $filter: odataAnd(odataEq("CorrelationId", id), odataEq("Status", "COMPLETED"), `LogStart ge datetime'${since}'`),
  });
  return [`Correlation ID alone: ${alone.said}.`, `With status and time: ${combined.said}.`];
}

/** The message tools take the number in a list for all matches. SAP's API definition says "retrieved entries". */
async function numberInList(client: SapClient): Promise<string[]> {
  // Without the last hour, so that no message arrives between the two requests.
  const [since, until] = [WEEK_MS, HOUR_MS].map((ago) => new Date(Date.now() - ago).toISOString().slice(0, 19));
  const filter = `LogStart ge datetime'${since}' and LogStart lt datetime'${until}'`;
  const listed = await timed(() =>
    readCollection<Entry>(client, MESSAGES, {
      $filter: filter,
      $top: 1,
      $inlinecount: "allpages",
      $select: "MessageGuid",
    }),
  );
  const counted = await timed(() => countMessages(client, { filter }));
  const facts = [`List of one message with \`$inlinecount\`: ${listed.said}. \`$count\`: ${counted.said}.`];
  if (!listed.data || counted.data === undefined) return facts;
  const { items, total } = listed.data;
  if (counted.data <= items.length) return [...facts, "Too few messages to tell."];
  if (total === undefined) return [...facts, "The list has no number."];
  if (total === counted.data) return [...facts, "Both give the same number."];
  return [
    ...facts,
    total === items.length ? "The list counts its own entries only." : "The list gives another number.",
  ];
}

/** SAP documents these for a message, and not which of them have an end. */
const STATUSES = ["COMPLETED", "FAILED", "RETRY", "ESCALATED", "PROCESSING", "CANCELLED", "DISCARDED", "ABANDONED"];

const orderOf = (ends: readonly number[]) => {
  const rises = (unit: number) =>
    ends.every((end, i) => i === 0 || Math.floor(end / unit) >= Math.floor((ends[i - 1] ?? 0) / unit));
  return rises(1) ? "in order" : rises(1000) ? "in order of their seconds only" : "not in order";
};

/** What sap_cpi_list_ended_messages takes from SAP's documentation (docs/adr/0026). */
async function messagesByEnd(client: SapClient): Promise<string[]> {
  const read = (query: Record<string, string | number>) =>
    timed(() => readCollection<Entry>(client, MESSAGES, { $select: "MessageGuid,LogEnd", ...query }, 1));
  const [since, until] = [WEEK_MS, 0].map((ago) => new Date(Date.now() - ago).toISOString().slice(0, 19));
  const week = { $filter: `LogEnd ge datetime'${since}' and LogEnd lt datetime'${until}'`, $orderby: "LogEnd" };
  const listed = await read({ ...week, $top: 1000 });
  const messages = listed.data?.items ?? [];
  const ends = messages.map((entry) => epochMs(entry["LogEnd"])).filter((end) => end !== undefined);
  const inSecond = new Map<number, number>();
  for (const second of ends.map((end) => Math.floor(end / 1000))) inSecond.set(second, (inSecond.get(second) ?? 0) + 1);
  const facts = [
    `Up to 1,000 messages of a week by their end: ${listed.said}, messages: ${messages.length}, without an end: ${messages.length - ends.length}, ${orderOf(ends)}, at most ${Math.max(0, ...inSecond.values())} in one second.`,
  ];

  const properties = { $select: "MessageGuid,LogEnd,CustomHeaderProperties", $expand: "CustomHeaderProperties" };
  const expanded = await read({ ...week, ...properties, $top: 1000 });
  const linked = (expanded.data?.items ?? []).map(({ CustomHeaderProperties: value }) => value);
  const inline = linked.map((value) => (value as { results?: unknown } | null | undefined)?.results ?? value);
  const lists = inline.filter((value) => Array.isArray(value));
  facts.push(
    `The same with \`$expand=CustomHeaderProperties\`: ${expanded.said}, messages: ${linked.length}, with a list of their properties: ${lists.length}, properties: ${lists.flat().length}.`,
  );

  const newest = await read({ $orderby: "LogEnd desc", $top: 1 });
  const end = epochMs(newest.data?.items[0]?.["LogEnd"]);
  const ago = end === undefined ? "none has an end" : `it ended ${Math.round((Date.now() - end) / 1000)} s before`;
  facts.push(`The message that ended last: ${newest.said}, ${ago}.`);

  const byStatus: string[] = [];
  for (const status of STATUSES) {
    const { data, said } = await read({ $filter: odataEq("Status", status), $top: 50 });
    const withEnd = data?.items.filter((entry) => epochMs(entry["LogEnd"]) !== undefined).length;
    byStatus.push(`\`${status}\` ${data ? `${withEnd} of ${data.items.length}` : said}`);
  }
  return [...facts, `Messages that have an end, of up to 50 with each status: ${byStatus.join(", ")}.`];
}

/** The tool asks with the first part of the host name and assumes that SAP ignores the key. */
async function externalLogging(client: SapClient, host: string): Promise<string[]> {
  const ask = (key: string) =>
    timed(async () => (await client.get<Entry>(`/api/v1/ExternalLoggingActivationStatus${odataKey(key)}`)).data);
  const own = await ask(host.split(".")[0] ?? "tenant");
  const other = await ask("tenant");
  const same = own.data && other.data && JSON.stringify(own.data) === JSON.stringify(other.data);
  return [
    `With the first part of the host name: ${own.said}.`,
    `With another name: ${other.said}${own.data && other.data ? `, ${same ? "the same" : "another"} answer` : ""}.`,
  ];
}

/** Artifacts of one type that run on the tenant, or why there are none. */
async function deployed(client: SapClient, type: ArtifactType): Promise<{ found: Entry[]; none: string }> {
  const { data, said } = await list(client, "/api/v1/IntegrationRuntimeArtifacts", { $select: "Id,Type,Version" });
  const found = (data ?? []).filter(({ Type: name }) => name === type.toUpperCase());
  return { found, none: `Deployed artifacts: ${said}. No example on this tenant.` };
}

const pathOf = (id: unknown, version: unknown, type: ArtifactType = "integration_flow") =>
  artifactPath({ type, id: String(id), version: String(version) });

/** The archive of a saved version, and its files. */
const download = (client: SapClient, id: unknown, version: unknown, type?: ArtifactType) =>
  timed(async () => {
    const archive = await downloadArchive(client, pathOf(id, version, type));
    return { archive, files: await readZip(archive, ARCHIVE_LIMITS) };
  });

const HASHED_FLOWS = 3;
/** Kinds of file that every exported flow can have. Any other name could be the customer's own. */
const KNOWN_KIND = /\.(?:MF|prop|propdef|project|iflw|mmap|groovy|gsh|js|xsl|xslt|xsd|wsdl|edmx|json|jar)$/;

const hashesOf = (files: readonly ZipFile[]) => new Map(files.map((file) => [file.path, contentHash([file])]));

/** docs/content-hash.md takes out what SAP is known to write at an export. Here a tenant shows whether that is all. */
async function contentHashes(client: SapClient): Promise<string[]> {
  const { found: flows, none } = await deployed(client, "integration_flow");
  if (flows.length === 0) return [none];
  const facts: string[] = [];
  for (const [index, { Id: id }] of flows.slice(0, HASHED_FLOWS).entries()) {
    const first = await download(client, id, "active");
    // The date line that Java writes has seconds.
    await pause(1_100);
    const second = await download(client, id, "active");
    const what = `Flow ${index + 1}: ${first.said}, then ${second.said}`;
    if (!first.data || !second.data) {
      facts.push(`${what}.`);
      continue;
    }
    const later = hashesOf(second.data.files);
    const changed = [...hashesOf(first.data.files)].filter(([path, hash]) => later.get(path) !== hash);
    const kinds = changed.map(([path]) => KNOWN_KIND.exec(path)?.[0] ?? "another kind");
    const archives = first.data.archive.equals(second.data.archive) ? "the same archive" : "another archive";
    const hashes = contentHash(first.data.files) === contentHash(second.data.files) ? "the same hash" : "another hash";
    facts.push(`${what}; ${archives}, ${hashes}${kinds.length > 0 ? `; files that differ: ${countBy(kinds)}` : ""}.`);
  }
  return facts;
}

const PARAMETERS = /(?:^|\/)parameters\.prop$/;

/** The entries of a file as Java writes it. */
function propertiesOf(content: string): Map<string, string> {
  const escaped = (text: string) =>
    text.replace(/\\(?:u([0-9A-Fa-f]{4})|(.))/g, (_whole, code: string | undefined, sign: string) =>
      code ? String.fromCharCode(parseInt(code, 16)) : ({ n: "\n", r: "\r", t: "\t" }[sign] ?? sign),
    );
  const lines = content.replace(/\\\r?\n[ \t]*/g, "").split(/\r?\n/);
  return new Map(
    lines.flatMap((line) => {
      const [, name, value = ""] = /^\s*([^#!\s](?:\\.|[^\\=:\s])*)\s*[=:]?\s*(.*)$/.exec(line) ?? [];
      return name === undefined ? [] : [[escaped(name), escaped(value)] as const];
    }),
  );
}

/** After a change of a parameter the content hash should be another one (docs/adr/0023, section 4). */
async function parameters(client: SapClient): Promise<string[]> {
  const { found: flows, none } = await deployed(client, "integration_flow");
  if (flows.length === 0) return [none];
  const seen: string[] = [];
  for (const { Id: id } of flows.slice(0, HASHED_FLOWS)) {
    const [{ data: archive }, { data: configured }] = [
      await download(client, id, "active"),
      await list(client, `${pathOf(id, "active")}/Configurations`),
    ];
    if (!archive || !configured) continue;
    const file = archive.files.find((entry) => PARAMETERS.test(entry.path));
    const kept = propertiesOf(file?.content.toString("utf8") ?? "");
    for (const { ParameterKey: name, ParameterValue: value } of configured) {
      const own = kept.get(String(name));
      seen.push(own === undefined ? "not in the archive" : own === (value ?? "") ? "the same" : "another value there");
    }
  }
  return [`Parameters of up to ${HASHED_FLOWS} flows, in SAP's list and in the archive: ${countBy(seen)}.`];
}

/** Each takes a request of its own. */
const COMPARED_FLOWS = 20;
/** SAP documents no name for the version of a draft. A number and this word say nothing about a tenant. */
const versionName = (version: unknown) =>
  /^\d+\.\d+\.\d+$/.test(String(version)) ? "1.2.3" : /^active$/i.test(String(version)) ? String(version) : "other";

/**
 * SAP documents a number for "retrieving the current version" and drafts for its editor only. To compare two versions
 * takes the files of an earlier one (docs/adr/0022).
 */
async function versions(client: SapClient): Promise<string[]> {
  const { found: flows, none } = await deployed(client, "integration_flow");
  if (flows.length === 0) return [none];
  const names: string[] = [];
  let earlier: Entry | undefined;
  for (const flow of flows.slice(0, COMPARED_FLOWS)) {
    const { data, said } = await timed(async () => (await client.get<Entry>(pathOf(flow["Id"], "active"))).data);
    names.push(data ? versionName(data["Version"]) : said.replace(/ in .*/, ""));
    if (data && data["Version"] !== flow["Version"]) earlier ??= flow;
  }
  const facts = [`The current version of a saved flow, as SAP names it: ${countBy(names)}.`];
  if (!earlier) {
    return [...facts, "No flow runs another version than the current one, so none was asked for by its number."];
  }
  const { Id: id, Version: number } = earlier;
  const [current, other] = [await download(client, id, "active"), await download(client, id, number)];
  if (!current.data || !other.data) return [...facts, `A version that runs, by its number: ${other.said}.`];
  const manifest = other.data.files.find(({ path }) => path === "META-INF/MANIFEST.MF")?.content.toString("utf8");
  const named = /^Bundle-Version:\s*(\S+)/m.exec(manifest ?? "")?.[1];
  const files =
    contentHash(current.data.files) === contentHash(other.data.files) ? "the same files as" : "other files than";
  return [
    ...facts,
    `A version that runs, by its number: ${other.said}, with ${files} the current one. Its manifest names ${named === number ? "this" : named ? "another" : "no"} number.`,
  ];
}

/** Folders that SAP's own archives have. */
const KNOWN_FOLDER = /^(?:META-INF|src\/main\/resources(?:\/(?:script|mapping|xsd|wsdl|edmx|json|lib))?|\.)$/;

/** SAP picks the folder of a new script. A caller names the script by its path afterwards (docs/adr/0023). */
async function scriptFolders(client: SapClient): Promise<string[]> {
  const { found, none } = await deployed(client, "script_collection");
  const [collection] = found;
  if (!collection) return [none];
  const { data, said } = await download(client, collection["Id"], "active", "script_collection");
  if (!data) return [`Download of one: ${said}.`];
  const folders = data.files.map((file) => path.posix.dirname(file.path));
  const shown = folders.map((folder) => (KNOWN_FOLDER.test(folder) ? folder : "another folder"));
  return [`Download of one: ${said}, files by folder: ${countBy(shown)}.`];
}

/** Of a guideline. SAP sets them, and documents the values of hardly any (docs/adr/0024). */
const GUIDELINE_FIELDS = ["Compliance", "Applicability", "Severity", "IsGuidelineSkipped"];
const wordOf = (value: unknown) => (/^[A-Za-z][A-Za-z _-]{0,30}$/.test(String(value)) ? String(value) : "another form");

async function guidelineResults(client: SapClient): Promise<string[]> {
  const { found: flows, none } = await deployed(client, "integration_flow");
  if (flows.length === 0) return [none];
  const answers: string[] = [];
  const checked: Array<GuidelineCheck & { readonly saved: string }> = [];
  for (const { Id: id } of flows.slice(0, COMPARED_FLOWS)) {
    const saved = pathOf(id, "active");
    const { data, said } = await timed(() => guidelineChecks(client, saved));
    answers.push(data ? (data.length > 0 ? "a result" : "none") : said.replace(/ in .*/, ""));
    checked.push(...(data ?? []).map((check) => ({ ...check, saved })));
  }
  const facts = [`Results of checks, by flow: ${countBy(answers)}.`];
  const example = checked.find(({ id }) => id !== undefined);
  if (example?.id === undefined) return facts;
  facts.push(
    `\`ExecutionStatus\`: ${countBy(checked.map(({ status }) => wordOf(status)))}.`,
    `\`ArtifactVersion\`: ${countBy(checked.map(({ version }) => versionName(version)))}.`,
  );
  const { id, saved } = example;
  const { data: rows, said } = await timed(() => readGuidelines(client, saved, id));
  return [
    ...facts,
    `Guidelines of one check: ${said}, ${rows?.length ?? 0} of them.`,
    ...GUIDELINE_FIELDS.map((field) => `\`${field}\`: ${countBy((rows ?? []).map((row) => wordOf(row[field])))}.`),
  ];
}

/**
 * SAP documents client certificates and Basic authentication for the local API of an edge runtime
 * (https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Edge_Integration_Cell/local-odata-api-access-fe61332.md).
 * The server sends a bearer token.
 */
export async function askEdgeRuntime(client: SapClient, config: EnvConfig, fetch: FetchLike): Promise<Answer[]> {
  const { url, clientId, clientSecret } = config.eic;
  const path = "/local/api/eic/v1/Components/$count";
  // SAP's cloud access serves the partner directory alone.
  if (!url || !clientId || !clientSecret || url.includes("/location/")) return [];
  const token = await timed(() => client.get(path));
  const basic = await timed(async () => {
    const authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    return (await fetch(new URL(path, url).href, { headers: { Authorization: authorization } })).status;
  });
  const said = basic.data === undefined ? basic.said : basic.said.replace(/^200/, String(basic.data));
  return [
    {
      question: "Which sign-in does the local API accept?",
      facts: [
        `Bearer token, as the server sends it: ${token.said}.`,
        `Client ID and secret as Basic authentication: ${said}.`,
      ],
    },
  ];
}

const QUESTIONS: ReadonlyArray<readonly [string, (client: SapClient, host: string) => Promise<string[]>]> = [
  ["Which search by a custom header property works?", customHeaderSearch],
  ["Does SAP filter messages by sender, receiver, type and custom header?", messageFilters],
  ["Does the Log Files API answer, and how do its files look?", logFiles],
  ["Is the search by an ID slower together with other filters?", idFilters],
  ["Does the number in a list of messages cover all matches?", numberInList],
  ["Is a list of messages by their end in order, and does it bring their custom headers?", messagesByEnd],
  ["Does SAP ignore the key of the External Logging status?", externalLogging],
  ["Has a flow the same content hash when it is downloaded twice?", contentHashes],
  ["Does the archive of a flow have the values of its parameters?", parameters],
  ["How does SAP name versions, and does it hand out an earlier one?", versions],
  ["Where does a script collection keep its files?", scriptFolders],
  ["Which words does the result of a guideline check have?", guidelineResults],
];

export async function askCloudIntegration(
  client: SapClient,
  host: string,
  log: (line: string) => void,
): Promise<Answer[]> {
  const answers: Answer[] = [];
  // One after the other, so that no request slows another down.
  for (const [question, ask] of QUESTIONS) {
    const facts = await ask(client, host).catch((error: unknown) => {
      log(`${question} ${String(error)}`);
      return ["Not answered; the reason is in the output of the run."];
    });
    answers.push({ question, facts });
  }
  return answers;
}
