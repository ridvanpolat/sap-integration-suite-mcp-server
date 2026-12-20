/**
 * tests/support/msw.ts
 *
 * Options for every MSW server that stubs SAP in the tests. With `onUnhandledFrame: "error"`, MSW
 * refuses a request that no handler matches, so a missing handler fails the test instead of reaching
 * the network. MSW 3 renamed the option from `onUnhandledRequest` and ignores the old name: the
 * request would then go out with only a warning (tests/regression/msw-unhandled.test.ts).
 */

export const STRICT_MSW = { onUnhandledFrame: "error" } as const;
