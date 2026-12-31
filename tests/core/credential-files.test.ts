/**
 * tests/core/credential-files.test.ts
 *
 * Secrets and certificates from files (docs/adr/0020): what stops the start, what the server reads again
 * while it runs, and when it warns that a certificate ends.
 */

import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  mkdtempSync,
  openSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseEnvConfig } from "../../src/config/env.js";
import { certificateState, clientCertificate } from "../../src/core/credentials/certificate.js";
import { assertFilesAnswer, loadCredentials, serviceCredentials } from "../../src/core/credentials/service.js";
import { FileSource, readsEnd, singleLine } from "../../src/core/credentials/source.js";
import { watchCertificates } from "../../src/core/credentials/watch.js";
import { manifestEntry } from "../../src/core/domains.js";
import type { LogFields, Logger } from "../../src/core/logger.js";
import { daysFromNow, makeCertificate } from "../support/certificates.js";

const DAY_MS = 24 * 60 * 60 * 1000;
let folder: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "credential-files-"));
});
afterAll(() => rmSync(folder, { recursive: true }));

const write = (name: string, content: string | Uint8Array) => {
  const path = join(folder, name);
  writeFileSync(path, content);
  return path;
};
const at = (name: string) => join(folder, name);

const CPI = {
  SAP_CPI_URL: "https://acme.it-cpi001.example.test/api/v1",
  SAP_CPI_TOKEN_URL: "https://acme.authentication.example.test/oauth/token",
};
const cpi = manifestEntry("cloud-integration");

