/**
 * tests/support/private-key.ts
 *
 * The first or the last line of a private key. It is put together here, so that no scanner of this repository takes a
 * test for a file that holds a key.
 */
export const keyLine = (part: "BEGIN" | "END", kind = "PRIVATE KEY") => `-----${part} ${kind}-----`;
