import { existsSync } from "node:fs";
import { configDefaults, defineConfig } from "vitest/config";

// The guide lives in the docs repository, next to `packages/`: a checkout of
// this package alone (the CI) has no page to run. The suite is left out there
// rather than skipped, because the CI reads a skipped test as a native binary
// that did not load.
const docs = new URL("../../docs/", import.meta.url);
const withoutDocs = existsSync(docs)
	? []
	: ["tests/unit/doc-examples.test.ts"];

export default defineConfig({
	test: {
		// An agent's git worktree under .claude/ holds a second copy of the
		// suite, which the default pattern would run too.
		exclude: [...configDefaults.exclude, ".claude/**", ...withoutDocs],
		coverage: {
			provider: "v8",
			include: ["src/**"],
			// `src/vendor/**` is generated from scripts/vendor/ and identical in every
			// package that carries it, so measuring it here counts the same lines N
			// times and holds this package to a floor for code it cannot change. The
			// behaviour is pinned where it broke: bay's quasar-bridge suite covers the
			// two manager shapes the loader has to accept.
			exclude: ["src/**/*.d.ts", "src/native/generated.ts", "src/vendor/**"],
			reporter: ["text-summary", "json-summary"],
			// A floor, not a target: set just under what the suite covers today, so
			// a change that stops testing a path fails here instead of landing.
			thresholds: {
				lines: 95,
				statements: 95,
				branches: 81,
				functions: 96,
			},
		},
	},
});