describe("the settings", () => {
  const problems = (env: Record<string, string>) => {
    try {
      parseEnvConfig({ ...CPI, ...env });
      return "";
    } catch (error) {
      return (error as Error).message;
    }
  };

  it("take a value or its file, and a secret or a certificate, never both", () => {
    const [cert, key, secret] = [at("cert.pem"), at("key.pem"), at("secret")];
    const id = { SAP_CPI_CLIENT_ID: "sb-acme" };
    expect(problems({ ...id, SAP_CPI_CLIENT_SECRET_FILE: secret })).toBe("");
    expect(problems({ ...id, SAP_CPI_CLIENT_CERT_FILE: cert, SAP_CPI_CLIENT_KEY_FILE: key })).toBe("");
    expect(problems({ ...id, SAP_CPI_CLIENT_ID_FILE: at("id") })).toContain(
      "Set either SAP_CPI_CLIENT_ID or SAP_CPI_CLIENT_ID_FILE",
    );
    expect(problems({ SAP_CPI_CLIENT_SECRET: "s3cret", SAP_CPI_CLIENT_SECRET_FILE: secret })).toContain(
      "Set either SAP_CPI_CLIENT_SECRET or SAP_CPI_CLIENT_SECRET_FILE",
    );
    expect(problems({ SAP_CPI_CLIENT_CERT_FILE: cert })).toContain(
      "SAP_CPI_CLIENT_CERT_FILE needs SAP_CPI_CLIENT_KEY_FILE",
    );
    expect(problems({ SAP_CPI_CLIENT_KEY_FILE: key })).toContain(
      "SAP_CPI_CLIENT_KEY_FILE needs SAP_CPI_CLIENT_CERT_FILE",
    );
    const secrets: Array<Record<string, string>> = [
      { SAP_CPI_CLIENT_SECRET: "s3cret" },
      { SAP_CPI_CLIENT_SECRET_FILE: secret },
    ];
    for (const other of secrets) {
      const both = problems({ SAP_CPI_CLIENT_CERT_FILE: cert, SAP_CPI_CLIENT_KEY_FILE: key, ...other });
      expect(both).toContain("signs in with a certificate or with a secret");
      expect(both).not.toContain("s3cret");
    }
    expect(problems({ SAP_OC_USER_SECRET: "u", SAP_OC_USER_SECRET_FILE: secret })).toContain("SAP_OC_USER_SECRET_FILE");
    expect(problems({ SAP_OC_ORG_SECRET: "o", SAP_OC_ORG_SECRET_FILE: secret })).toContain("SAP_OC_ORG_SECRET_FILE");
  });

  it("take absolute paths, and don't repeat a wrong one", () => {
    for (const variable of ["CLIENT_ID", "CLIENT_SECRET", "CLIENT_CERT", "CLIENT_KEY"]) {
      const message = problems({ [`SAP_CPI_${variable}_FILE`]: "secrets/acme" });
      expect(message).toContain(`SAP_CPI_${variable}_FILE takes the absolute path of a file`);
      expect(message).not.toContain("secrets/acme");
    }
  });

  it("that name a file need the other parts of the credentials", () => {
    const [cert, key, secret] = [at("cert.pem"), at("key.pem"), at("secret")];
    const file = { SAP_CPI_CLIENT_SECRET_FILE: secret };
    expect(problems(file)).toContain("SAP_CPI_CLIENT_ID or SAP_CPI_CLIENT_ID_FILE is missing");
    expect(problems({ ...file, SAP_CPI_CLIENT_ID: "sb-acme", SAP_CPI_TOKEN_URL: "" })).toContain(
      "SAP_CPI_TOKEN_URL is missing",
    );
    expect(problems({ SAP_CPI_CLIENT_ID_FILE: at("id") })).toContain(
      "SAP_CPI_CLIENT_SECRET, SAP_CPI_CLIENT_SECRET_FILE or SAP_CPI_CLIENT_CERT_FILE is missing",
    );
    expect(problems({ SAP_CPI_CLIENT_CERT_FILE: cert, SAP_CPI_CLIENT_KEY_FILE: key })).toContain("SAP_CPI_CLIENT_ID");
    const connectors = { SAP_OC_URL: "https://connectors.example.test", SAP_OC_USER_SECRET_FILE: secret };
    expect(problems(connectors)).toContain("SAP_OC_ORG_SECRET or SAP_OC_ORG_SECRET_FILE is missing");
    // Without files a service may go without credentials, as before, and one without a URL isn't used at all.
    expect(problems({ SAP_CPI_CLIENT_SECRET: "s3cret" })).toBe("");
    expect(problems({ SAP_EM_CLIENT_SECRET_FILE: secret })).toBe("");
  });

  it("need a token address with https for a certificate", () => {
    const files = { SAP_CPI_CLIENT_CERT_FILE: at("cert.pem"), SAP_CPI_CLIENT_KEY_FILE: at("key.pem") };
    const env = { SAP_CPI_CLIENT_ID: "sb-acme", SAP_CPI_TOKEN_URL: "http://127.0.0.1:8080/oauth/token" };
    for (const url of [env.SAP_CPI_TOKEN_URL, "HTTP://127.0.0.1:8080/oauth/token"]) {
      expect(problems({ ...env, ...files, SAP_CPI_TOKEN_URL: url })).toContain(
        "SAP_CPI_TOKEN_URL has to start with https://",
      );
    }
    expect(problems({ ...env, SAP_CPI_CLIENT_SECRET: "s3cret" })).toBe("");
  });

  it("treat an empty variable as one that isn't set", () => {
    const { cpi: block } = parseEnvConfig({ ...CPI, SAP_CPI_CLIENT_SECRET: "s", SAP_CPI_CLIENT_SECRET_FILE: "" });
    expect(block.clientSecretFile).toBeUndefined();
  });
});

