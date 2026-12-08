/// <reference types="vite/client" />
// AGENTS.md and the prune comments must describe the 0.3.0 prune: `record`/`withdraw`
// flag the replaced event `superseded: true`, and prune sweeps only flagged rows,
// with no cursor, until a page is not full.
import { describe, expect, test } from "vitest";

import agents from "../AGENTS.md?raw";
import api from "../docs/API.md?raw";

import client from "./client/index.ts?raw";
import crons from "./component/crons.ts?raw";
import mutations from "./component/mutations.ts?raw";
import validators from "./component/validators.ts?raw";

describe("contributor docs match the prune", () => {
  test("code: record/withdraw patch the replaced event and prune ignores the cursor", () => {
    expect(mutations).toContain(
      'ctx.db.patch("consentEvents", previous._id, { superseded: true })',
    );
    expect(mutations).toContain("`cursor` is\n * ignored");
  });

  test("AGENTS.md does not say ledger rows are never patched", () => {
    expect(agents).not.toMatch(/a row is never patched or deleted/);
    expect(agents).toMatch(/superseded: true/);
  });

  test("AGENTS.md does not describe a cursor that steps over kept rows", () => {
    expect(agents).not.toMatch(
      /from the page cursor, so kept rows are stepped over/,
    );
  });

  test("the API table and the event view do not say ledger rows are never changed", () => {
    expect(api).toMatch(
      /inserted by `record` and `withdraw`, which also patch the replaced event `superseded: true`/,
    );
    expect(validators).not.toMatch(/a row is never mutated/);
  });

  test("prune comments do not say the sweep reads every event before the cutoff", () => {
    expect(client).not.toMatch(/until it has read every event/);
    expect(crons).not.toMatch(/until it has read every event/);
  });
});
