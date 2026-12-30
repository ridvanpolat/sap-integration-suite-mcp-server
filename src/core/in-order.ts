/**
 * src/core/in-order.ts
 *
 * Runs tasks for the same thing one after the other, in the order in which they came. A model often calls a tool several
 * times at once, and each call has to see what the one before it has done.
 */

export class InOrder {
  private readonly last = new Map<string, Promise<void>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const result = (this.last.get(key) ?? Promise.resolve()).then(task);
    // The next one runs also when this one fails.
    const ended = result.then(
      () => undefined,
      () => undefined,
    );
    this.last.set(key, ended);
    void ended.then(() => {
      if (this.last.get(key) === ended) this.last.delete(key);
    });
    return result;
  }
}
