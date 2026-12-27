/**
 * tests/domains/FlowEvents.test.ts
 *
 * What starts an integration flow, and how its exception subprocesses end (docs/adr/0019). The models here are built
 * like those that SAP publishes: https://github.com/SAP/apibusinesshub-integration-recipes
 */

import { describe, expect, it } from "vitest";
import { readFlowContent } from "../../src/domains/CloudIntegration/tools/flow-content.js";
import { zipOf } from "../support/zip.js";

const settings = (values: Record<string, string>) =>
  `<bpmn2:extensionElements>${Object.entries(values)
    .map(([key, value]) => `<ifl:property><key>${key}</key><value>${value}</value></ifl:property>`)
    .join("")}</bpmn2:extensionElements>`;

/** An event with its definition, as in `timerEventDefinition`; without one when there is no kind. */
const event = (element: "startEvent" | "endEvent", kind?: string) =>
  `<bpmn2:${element} id="E1" name="Event">${settings({ componentVersion: "1.1" })}<bpmn2:outgoing>S1</bpmn2:outgoing>` +
  `${kind ? `<bpmn2:${kind}EventDefinition>${settings({ activityType: kind })}</bpmn2:${kind}EventDefinition>` : ""}</bpmn2:${element}>`;
const start = (kind?: string) => event("startEvent", kind);
const end = (kind?: string) => event("endEvent", kind);
/** An event whose definition is somewhere else in the model. */
const referring = (element: "startEvent" | "endEvent") =>
  `<bpmn2:${element} id="E2"><bpmn2:eventDefinitionRef>D1</bpmn2:eventDefinitionRef></bpmn2:${element}>`;

const subprocess = (name: string, ...events: string[]) =>
  `<bpmn2:subProcess id="S1" name="${name}">${settings({ activityType: "ErrorEventSubProcessTemplate" })}${events.join("")}</bpmn2:subProcess>`;
/** One that starts as every exception subprocess does. */
const catching = (name: string, ...ends: string[]) => subprocess(name, ...ends, start("error"));

const main = (...content: string[]) =>
  `<bpmn2:process id="P1" name="Integration Process">${settings({ transactionTimeout: "30" })}${content.join("")}</bpmn2:process>`;
const processOfType = (processType: string, ...content: string[]) =>
  `<bpmn2:process id="P2" name="Check order">${settings({ processType })}${start()}${content.join("")}${end()}</bpmn2:process>`;
const local = (...content: string[]) => processOfType("directCall", ...content);

