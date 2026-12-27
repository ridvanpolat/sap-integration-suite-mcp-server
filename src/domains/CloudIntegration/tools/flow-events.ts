/**
 * src/domains/CloudIntegration/tools/flow-events.ts
 *
 * What starts an integration flow, and how its exception subprocesses end (docs/adr/0019). Both decide how the status
 * of a message has to be read:
 *   - A message of a flow that a timer starts is a run of the flow, not a document.
 *   - An exception subprocess catches the error of a message, and its end event sets the status: Error End gives
 *     FAILED, Escalation End ESCALATED, and End Message COMPLETED, as if nothing had happened.
 *     https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/handle-exceptions-ca95c61.md
 *
 * SAP publishes no schema of the model. Like the names in flow-content.ts, these were found in the flows that SAP
 * publishes itself.
 */

import type { XmlElement } from "../../../core/xml.js";
import { childrenOf, settingsOf, shown } from "./flow-model.js";

const MAX_SUBPROCESSES = 500;

export const STARTS = ["message", "timer", "other"] as const;
export const ENDS = ["error", "escalation", "normal", "other"] as const;

const START_OF: ReadonlyMap<string | undefined, (typeof STARTS)[number]> = new Map([
  ["message", "message"],
  ["timer", "timer"],
]);
/** An end event without a definition has no kind, and ends as normally as one that sends a message. */
const END_OF: ReadonlyMap<string | undefined, (typeof ENDS)[number]> = new Map([
  ["error", "error"],
  ["escalation", "escalation"],
  ["message", "normal"],
  ["terminate", "normal"],
  [undefined, "normal"],
]);

export interface ExceptionSubprocess {
  readonly name: string;
  /** The process whose errors it catches. An error in a local process doesn't reach that of the main one. */
  readonly process: "main" | "local";
  readonly processName: string;
  /** Empty when it has no end event. */
  readonly endsWith: ReadonlyArray<(typeof ENDS)[number]>;
}

/** For an event whose definition is somewhere else in the model. No flow of SAP's has one. */
const REFERENCE = "reference";

/** What kind of event an element is: `timer` for one with a `timerEventDefinition`. */
const kindOf = (event: XmlElement) =>
  event.children.flatMap(({ name }) =>
    name === "eventDefinitionRef" ? REFERENCE : (/^(.+)EventDefinition$/.exec(name)?.[1] ?? []),
  )[0];

const subprocessesOf = (element: XmlElement): XmlElement[] =>
  childrenOf(element, "subProcess").flatMap((subprocess) => [subprocess, ...subprocessesOf(subprocess)]);

/** A flow without exception subprocesses is trusted more, so one that may start with an error counts as well. */
const catchesErrors = (subprocess: XmlElement) =>
  childrenOf(subprocess, "startEvent").some((start) => ["error", REFERENCE].includes(kindOf(start) ?? ""));

const nameOf = ({ attributes }: XmlElement) => shown(attributes["name"] ?? "");

/** Those that occur, each once and in the order of `all`. */
const occurring = <T>(all: readonly T[], found: readonly T[]) => all.filter((kind) => found.includes(kind));

export function eventsOf(models: readonly XmlElement[]) {
  const processes = models
    .flatMap((model) => childrenOf(model, "process"))
    .map((process) => ({ process, local: settingsOf(process).get("processtype")?.toLowerCase() === "directcall" }));
  // A local process starts when another process calls it.
  const starts = processes.flatMap(({ process, local }) => (local ? [] : childrenOf(process, "startEvent")));
  const subprocesses = processes.flatMap(({ process, local }) =>
    subprocessesOf(process)
      .filter(catchesErrors)
      .map((subprocess) => ({ process, local, subprocess })),
  );
  const more = subprocesses.length > MAX_SUBPROCESSES;
  return {
    startedBy: occurring(
      STARTS,
      starts.map((start) => START_OF.get(kindOf(start)) ?? "other"),
    ),
    exceptionSubprocesses: subprocesses
      .slice(0, MAX_SUBPROCESSES)
      .map(({ process, local, subprocess }): ExceptionSubprocess => ({
        name: nameOf(subprocess),
        process: local ? "local" : "main",
        processName: nameOf(process),
        endsWith: occurring(
          ENDS,
          childrenOf(subprocess, "endEvent").map((end) => END_OF.get(kindOf(end)) ?? "other"),
        ),
      })),
    notes: more
      ? [`The flow has ${subprocesses.length} exception subprocesses. The first ${MAX_SUBPROCESSES} are shown.`]
      : [],
  };
}
