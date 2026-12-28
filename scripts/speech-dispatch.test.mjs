import { globSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

// The transport test covers live handlers. Also check workers and adapters
// that can run in another process or bypass the Next.js route entirely.
it("keeps direct speech URLs and SDK speech calls out of runtime code", () => {
  const files = globSync(
    [
      "*.{js,mjs,ts,tsx,py}",
      "{app,components,hooks,lib,convex,_python,scripts}/**/*.{js,mjs,ts,tsx,py}",
    ],
    {
      exclude: ["**/*.test.*", "**/test_*.py", "convex/_generated/**"],
    },
  );
  const dispatch = /\/audio\/speech\b|\baudio\s*\.\s*speech\s*\.\s*create\b/i;
  expect(
    files.filter((file) => dispatch.test(readFileSync(file, "utf8"))),
  ).toEqual([]);
});
