/**
 * src/domains/CloudIntegration/tools/not-yet-shown.ts
 *
 * Changes that SAP has made, or may have made, and doesn't show yet (docs/adr/0023, section 4). SAP answers some with
 * 202, "Update triggered". Whoever reads the artifact in the meantime gets the content from before, and a further change
 * that names its hash would overwrite the first one without a word. So for a while nothing is changed on top of it.
 */

/** SAP doesn't say how long it takes. If it still shows the content from before, somebody has to look into it. */
const WAIT_MS = 120_000;

interface Replaced {
  readonly hash: string;
  readonly until: number;
}

export class NotYetShown {
  /** By artifact, the content from before the last change. */
  private readonly replaced = new Map<string, Replaced>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** A change of the artifact that had this content was sent, and nobody can see it. */
  add(artifact: string, hash: string): void {
    const now = this.now();
    for (const [key, { until }] of this.replaced) if (until <= now) this.replaced.delete(key);
    this.replaced.set(artifact, { hash, until: now + WAIT_MS });
  }

  /** SAP shows the last change, so the content from before can only be there again because somebody took it back. */
  delete(artifact: string): void {
    this.replaced.delete(artifact);
  }

  /** Whether this is the content of the artifact from before a change that nobody can see yet. */
  has(artifact: string, hash: string): boolean {
    const found = this.replaced.get(artifact);
    return found !== undefined && found.hash === hash && this.now() < found.until;
  }
}

/** For each deployment, by its configuration. */
const all = new WeakMap<object, NotYetShown>();
const DEFAULTS = {};

/** What the tools of one deployment have changed. */
export function notYetShownBy(config: object = DEFAULTS): NotYetShown {
  const known = all.get(config) ?? new NotYetShown();
  all.set(config, known);
  return known;
}
