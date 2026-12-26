/**
 * src/core/change-plan/jms.ts
 *
 * What a change of JMS queues and their messages would meet (docs/adr/0021, section 2). Cloud Integration
 * and the edge runtime have the same API below different addresses.
 */

import type { Arguments } from "../agent-audit/identifiers.js";
import { odataKey } from "../odata.js";
import { target, type StateReader } from "./state.js";

const QUEUE = { without: ["active"], impact: { messages: "numberOfMessages" } } as const;

const queueIn = (root: string, name: Arguments[string]) => `${root}/MessagingQueues${odataKey(String(name))}`;

/** The queue that a call names. How many messages it has is only shown: in a queue in use that never stays the same. */
export const queueState = (root: string) => target({ ...QUEUE, at: (args) => queueIn(root, args["queueName"]) });

/** A message that waits can be retried by its flow at any time, which changes its fields. */
export const messageState = target({ existenceOnly: true });

/** Both queues of a move. */
export const moveState =
  (root: string): StateReader =>
  async (input) => {
    const read = (name: string) => target({ ...QUEUE, at: (args) => queueIn(root, args[name]) })(input);
    const [from, to] = await Promise.all([read("sourceQueue"), read("targetQueue")]);
    return {
      state: {
        checked: true,
        exists: from.state.exists === true && to.state.exists === true,
        untrusted: { source_queue: from.state.untrusted ?? null, target_queue: to.state.untrusted ?? null },
      },
      impact: async () => {
        const [source, destination] = await Promise.all([from.impact?.(), to.impact?.()]);
        return { messages: source?.["messages"], target_messages: destination?.["messages"] };
      },
    };
  };
