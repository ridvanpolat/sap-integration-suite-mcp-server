/**
 * src/domains/CloudIntegration/tools/not-yet-shown.ts
 *
 * Changes that SAP has made, or may have made, and doesn't show yet (docs/adr/0023, section 4). SAP answers some with
 * 202, "Update triggered". Whoever reads the artifact in the meantime gets the content from before, and a further change
 * that names its hash would overwrite the first one without a word. So for a while nothing is changed on top of it, and
 * it isn't deployed (docs/adr/0024, section 3).
 */

import { InOrder } from "../../../core/in-order.js";
import { isSameVersion } from "./artifact-files.js";

/** Changes and deployments of the same artifact, one after the other: each has to see what the one before has done. */
export const calls = new InOrder();

/** SAP doesn't say how long it takes. If it still shows the content from before, somebody has to look into it. */
const WAIT_MS = 120_000;

interface Replaced {
  readonly hash: string;
  readonly until: number;
  /** The number of a version that was saved. Nothing else changes with it, so only a deployment has to wait for it. */
  readonly newVersion?: string | undefined;
}

export class NotYetShown {
  /** By artifact, the content from before the last change. */
  private readonly replaced = new Map<string, Replaced>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  /** A change of the artifact that had this content was sent, and nobody can see it. */
  add(artifact: string, hash: string, newVersion?: string): void {
    const now = this.now();
    for (const [key, { until }] of this.replaced) if (until <= now) this.replaced.delete(key);
    this.replaced.set(artifact, { hash, until: now + WAIT_MS, newVersion });
  }

  /** SAP shows the last change, so the content from before can only be there again because somebody took it back. */
  delete(artifact: string): void {
    this.replaced.delete(artifact);
  }

  /**
   * Whether this is the content of the artifact from before a change that nobody can see yet. For a deployment of the
   * current state, `version` is what SAP names, which can be the number from before a version was saved, or `Active` for
   * a draft.
   */
  has(artifact: string, hash: string, version?: string): boolean {
    const found = this.replaced.get(artifact);
    if (found === undefined || found.hash !== hash || this.now() >= found.until) return false;
    const { newVersion } = found;
    return newVersion === undefined || (version !== undefined && !isSameVersion(version, newVersion));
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
