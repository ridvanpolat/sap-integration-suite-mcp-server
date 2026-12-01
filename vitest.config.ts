import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    include: ["tests/**/*.test.ts"],
    // Blocks (and fails on) any outbound connection to a non-loopback host.
    setupFiles: ["tests/setup/no-network.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Entry points are one-line process launchers, exercised as subprocesses by
      // tests/integration (subprocess coverage is not collected).
      exclude: ["src/generated/**", "src/index.ts", "src/sse.ts", "src/streamable-http.ts"],
      // Ratchet: raise these when coverage improves; never lower them.
      thresholds: {
        statements: 90,
        branches: 85,
        functions: 87,
        lines: 90,
        "src/core/**": { lines: 90, statements: 89, branches: 83, functions: 86 },
        "src/config/**": { lines: 95, statements: 95, branches: 95, functions: 100 },
      },
    },
    testTimeout: 10_000,
    restoreMocks: true,
  },
});