const PATH = "src/main/resources/scenarioflows/integrationflow/acme_orders.iflw";
const modelOf = (...processes: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><bpmn2:definitions xmlns:bpmn2="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:ifl="http:///com.sap.ifl.model/Ifl.xsd">` +
  `<bpmn2:collaboration id="C1"/>${processes.join("")}</bpmn2:definitions>`;
const read = (...processes: string[]) =>
  readFlowContent(zipOf([{ path: PATH, content: modelOf(...processes) }]), new Map());

describe("what starts a flow", () => {
  it.each<[string, string[], string[]]>([
    ["a message", [main(start("message"), end("message"))], ["message"]],
    ["a timer", [main(start("timer"), end())], ["timer"]],
    [
      "a message in one process and a timer in another",
      [main(start("timer")), main(start("message"))],
      ["message", "timer"],
    ],
    ["two timers", [main(start("timer")), main(start("timer"))], ["timer"]],
    ["an event of another kind", [main(start("signal")), main(start("timer"))], ["timer", "other"]],
    ["an event without a kind", [main(start())], ["other"]],
    ["an event whose definition is somewhere else", [main(referring("startEvent"))], ["other"]],
    ["an event whose kind is the name of something in JavaScript", [main(start("constructor"))], ["other"]],
    ["nothing", [main(end("message"))], []],
  ])("finds %s", async (_what, processes, startedBy) => {
    const content = await read(...processes);
    expect(content.startedBy).toEqual(startedBy);
    expect(content.notes).toEqual([]);
  });

  it("isn't what starts a local process or an exception subprocess", async () => {
    const { startedBy } = await read(main(start("timer"), catching("Exceptions", end("message"))), local());
    expect(startedBy).toEqual(["timer"]);
    // However its kind is spelled.
    expect((await read(main(start("timer")), processOfType("DirectCall"))).startedBy).toEqual(["timer"]);
  });
});

describe("exception subprocesses", () => {
  it.each<[string, string[], string[]]>([
    ["an error end event", [end("error")], ["error"]],
    ["an escalation end event", [end("escalation")], ["escalation"]],
    ["an end message event", [end("message")], ["normal"]],
    ["a terminate message event", [end("terminate")], ["normal"]],
    ["an end event without a kind", [end()], ["normal"]],
    ["an end event of a kind that nobody knows yet", [end("toString"), end("signal")], ["other"]],
    ["an end event whose definition is somewhere else", [referring("endEvent")], ["other"]],
    ["several", [end("message"), end("escalation"), end("message"), end("error")], ["error", "escalation", "normal"]],
    ["no end event", [], []],
  ])("end with %s", async (_what, ends, endsWith) => {
    const { exceptionSubprocesses } = await read(
      main(start("message"), catching("Exceptions", ...ends), end("message")),
    );
    expect(exceptionSubprocesses).toEqual([
      { name: "Exceptions", process: "main", processName: "Integration Process", endsWith },
    ]);
  });

  it("are told apart by the process whose errors they catch", async () => {
    const { exceptionSubprocesses } = await read(
      main(start("message"), catching("Report", end("error"))),
      local(catching("Go on", end("message")), catching("Escalate", end("escalation"))),
    );
    expect(exceptionSubprocesses).toEqual([
      { name: "Report", process: "main", processName: "Integration Process", endsWith: ["error"] },
      { name: "Go on", process: "local", processName: "Check order", endsWith: ["normal"] },
      { name: "Escalate", process: "local", processName: "Check order", endsWith: ["escalation"] },
    ]);
  });

  it("are found wherever they are, also if the definition of what starts them isn't there", async () => {
    const hidden = subprocess("Hidden", referring("startEvent"), end("message"));
    const { exceptionSubprocesses } = await read(
      main(start("message"), subprocess("Outer", start(), catching("Inner", end("message")), end()), hidden),
    );
    expect(exceptionSubprocesses?.map(({ name, endsWith }) => [name, endsWith])).toEqual([
      ["Inner", ["normal"]],
      ["Hidden", ["normal"]],
    ]);
  });

  it("are an empty list for a flow without one, also when it ends with an error itself", async () => {
    const { exceptionSubprocesses } = await read(
      main(start("message"), end("error"), subprocess("Not for errors", start("message"), end("message"))),
      local(),
    );
    expect(exceptionSubprocesses).toEqual([]);
  });

  it("have names by people: cut, and without credentials", async () => {
    const long = "n".repeat(600);
    const { exceptionSubprocesses } = await read(
      main(catching("Send to https://jo:s3cr3t@erp.acme.example", end("error")), catching(long, end("error"))),
    );
    const [first, second] = exceptionSubprocesses ?? [];
    expect(first?.name).toMatch(/^Send to https:/);
    expect(first?.name).not.toContain("s3cr3t");
    expect(second?.name).toBe(`${"n".repeat(500)}… [truncated]`);
  });

  it("are the first 500 of a flow that has more, and the notes say so", async () => {
    const many = Array.from({ length: 501 }, (_, n) => catching(`Exceptions ${n}`, end("error")));
    const { exceptionSubprocesses, notes } = await read(main(start("message"), ...many));
    expect(exceptionSubprocesses).toHaveLength(500);
    expect(exceptionSubprocesses?.at(-1)?.name).toBe("Exceptions 499");
    expect(notes).toEqual(["The flow has 501 exception subprocesses. The first 500 are shown."]);
  });
});

describe("a flow whose model can't be read", () => {
  it.each<[string, Buffer, RegExp]>([
    [
      "the archive is damaged",
      Buffer.from("no archive"),
      /^No content hash, channels, start events or exception subprocesses: the archive that SAP sent can't be read/,
    ],
    [
      "the archive has no model",
      zipOf([{ path: "a.txt", content: "a" }]),
      /^No channels, start events or exception subprocesses: the archive has no model/,
    ],
    [
      "the model is damaged",
      zipOf([{ path: PATH, content: modelOf(main(start("timer"))).slice(0, -9) }]),
      /^No channels, start events or exception subprocesses: the model of the flow can't be read/,
    ],
  ])("has neither of the two, which isn't the same as none: %s", async (_what, archive, note) => {
    const content = await readFlowContent(archive, new Map());
    expect(content.notes).toEqual([expect.stringMatching(note)]);
    for (const part of ["channels", "startedBy", "exceptionSubprocesses"]) expect(content).not.toHaveProperty(part);
  });
});
