/**
 * tests/regression/flow-content-entry.test.ts
 *
 * What a program gets that imports the package (docs/adr/0028): the paths that the package offers, three functions that
 * read an integration flow from a file, and their types. The tests run before the build, so this one builds a copy.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { namesSecret, readFlowContent, readZip } from "../../src/flow-content.js";
import { zipOf } from "../support/zip.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const NAME = "sap-integration-suite-mcp-server";

const settings = (values: Readonly<Record<string, string>>) =>
  `<bpmn2:extensionElements>${Object.entries(values)
    .map(([key, value]) => `<ifl:property><key>${key}</key><value>${value}</value></ifl:property>`)
    .join("")}</bpmn2:extensionElements>`;
const MODEL =
  `<?xml version="1.0" encoding="UTF-8"?><bpmn2:definitions xmlns:bpmn2="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:ifl="http:///com.sap.ifl.model/Ifl.xsd">` +
  `<bpmn2:collaboration id="C1"><bpmn2:participant id="R1" name="ERP"/>` +
  `<bpmn2:messageFlow id="M1" name="HTTP" sourceRef="P1" targetRef="R1">` +
  settings({ ComponentType: "HTTP", direction: "Receiver", httpAddressWithoutQuery: "https://{{ERP_Host}}/orders" }) +
  `</bpmn2:messageFlow><bpmn2:messageFlow id="M2" name="Queue" sourceRef="P1" targetRef="R1">` +
  settings({
    ComponentType: "AMQP",
    direction: "Receiver",
    host: "{{ERP_Host}}",
    path: "/{{Partner_Token}}/orders",
    authentication: "SASL",
    credentialName: "acme_broker",
    privateKeyAlias: "acme_key",
    queueName: "orders",
  }) +
  `</bpmn2:messageFlow></bpmn2:collaboration>` +
  `<bpmn2:process id="P1" name="Integration Process"><bpmn2:startEvent><bpmn2:timerEventDefinition/></bpmn2:startEvent>` +
  `<bpmn2:subProcess id="S1" name="Exceptions"><bpmn2:startEvent><bpmn2:errorEventDefinition/></bpmn2:startEvent>` +
  `<bpmn2:endEvent><bpmn2:errorEventDefinition/></bpmn2:endEvent></bpmn2:subProcess></bpmn2:process></bpmn2:definitions>`;
const FILES = [
  { path: "src/main/resources/parameters.prop", content: "ERP_Host=erp.acme.example\n" },
  { path: "src/main/resources/scenarioflows/integrationflow/Orders.iflw", content: MODEL },
];
const ARCHIVE = zipOf(FILES);
const PARAMETERS = new Map([
  ["ERP_Host", "erp.acme.example"],
  ["Partner_Token", "hunter2"],
]);
const LIMITS = { maxFiles: 10, maxBytes: 100_000 };
const CONTENT = {
  hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
  startedBy: ["timer"],
  channels: [
    {
      direction: "receiver",
      adapter: "HTTP",
      name: "HTTP",
      system: "ERP",
      address: "https://erp.acme.example/orders",
    },
    // Every setting that the types name.
    {
      direction: "receiver",
      adapter: "AMQP",
      name: "Queue",
      system: "ERP",
      address: "erp.acme.example",
      path: "/[REDACTED]/orders",
      authMethod: "SASL",
      credentialAlias: "acme_broker",
      keyAlias: "acme_key",
      queue: "orders",
    },
  ],
  exceptionSubprocesses: [
    { name: "Exceptions", process: "main", processName: "Integration Process", endsWith: ["error"] },
  ],
  notes: [],
};

describe("the functions for a program", () => {
  it("read an integration flow, and say what they can't read", async () => {
    expect((await readZip(ARCHIVE, LIMITS)).map(({ path: name }) => name)).toEqual(FILES.map((file) => file.path));
    expect(await readFlowContent(ARCHIVE, PARAMETERS)).toEqual(CONTENT);
    // An alias names something next to the secret, whatever stands behind the word.
    expect(["ERP_Password", "ERP_Host", "Secret alias (--)"].map(namesSecret)).toEqual([true, false, false]);

    const damaged = ARCHIVE.subarray(0, 100);
    await expect(readZip(damaged, LIMITS)).rejects.toThrow();
    await expect(readZip(ARCHIVE, { ...LIMITS, maxFiles: 1 })).rejects.toThrow();
    expect(await readFlowContent(damaged, PARAMETERS)).toEqual({
      notes: [expect.stringMatching(/: the archive can't be read \(.+\)\.$/)],
    });
  });

  it.each(["maxFiles", "maxBytes"] as const)("read no archive without a number for %s", async (name) => {
    // A program without types can leave a limit out, or misspell it.
    for (const wrong of [undefined, Number.NaN]) {
      await expect(readZip(ARCHIVE, { ...LIMITS, [name]: wrong })).rejects.toThrow(
        `readZip needs a number for ${name}`,
      );
    }
    await expect(readZip(ARCHIVE, { ...LIMITS, [name]: 0 })).rejects.toThrow("more than 0");
  });
});

describe("a program that imports the package", () => {
  let folder: string;
  let own: string;
  const run = (command: string, args: readonly string[], cwd = folder, shell = false) => {
    const { status, stdout, stderr } = spawnSync(command, args, { cwd, encoding: "utf8", shell });
    expect(status, stdout + stderr).toBe(0);
    return stdout;
  };

  beforeAll(() => {
    folder = mkdtempSync(path.join(tmpdir(), "flow-content-"));
    own = path.join(folder, "node_modules", NAME);
    mkdirSync(own, { recursive: true });
    for (const name of ["package.json", "tsconfig.json", "src"]) {
      cpSync(path.join(ROOT, name), path.join(own, name), { recursive: true });
    }
    symlinkSync(path.join(ROOT, "node_modules"), path.join(own, "node_modules"), "junction");
    // Through a shell, because npm is a batch file on Windows; the command is a constant.
    run("npm run -s build", [], own, true);
  }, 120_000);
  afterAll(() => {
    // First the link, so that nothing behind it is deleted.
    unlinkSync(path.join(own, "node_modules"));
    rmSync(folder, { recursive: true, force: true });
  });

  it("finds the server, these functions, and every file under its path as before", () => {
    writeFileSync(
      path.join(folder, "paths.mjs"),
      `const resolved = process.argv.slice(2).map((path) => {
        try {
          return import.meta.resolve("${NAME}" + path).split("/node_modules/${NAME}/")[1];
        } catch (error) {
          return String(error);
        }
      });
      console.log(JSON.stringify(resolved));`,
    );
    const paths = {
      "": "dist/streamable-http.js",
      "/flow-content": "dist/flow-content.js",
      // Outside the contract, and there because a program could import them before there were entry points.
      "/dist/core/zip.js": "dist/core/zip.js",
      "/dist/domains/CloudIntegration/tools/flow-content.js": "dist/domains/CloudIntegration/tools/flow-content.js",
      "/package.json": "package.json",
      "/README.md": "README.md",
    };
    const found = JSON.parse(run(process.execPath, ["paths.mjs", ...Object.keys(paths)])) as string[];
    expect(found).toEqual(Object.values(paths));
  });

  it("gets them with their types", () => {
    writeFileSync(path.join(folder, "orders.zip"), ARCHIVE);
    writeFileSync(
      path.join(folder, "program.mts"),
      `import { readFileSync } from "node:fs";
      import { namesSecret, readFlowContent, readZip, type Channel, type FlowContent } from "${NAME}/flow-content";

      const archive = readFileSync("orders.zip");
      const files: string[] = (await readZip(archive, { maxFiles: 10, maxBytes: 100_000 })).map(({ path }) => path);
      const parameters = new Map(${JSON.stringify([...PARAMETERS])} as Array<[string, string]>);
      const content: FlowContent = await readFlowContent(archive, parameters);
      const channels: readonly Channel[] = content.channels ?? [];
      const isSecret: boolean = namesSecret("ERP_Password");
      // @ts-expect-error A hash is a text. Without types this would pass.
      const wrong: number = content.hash;
      console.log(JSON.stringify({ files, content, channels: channels.length, isSecret, wrong }));`,
    );
    const compiler = path.join(ROOT, "node_modules/@typescript/native/bin/tsc");
    const types = ["--types", "node", "--typeRoots", path.join(ROOT, "node_modules/@types")];
    const strict = ["--ignoreConfig", "--noEmit", "--strict", "--target", "es2022", "--module", "nodenext"];
    run(process.execPath, [compiler, "program.mts", ...strict, ...types]);

    const { content, ...rest } = JSON.parse(run(process.execPath, ["program.mts"])) as { content: object };
    expect(content).toEqual(CONTENT);
    expect(rest).toMatchObject({ files: FILES.map((file) => file.path), channels: 2, isSecret: true });
  });

  it("finds both files in the package that gets published", () => {
    const [pack] = JSON.parse(run("npm pack --dry-run --json --ignore-scripts", [], own, true)) as Array<{
      files: Array<{ path: string }>;
    }>;
    const published = pack?.files.map((file) => file.path) ?? [];
    expect(published).toEqual(expect.arrayContaining(["dist/flow-content.js", "dist/flow-content.d.ts"]));
    expect(published.filter((name) => name.endsWith(".d.ts"))).toHaveLength(1);
  });
});
