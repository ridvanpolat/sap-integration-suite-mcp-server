/**
 * tests/core/in-order.test.ts
 *
 * Tasks for the same thing run one after the other, those for other things at the same time.
 */

import { describe, expect, it } from "vitest";
import { InOrder } from "../../src/core/in-order.js";

/** A task that ends when it is told to, and notes when it starts and ends. */
function tasks() {
  const seen: string[] = [];
  const ends = new Map<string, () => void>();
  const task = (name: string) => async () => {
    seen.push(`${name} starts`);
    await new Promise<void>((resolve) => ends.set(name, resolve));
    seen.push(`${name} ends`);
    return name;
  };
  const end = async (name: string) => {
    ends.get(name)?.();
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { seen, task, end };
}

describe("tasks in order", () => {
  it("wait for the one before with the same key, and not for others", async () => {
    const order = new InOrder();
    const { seen, task, end } = tasks();
    const results = [order.run("a", task("a1")), order.run("a", task("a2")), order.run("b", task("b1"))];
    await end("none");
    expect(seen).toEqual(["a1 starts", "b1 starts"]);
    await end("a1");
    expect(seen).toEqual(["a1 starts", "b1 starts", "a1 ends", "a2 starts"]);
    await end("a2");
    await end("b1");
    expect(await Promise.all(results)).toEqual(["a1", "a2", "b1"]);
  });

  it("wait also when they come while the second one runs", async () => {
    const order = new InOrder();
    const { seen, task, end } = tasks();
    void order.run("a", task("a1"));
    void order.run("a", task("a2"));
    await end("none");
    await end("a1");
    const third = order.run("a", task("a3"));
    await end("none");
    expect(seen).toEqual(["a1 starts", "a1 ends", "a2 starts"]);
    await end("a2");
    await end("a3");
    expect(await third).toBe("a3");
  });

  it("run also after one that fails, whose error only its own caller gets", async () => {
    const order = new InOrder();
    const failed = order.run("a", () => Promise.reject(new Error("no")));
    const next = order.run("a", () => Promise.resolve("yes"));
    await expect(failed).rejects.toThrow("no");
    expect(await next).toBe("yes");
  });

  it("leave nothing behind", async () => {
    const order = new InOrder();
    await Promise.all(["a", "a", "b"].map((key) => order.run(key, () => Promise.resolve())));
    await new Promise((resolve) => setImmediate(resolve));
    expect((order as unknown as { last: Map<string, unknown> }).last.size).toBe(0);
  });
});