describe("a file at the start", () => {
  const load = (env: Record<string, string>) => loadCredentials(parseEnvConfig({ ...CPI, ...env }));
  const secretFrom = (path: string) => () =>
    load({ SAP_CPI_CLIENT_ID: "sb-acme", SAP_CPI_CLIENT_SECRET_FILE: path }).get("cloud-integration")?.auth;

  it.each([
    ["missing", () => at("nowhere"), "there is no such file"],
    ["below a file", () => join(write("plain", "x"), "secret"), "there is no such file"],
    ["a directory", () => folder, "it is a directory"],
    ["empty", () => write("empty", "\n\n"), "the file is empty"],
    ["blank", () => write("blank", "   \n"), "the file is empty"],
    ["not UTF-8", () => write("utf16", Buffer.from("\ufeffs3cret", "utf16le")), "the file isn't text in UTF-8"],
    ["more than one line", () => write("lines", "s3cret\nuser: acme"), "the file has more than one line"],
  ])("that is %s stops it, and the message has no path and no content", (_what, path, reason) => {
    if (process.platform === "win32" && reason === "it is a directory") reason = "SAP_CPI_CLIENT_SECRET_FILE";
    let message = "";
    try {
      secretFrom(path())();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("Credentials can't be read from their files:\n  • SAP_CPI_CLIENT_SECRET_FILE: ");
    expect(message).toContain(reason);
    expect(message).not.toMatch(/s3cret|acme|credential-files-/);
  });

  it("is reported together with all the others", () => {
    const env = {
      SAP_CPI_CLIENT_ID_FILE: at("nowhere"),
      SAP_CPI_CLIENT_SECRET_FILE: write("empty", ""),
      SAP_OC_URL: "https://connectors.example.test",
      SAP_OC_USER_SECRET: "user",
      SAP_OC_ORG_SECRET_FILE: at("nowhere"),
    };
    expect(() => load(env)).toThrow(
      [
        "  • SAP_CPI_CLIENT_ID_FILE: there is no such file",
        "  • SAP_CPI_CLIENT_SECRET_FILE: the file is empty",
        "  • SAP_OC_ORG_SECRET_FILE: there is no such file",
      ].join("\n"),
    );
  });

  it("isn't read for a service without a URL", () => {
    expect([...load({ SAP_EM_CLIENT_SECRET_FILE: at("nowhere") }).keys()]).toEqual(["cloud-integration"]);
  });

  it("gives the value without the line break at its end, also behind a byte order mark", () => {
    const env = {
      SAP_CPI_CLIENT_ID_FILE: write("id", "\ufeffsb-acme\r\n"),
      SAP_CPI_CLIENT_SECRET_FILE: write("secret", " s3cret$=\n"),
    };
    const credentials = load(env).get("cloud-integration");
    expect(credentials?.clientId()).toBe("sb-acme");
    const auth = credentials?.auth;
    expect(auth && "client" in auth && auth.client.current).toEqual({ clientId: "sb-acme", clientSecret: " s3cret$=" });
  });
});

describe("a file while the server runs", () => {
  const events: string[] = [];
  beforeEach(() => void (events.length = 0));
  const open = (paths: ReadonlyMap<string, string>, timeoutMs?: number) =>
    new FileSource(paths, (texts) => ({ secret: singleLine(texts, "SECRET_FILE") }), {
      timeoutMs,
      report: (event, message) => events.push(message ? `${event}: ${message}` : event),
    });

  it("replaces the value when it changes, and only then", async () => {
    const source = open(new Map([["SECRET_FILE", write("secret", "first")]]));
    const { current } = source;
    await source.refresh();
    write("secret", "first\n");
    await source.refresh();
    expect(source.current).toBe(current);
    write("secret", "second");
    await source.refresh();
    expect(source.current).toEqual({ secret: "second" });
    expect(events).toEqual(["replaced"]);
  });

  it("replaces nothing when it is bad, and says so once", async () => {
    const source = open(new Map([["SECRET_FILE", write("secret", "first")]]));
    rmSync(at("secret"));
    await source.refresh();
    write("secret", "");
    await source.refresh();
    expect(source.current).toEqual({ secret: "first" });
    expect(events).toEqual(["failing: SECRET_FILE: there is no such file"]);
    write("secret", "first");
    await source.refresh();
    await source.refresh();
    expect(events.slice(1)).toEqual(["working"]);
    write("secret", "two\nlines");
    await source.refresh();
    write("secret", "second");
    await source.refresh();
    expect(source.current).toEqual({ secret: "second" });
    // Whoever rotates a secret waits for "replaced", and whoever saw "failing" for "working".
    expect(events.slice(2)).toEqual([
      "failing: SECRET_FILE: the file has more than one line, or control characters",
      "replaced",
      "working",
    ]);
  });

  it("is found through a symbolic link that points elsewhere, as Kubernetes does it", async ({ skip }) => {
    if (process.platform === "win32") skip("symbolic links need a privilege on Windows");
    symlinkSync(write("secret-1", "first"), at("link"));
    const source = open(new Map([["SECRET_FILE", at("link")]]));
    await source.refresh({ ifChanged: true });
    symlinkSync(write("secret-2", "again"), at("link-next"));
    renameSync(at("link-next"), at("link"));
    await source.refresh({ ifChanged: true });
    expect(source.current).toEqual({ secret: "again" });
  });

  it("is read only after a change, if asked so", async () => {
    let read = 0;
    const path = write("secret", "first");
    const source = new FileSource(new Map([["SECRET_FILE", path]]), (texts) => {
      read++;
      return texts.get("SECRET_FILE");
    });
    for (let i = 0; i < 3; i++) await source.refresh({ ifChanged: true });
    expect(read).toBe(1);
    write("secret", "other");
    utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    await source.refresh({ ifChanged: true });
    expect([read, source.current]).toEqual([2, "other"]);
  });

  it("that can't be read in time holds nobody up", async () => {
    const source = open(new Map([["SECRET_FILE", write("secret", "first")]]), 0);
    const { AbortSignal: real } = globalThis;
    vi.spyOn(real, "timeout").mockReturnValue(AbortSignal.abort());
    await source.refresh();
    expect(source.current).toEqual({ secret: "first" });
    expect(events).toEqual(["failing: SECRET_FILE: the files can't be read in time"]);
  });

  it("is read once for requests that come together", async () => {
    const source = open(new Map([["SECRET_FILE", write("secret", "first")]]));
    write("secret", "second");
    await Promise.all([source.refresh(), source.refresh(), source.refresh()]);
    expect(events).toEqual(["replaced"]);
  });
});

describe("a client certificate", () => {
  const authority = makeCertificate({ commonName: "Test authority" });
  const client = makeCertificate({ commonName: "acme-client", issuer: authority });
  const other = makeCertificate({ commonName: "globex-client", issuer: authority });
  const pair = (cert: string, key: string) =>
    clientCertificate({ variable: "CERT_FILE", text: cert }, { variable: "KEY_FILE", text: key });

  it("comes with its chain, and may have the line breaks of a service key", () => {
    const chain = client.cert + authority.cert;
    const parsed = pair(chain, client.key);
    expect(parsed).toMatchObject({ cert: chain, key: client.key });
    expect(parsed.validTo.getTime()).toBeGreaterThan(daysFromNow(363).getTime());
    const inJson = (pem: string) => JSON.stringify(pem).slice(1, -1);
    expect(pair(inJson(chain), inJson(client.key))).toEqual(parsed);
  });

  it.each([
    ["no certificate", client.key, client.key, "CERT_FILE: the file has no certificate in PEM form"],
    ["no private key", client.cert, client.cert, "KEY_FILE: the file has no private key in PEM form"],
    [
      "the key of another certificate",
      client.cert,
      other.key,
      "KEY_FILE: the private key doesn't belong to the first certificate in CERT_FILE",
    ],
    [
      "its issuer first",
      authority.cert + client.cert,
      client.key,
      "KEY_FILE: the private key doesn't belong to the first certificate in CERT_FILE",
    ],
    [
      "a private key with a passphrase",
      client.cert,
      client.privateKey
        .export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "s3cret" })
        .toString(),
      "KEY_FILE: the private key has a passphrase, which the server can't enter",
    ],
  ])("is refused with %s", (_what, cert, key, message) => {
    expect(() => pair(cert, key)).toThrow(message);
  });

  it("whose files are replaced one after the other isn't used until they belong together", async () => {
    const files = { SAP_CPI_CLIENT_CERT_FILE: at("cert"), SAP_CPI_CLIENT_KEY_FILE: at("key") };
    write("cert", client.cert);
    write("key", client.key);
    const events: string[] = [];
    const env = parseEnvConfig({ ...CPI, SAP_CPI_CLIENT_ID: "sb-acme", ...files });
    const service = serviceCredentials(cpi, env, (event) => events.push(event));
    write("cert", other.cert);
    await service.refresh();
    expect(service.certificate()?.cert).toBe(client.cert.trimEnd());
    write("key", other.key);
    await service.refresh();
    expect(service.certificate()?.cert).toBe(other.cert.trimEnd());
    expect(events).toEqual(["failing", "replaced", "working"]);
  });

  it.each([
    ["as it is written", ""],
    ["with spaces behind its lines", " \t"],
  ])("is used with its whole chain or not at all, %s", (_what, space) => {
    const [first, second] = [client.cert, authority.cert].map((pem) => pem.replaceAll("-----\n", `-----${space}\n`));
    const chain = `${first}${second}`;
    const complete = [first, chain].map((text) => text!.trimEnd());
    expect(pair(chain, client.key).cert).toBe(chain);
    // A file that is being written can end anywhere.
    for (let end = 0; end <= chain.length; end += end > first!.length - 40 && end < first!.length + 40 ? 1 : 13) {
      const text = chain.slice(0, end).trimEnd();
      let used: string | undefined;
      try {
        used = pair(text, client.key).cert;
      } catch (error) {
        expect((error as Error).message).toMatch(/^CERT_FILE: /);
      }
      expect(used, `cut off after ${end} characters`).toBe(complete.includes(text) ? text : undefined);
    }
  });

  it("is refused with a damaged chain or a key that TLS finds too short, and the message says why", () => {
    const broken = authority.cert.replace(/\n(.{10})/, "\n!!!!!!!!!!");
    const message = "CERT_FILE: a certificate in the file is damaged, cut off or refused by TLS";
    expect(() => pair(client.cert + broken, client.key)).toThrow(`${message} (bad base64 decode)`);
    expect(() => pair(client.cert + authority.cert.slice(0, 200), client.key)).toThrow(message);
    const short = makeCertificate({ commonName: "acme-client", curve: "prime192v1" });
    expect(() => pair(short.cert, short.key)).toThrow(`${message} (ee key too small)`);
  });

  it("may have text around its certificates", () => {
    const named = `subject=CN = acme-client\n${client.cert}issuer=CN = Test - authority\n${authority.cert}`;
    expect(pair(named, client.key).cert).toBe(named);
  });

  it("that isn't valid yet replaces only one that has expired", async () => {
    const files = { SAP_CPI_CLIENT_CERT_FILE: at("cert"), SAP_CPI_CLIENT_KEY_FILE: at("key") };
    const env = parseEnvConfig({ ...CPI, SAP_CPI_CLIENT_ID: "sb-acme", ...files });
    const use = ({ cert, key }: { cert: string; key: string }) => {
      write("cert", cert);
      write("key", key);
      return cert.trimEnd();
    };
    const events: string[] = [];
    const now = use(client);
    const service = serviceCredentials(cpi, env, (event, message) =>
      events.push(message ? `${event}: ${message}` : event),
    );
    const next = use(
      makeCertificate({ commonName: "acme-client", validFrom: daysFromNow(1), validTo: daysFromNow(9) }),
    );
    await service.refresh();
    expect(service.certificate()?.cert).toBe(now);
    expect(events).toEqual([expect.stringMatching(/^failing: SAP_CPI_CLIENT_CERT_FILE: .*isn't valid before \d{4}-/)]);
    vi.useFakeTimers({ toFake: ["Date"], now: daysFromNow(2) });
    try {
      await service.refresh();
    } finally {
      vi.useRealTimers();
    }
    expect(service.certificate()?.cert).toBe(next);
    expect(events.slice(1)).toEqual(["replaced", "working"]);

    use(makeCertificate({ commonName: "acme-client", validFrom: daysFromNow(-9), validTo: daysFromNow(-1) }));
    const expired = serviceCredentials(cpi, env);
    use({ cert: next, key: "" });
    const later = makeCertificate({ commonName: "acme-client", validFrom: daysFromNow(1), validTo: daysFromNow(9) });
    const cert = use(later);
    await expired.refresh();
    expect(expired.certificate()?.cert).toBe(cert);
  });

  it("that has expired replaces only one that has expired as well", async () => {
    const files = { SAP_CPI_CLIENT_CERT_FILE: at("cert"), SAP_CPI_CLIENT_KEY_FILE: at("key") };
    const env = parseEnvConfig({ ...CPI, SAP_CPI_CLIENT_ID: "sb-acme", ...files });
    const use = ({ cert, key }: { cert: string; key: string }) => {
      write("cert", cert);
      write("key", key);
      return cert.trimEnd();
    };
    const old = (from: number) =>
      makeCertificate({ commonName: "acme-client", validFrom: daysFromNow(from), validTo: daysFromNow(-1) });
    const events: string[] = [];
    const now = use(client);
    const service = serviceCredentials(cpi, env, (event, message) =>
      events.push(message ? `${event}: ${message}` : event),
    );
    // Somebody mounts the Secret of last year again.
    use(old(-90));
    await service.refresh();
    expect(service.certificate()?.cert).toBe(now);
    expect(events).toEqual([
      expect.stringMatching(/^failing: SAP_CPI_CLIENT_CERT_FILE: the certificate expired on \d{4}-/),
    ]);

    const expired = serviceCredentials(cpi, env);
    const other = use(old(-30));
    await expired.refresh();
    expect(expired.certificate()?.cert).toBe(other);
  });
});

describe.skipIf(process.platform === "win32")("a drive that hangs", () => {
  // Opening a pipe that nobody writes to waits, as opening a file on such a drive does.
  const pipes: string[] = [];
  const hang = (name: string) => {
    rmSync(at(name), { force: true });
    execFileSync("mkfifo", [at(name)]);
    pipes.push(at(name));
  };
  /** Lets every reader go on, with an empty file. Works while all of Node's threads wait. */
  const recover = async () => {
    for (const path of pipes.splice(0)) {
      for (let quiet = 0; quiet < 5;) {
        let writer: number | undefined;
        try {
          writer = openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
          quiet = 0;
          // A test may have put a file in the place of the pipe.
          if (!fstatSync(writer).isFIFO()) break;
        } catch {
          quiet++;
        } finally {
          if (writer !== undefined) closeSync(writer);
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      rmSync(path);
    }
  };
  afterEach(recover);
  /** Opens the other end of the pipe. That fails until the reader has got there, which can take a slow computer a while. */
  const writerOf = (name: string) => vi.waitFor(() => openSync(at(name), constants.O_WRONLY | constants.O_NONBLOCK));
  const soon = <T>(promise: Promise<T>) =>
    Promise.race([promise.then(() => "done"), new Promise((resolve) => setTimeout(() => resolve("waits"), 1_000))]);
  const open = (name: string, events: string[]) =>
    new FileSource(new Map([[name, write(name, "first")]]), (texts) => texts.get(name), {
      timeoutMs: 50,
      report: (event) => events.push(`${name} ${event}`),
    });

  it("takes no more than two of Node's threads, and holds up only the first request", async () => {
    const events: string[] = [];
    const names = ["a", "b", "c", "d", "e"];
    const sources = names.map((name) => open(name, events));
    names.forEach(hang);
    await Promise.all(sources.map((source) => source.refresh()));
    expect(events).toEqual(names.map((name) => `${name} failing`));
    const started = performance.now();
    for (let i = 0; i < 20; i++) await Promise.all(sources.map((source) => source.refresh()));
    expect(performance.now() - started).toBeLessThan(50);
    expect(await soon(stat(folder))).toBe("done");
    expect(sources.map(({ current }) => current)).toEqual(names.map(() => "first"));

    await recover();
    for (const name of names) write(name, "second");
    for (const source of sources) await source.refresh();
    expect(sources.map(({ current }) => current)).toEqual(names.map(() => "second"));
    expect(events.slice(names.length)).toEqual(names.flatMap((name) => [`${name} replaced`, `${name} working`]));
  });

  it("doesn't keep the files of another service from being read, however often it is asked", async () => {
    const [hanging, healthy] = [open("a", []), open("b", [])];
    hang("a");
    for (let i = 0; i < 3; i++) await hanging.refresh();
    write("b", "second");
    await healthy.refresh();
    expect([hanging.current, healthy.current]).toEqual(["first", "second"]);
  });

  it("is named by the services that wait for it, and the others say that they weren't read", async () => {
    const events: string[] = [];
    const sources = ["a", "b", "c"].map(
      (name) =>
        new FileSource(new Map([[`${name}_FILE`, write(name, "first")]]), (texts) => texts.size, {
          timeoutMs: 50,
          report: (event, message) => events.push(`${event}: ${message}`),
        }),
    );
    hang("a");
    hang("b");
    for (const source of sources) await source.refresh();
    expect(events).toEqual([
      "failing: a_FILE: the files can't be read in time",
      "failing: b_FILE: the files can't be read in time",
      "failing: c_FILE: not read while the drive with other credentials hangs",
    ]);
  });

  it("brings the new values even when it always needs too long", async () => {
    const events: string[] = [];
    const source = open("a", events);
    hang("a");
    await source.refresh();
    expect([source.current, await readsEnd()]).toEqual(["first", false]);
    const pipe = await writerOf("a");
    renameSync(write("next", "second"), at("a"));
    writeSync(pipe, "second");
    closeSync(pipe);
    // Nobody asks again.
    await vi.waitFor(() => expect(source.current).toBe("second"));
    expect(events).toEqual(["a failing", "a replaced", "a working"]);
    expect(await readsEnd()).toBe(true);
  });

  it("is noticed when the process ends, also before the read is given up", async () => {
    expect(await readsEnd(0)).toBe(true);
    const source = new FileSource(new Map([["a", write("a", "first")]]), (texts) => texts.get("a"));
    const quick = source.refresh();
    // A drive that answers gets the time to do so.
    expect(await readsEnd()).toBe(true);
    await quick;
    hang("a");
    const slow = source.refresh();
    expect(await readsEnd(50)).toBe(false);
    await recover();
    await slow;
    expect(await readsEnd()).toBe(true);
  });

  it("stops the start, which names the file it waits for", async () => {
    const env = parseEnvConfig({
      ...CPI,
      SAP_CPI_CLIENT_ID_FILE: write("id", "sb-acme"),
      SAP_CPI_CLIENT_SECRET_FILE: at("a"),
      SAP_EM_CLIENT_SECRET_FILE: at("nowhere"),
    });
    hang("a");
    await expect(assertFilesAnswer(env, 50)).rejects.toThrow(
      "Credentials can't be read from their files:\n  • SAP_CPI_CLIENT_SECRET_FILE: the file can't be read in time",
    );
    await recover();
    // Whatever else is wrong with a file, reading it tells.
    await expect(assertFilesAnswer(env, 50)).resolves.toBeUndefined();
  });

  it("stops the start as well when it has the key for the questions to users", async () => {
    const env = (mode: string) => parseEnvConfig({ ...CPI, MCP_APPROVAL: mode, MCP_STATE_KEY_FILE: at("a") });
    hang("a");
    await expect(assertFilesAnswer(env("confirm"), 50)).rejects.toThrow(
      "MCP_STATE_KEY_FILE: the file can't be read in time",
    );
    // Without questions nobody reads it.
    await expect(assertFilesAnswer(env("off"), 50)).resolves.toBeUndefined();
  });

  it("can't mix the files of two service keys that are swapped while it reads", async () => {
    const files = new Map(["id", "secret"].map((name) => [name, write(name, "old")]));
    const source = new FileSource(files, (texts) => [...texts.values()]);
    // The first file is read already when the second one holds the reader up.
    hang("secret");
    const reading = source.refresh();
    const pipe = await writerOf("secret");
    write("id", "new, and longer");
    renameSync(write("next", "new"), at("secret"));
    writeSync(pipe, "new");
    closeSync(pipe);
    await reading;
    expect(source.current).toEqual(["new, and longer", "new"]);
  });
});

describe("the warning before a certificate ends", () => {
  const state = (days: number, left: number) => {
    const validTo = new Date(1_000 * DAY_MS);
    const certificate = { cert: "", key: "", validFrom: new Date((1_000 - days) * DAY_MS), validTo };
    return certificateState(certificate, validTo.getTime() - left * DAY_MS);
  };

  it.each([
    [365, 30.1, "valid"],
    [365, 30, "ends_soon"],
    [365, 0.01, "ends_soon"],
    [365, 0, "expired"],
    [365, -400, "expired"],
    // SAP makes certificates for 7 days by default: 30 days before the end would be always.
    [7, 2.4, "valid"],
    [7, 2.3, "ends_soon"],
    [30, 10.1, "valid"],
    [30, 10, "ends_soon"],
    [90, 30, "ends_soon"],
    [90, 90, "valid"],
    [90, 90.1, "not_yet_valid"],
  ])("for one of %i days with %d left: %s", (days, left, expected) => {
    expect(state(days, left)).toBe(expected);
  });

  describe("in the log", () => {
    const lines: Array<[string, string, LogFields | undefined]> = [];
    const log = (level: string) => (event: string, fields?: LogFields) => void lines.push([level, event, fields]);
    const logger: Logger = {
      debug: log("debug"),
      info: log("info"),
      warn: log("warn"),
      error: log("error"),
      child: () => logger,
      isEnabled: () => true,
    };
    beforeEach(() => {
      lines.length = 0;
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    });
    afterEach(() => void vi.useRealTimers());

    /** The reads that the timer has started. The operating system knows no fake time. */
    const reads: Array<Promise<void>> = [];
    const hours = async (count: number) => {
      for (let i = 0; i < count; i++) {
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        await Promise.all(reads.splice(0));
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    const watch = (validTo: Date) => {
      const { cert, key } = makeCertificate({ commonName: "acme-client", validFrom: daysFromNow(-300), validTo });
      const files = { SAP_CPI_CLIENT_CERT_FILE: write("cert", cert), SAP_CPI_CLIENT_KEY_FILE: write("key", key) };
      const credentials = loadCredentials(parseEnvConfig({ ...CPI, SAP_CPI_CLIENT_ID: "sb-acme", ...files }));
      const observed = [...credentials].map(([domain, service]) => {
        const refresh = () => {
          const read = service.refresh();
          reads.push(read);
          return read;
        };
        return [domain, { ...service, refresh }] as const;
      });
      return watchCertificates(new Map(observed), logger);
    };

    it("comes once a day, and as an error once the certificate has expired", async () => {
      const stop = watch(daysFromNow(2.5));
      const line = (level: string, state: string) => [
        level,
        "sap.certificate",
        { domain: "cloud-integration", state, expires: expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/) },
      ];
      expect(lines).toEqual([line("warn", "ends_soon")]);
      await hours(23);
      expect(lines).toHaveLength(1);
      await hours(25);
      expect(lines).toEqual(Array(3).fill(line("warn", "ends_soon")));
      await hours(13);
      expect(lines.slice(3)).toEqual([line("error", "expired")]);
      stop();
      await hours(48);
      expect(lines).toHaveLength(4);
      expect(JSON.stringify(lines)).not.toMatch(/acme|BEGIN|credential-files-/);
    });

    it("ends when the file has a new certificate, without a token request", async () => {
      const stop = watch(daysFromNow(2.5));
      expect(lines).toHaveLength(1);
      const { cert, key } = makeCertificate({ commonName: "acme-client", validTo: daysFromNow(300) });
      write("cert", cert);
      write("key", key);
      await hours(50);
      expect(lines).toHaveLength(1);
      stop();
    });

    it("is an error for a certificate that isn't valid yet", () => {
      const { cert, key } = makeCertificate({ commonName: "acme-client", validFrom: daysFromNow(1) });
      const files = { SAP_CPI_CLIENT_CERT_FILE: write("cert", cert), SAP_CPI_CLIENT_KEY_FILE: write("key", key) };
      const env = parseEnvConfig({ ...CPI, SAP_CPI_CLIENT_ID: "sb-acme", ...files });
      watchCertificates(loadCredentials(env), logger)();
      expect(lines).toEqual([["error", "sap.certificate", expect.objectContaining({ state: "not_yet_valid" })]]);
    });

    it("doesn't keep the process alive", () => {
      vi.useRealTimers();
      const timers = vi.spyOn(globalThis, "setInterval");
      const stop = watch(daysFromNow(300));
      const [timer] = timers.mock.results.map(({ value }) => value as NodeJS.Timeout);
      stop();
      timers.mockRestore();
      expect(timer?.hasRef()).toBe(false);
    });

    it("isn't there for services with a secret", () => {
      const env = parseEnvConfig({ ...CPI, SAP_CPI_CLIENT_ID: "sb-acme", SAP_CPI_CLIENT_SECRET: "s" });
      watchCertificates(loadCredentials(env), logger)();
      expect([lines, vi.getTimerCount()]).toEqual([[], 0]);
    });
  });
});
