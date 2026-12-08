import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import crons, { PRUNE_BATCH, PRUNE_INTERVAL } from "../../src/component/crons";
import { register } from "../../src/test";

import { api, components } from "./_generated/api";
import { marketing } from "./clients";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

function setup() {
  const t = convexTest(schema, modules);
  register(t); // default "consent" mount
  register(t, "marketing"); // second named mount — proves mount-safety
  return t;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

/** History query arguments for one subject of the isolation test. */
function isoPair(purpose: string) {
  return { purpose, subjectRef: "iso2" };
}

/** The first page of one subject's consent history for a purpose. */
async function history(
  t: ReturnType<typeof setup>,
  subjectRef: string,
  purpose = "analytics",
) {
  return t.query(api.queries.history, {
    paginationOpts: { cursor: null, numItems: 10 },
    purpose,
    subjectRef,
  });
}

describe("consent — record + check (the gate)", () => {
  test("record granted → check passes, state + history reflect it", async () => {
    const t = setup();
    const { at } = await t.mutation(api.mutations.record, {
      decision: "granted",
      proof: { ip: "1.2.3.4" },
      purpose: "analytics",
      subjectRef: "user_1",
      version: "1",
    });
    expect(at).toBe(0);

    const gate = await t.query(api.queries.check, {
      purpose: "analytics",
      subjectRef: "user_1",
    });
    expect(gate.granted).toBe(true);
    expect(gate.stale).toBe(false);
    expect(gate.decision).toBe("granted");
    expect(gate.version).toBe("1");
    expect(gate.at).toBe(0);

    const state = await t.query(api.queries.getState, {
      purpose: "analytics",
      subjectRef: "user_1",
    });
    expect(state?.decision).toBe("granted");

    const hist = await t.query(api.queries.history, {
      paginationOpts: { cursor: null, numItems: 10 },
      purpose: "analytics",
      subjectRef: "user_1",
    });
    expect(hist.page).toHaveLength(1);
    expect(hist.page[0]?.decision).toBe("granted");
    expect(hist.page[0]?.proof).toEqual({ ip: "1.2.3.4" });
  });

  test("record denied → check fails, not stale", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "denied",
      purpose: "marketing",
      subjectRef: "user_2",
      version: "1",
    });
    const gate = await t.query(api.queries.check, {
      purpose: "marketing",
      subjectRef: "user_2",
    });
    expect(gate.granted).toBe(false);
    expect(gate.stale).toBe(false);
    expect(gate.decision).toBe("denied");
  });

  test("check on a never-recorded pair returns all-null, not granted", async () => {
    const t = setup();
    const gate = await t.query(api.queries.check, {
      purpose: "analytics",
      subjectRef: "ghost",
    });
    expect(gate.granted).toBe(false);
    expect(gate.stale).toBe(false);
    expect(gate.decision).toBeNull();
    expect(gate.version).toBeNull();
    expect(gate.at).toBeNull();
  });

  test("getState on a never-recorded pair returns null", async () => {
    const t = setup();
    expect(
      await t.query(api.queries.getState, {
        purpose: "x",
        subjectRef: "ghost",
      }),
    ).toBeNull();
  });
});

describe("consent — current-state reflects the LATEST record (append-only)", () => {
  test("a second record overwrites the projection but appends to the ledger", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "denied",
      purpose: "analytics",
      subjectRef: "u",
      version: "1",
    });
    vi.setSystemTime(1000);
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "u",
      version: "1",
    });

    // current state is the latest decision
    const gate = await t.query(api.queries.check, {
      purpose: "analytics",
      subjectRef: "u",
    });
    expect(gate.granted).toBe(true);
    expect(gate.at).toBe(1000);

    // but the ledger kept BOTH events, newest-first
    const hist = await t.query(api.queries.history, {
      paginationOpts: { cursor: null, numItems: 10 },
      purpose: "analytics",
      subjectRef: "u",
    });
    expect(hist.page.map((e) => e.decision)).toEqual(["granted", "denied"]);
  });
});

describe("consent — version staleness", () => {
  test("granted for an older version → stale, not granted; current version → granted", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "v",
      version: "2023",
    });

    const stale = await t.query(api.queries.check, {
      purpose: "analytics",
      requiredVersion: "2024",
      subjectRef: "v",
    });
    expect(stale.granted).toBe(false);
    expect(stale.stale).toBe(true);
    expect(stale.version).toBe("2023");

    const fresh = await t.query(api.queries.check, {
      purpose: "analytics",
      requiredVersion: "2023",
      subjectRef: "v",
    });
    expect(fresh.granted).toBe(true);
    expect(fresh.stale).toBe(false);
  });

  test("a denied decision at an old version is never stale (only grants go stale)", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "denied",
      purpose: "analytics",
      subjectRef: "vd",
      version: "2023",
    });
    const gate = await t.query(api.queries.check, {
      purpose: "analytics",
      requiredVersion: "2024",
      subjectRef: "vd",
    });
    expect(gate.granted).toBe(false);
    expect(gate.stale).toBe(false);
  });

  test.each([
    ["10", "2"],
    ["3", "2"],
  ])(
    "a grant at %s checked against %s is stale (string inequality, not version order)",
    async (stored, required) => {
      const t = setup();
      await t.mutation(api.mutations.record, {
        decision: "granted",
        purpose: "analytics",
        subjectRef: "vs",
        version: stored,
      });
      const gate = await t.query(api.queries.check, {
        purpose: "analytics",
        requiredVersion: required,
        subjectRef: "vs",
      });
      expect(gate.granted).toBe(false);
      expect(gate.stale).toBe(true);
      expect(gate.version).toBe(stored);
    },
  );

  test("a withdrawn decision checked with a requiredVersion is neither stale nor granted", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "vw",
      version: "1",
    });
    await t.mutation(api.mutations.withdraw, {
      purpose: "analytics",
      subjectRef: "vw",
    });
    const gate = await t.query(api.queries.check, {
      purpose: "analytics",
      requiredVersion: "2",
      subjectRef: "vw",
    });
    expect(gate.decision).toBe("withdrawn");
    expect(gate.granted).toBe(false);
    expect(gate.stale).toBe(false);
  });
});

describe("consent — server-sourced time", () => {
  test("the component record mutation rejects a caller-supplied at", async () => {
    const t = setup();
    await expect(
      t.mutation(components.consent.mutations.record, {
        at: 1,
        decision: "granted",
        purpose: "analytics",
        subjectRef: "clock",
        version: "1",
      } as never),
    ).rejects.toThrow(/Unexpected field `at`/);
    expect(
      await t.query(api.queries.getState, {
        purpose: "analytics",
        subjectRef: "clock",
      }),
    ).toBeNull();
  });
});

describe("consent — empty identifiers are rejected", () => {
  test.each(["subjectRef", "purpose", "version"] as const)(
    "record rejects an empty %s and stores nothing",
    async (field) => {
      const t = setup();
      const args = { purpose: "analytics", subjectRef: "s_1", version: "1" };
      await expect(
        t.mutation(api.mutations.record, {
          ...args,
          decision: "granted",
          [field]: "",
        }),
      ).rejects.toThrow(/INVALID_ARGUMENT/);
      expect(
        await t.query(api.queries.getStatesForSubject, { subjectRef: "" }),
      ).toEqual([]);
      expect(
        await t.query(api.queries.getState, {
          purpose: "analytics",
          subjectRef: "s_1",
        }),
      ).toBeNull();
    },
  );

  test.each(["subjectRef", "purpose"] as const)(
    "withdraw rejects an empty %s",
    async (field) => {
      const t = setup();
      // `[field]` follows the spread so the empty value wins.
      const valid = { purpose: "analytics", subjectRef: "s_1" };
      await expect(
        t.mutation(api.mutations.withdraw, { ...valid, [field]: "" }),
      ).rejects.toThrow(/INVALID_ARGUMENT/);
    },
  );
});

describe("consent — withdraw (GDPR Art. 7(3))", () => {
  test("withdraw a granted consent → no longer granted, ledger records it", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "w",
      version: "1",
    });
    vi.setSystemTime(500);
    const { at } = await t.mutation(api.mutations.withdraw, {
      proof: { reason: "user request" },
      purpose: "analytics",
      subjectRef: "w",
    });
    expect(at).toBe(500);

    const gate = await t.query(api.queries.check, {
      purpose: "analytics",
      subjectRef: "w",
    });
    expect(gate.granted).toBe(false);
    expect(gate.decision).toBe("withdrawn");

    const hist = await t.query(api.queries.history, {
      paginationOpts: { cursor: null, numItems: 10 },
      purpose: "analytics",
      subjectRef: "w",
    });
    expect(hist.page.map((e) => e.decision)).toEqual(["withdrawn", "granted"]);
    expect(hist.page[0]?.proof).toEqual({ reason: "user request" });
  });

  test("withdraw with no prior consent throws NO_CONSENT (adversarial)", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.withdraw, {
        purpose: "analytics",
        subjectRef: "never",
      }),
    ).rejects.toThrow(/no consent recorded/);
  });

  test("withdraw when current decision is not granted throws NOT_GRANTED (adversarial)", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "denied",
      purpose: "analytics",
      subjectRef: "wd",
      version: "1",
    });
    await expect(
      t.mutation(api.mutations.withdraw, {
        purpose: "analytics",
        subjectRef: "wd",
      }),
    ).rejects.toThrow(/not.*granted/);
    // the original decision is untouched
    const state = await t.query(api.queries.getState, {
      purpose: "analytics",
      subjectRef: "wd",
    });
    expect(state?.decision).toBe("denied");
  });

  test("re-withdrawing an already-withdrawn consent throws NOT_GRANTED", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "ww",
      version: "1",
    });
    await t.mutation(api.mutations.withdraw, {
      purpose: "analytics",
      subjectRef: "ww",
    });
    await expect(
      t.mutation(api.mutations.withdraw, {
        purpose: "analytics",
        subjectRef: "ww",
      }),
    ).rejects.toThrow(/not.*granted/);
  });

  test("withdraw keeps the grant's version, not the client defaultVersion", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "wv",
      version: "2024",
    });
    await t.mutation(api.mutations.withdraw, {
      purpose: "analytics",
      subjectRef: "wv",
    });
    const state = await t.query(api.queries.getState, {
      purpose: "analytics",
      subjectRef: "wv",
    });
    expect(state?.decision).toBe("withdrawn");
    expect(state?.version).toBe("2024");
    const hist = await t.query(api.queries.history, {
      paginationOpts: { cursor: null, numItems: 10 },
      purpose: "analytics",
      subjectRef: "wv",
    });
    expect(hist.page.map((e) => [e.decision, e.version])).toEqual([
      ["withdrawn", "2024"],
      ["granted", "2024"],
    ]);
  });

  test('record(..., "withdrawn") with no prior grant writes a withdrawn event and state (idempotent revoke)', async () => {
    const t = setup();
    for (const at of [0, 1]) {
      vi.setSystemTime(at);
      await t.mutation(api.mutations.record, {
        decision: "withdrawn",
        purpose: "analytics",
        subjectRef: "rw",
        version: "1",
      });
    }
    const state = await t.query(api.queries.getState, {
      purpose: "analytics",
      subjectRef: "rw",
    });
    expect(state).toEqual({
      at: 1,
      decision: "withdrawn",
      purpose: "analytics",
      subjectRef: "rw",
      version: "1",
    });
    const hist = await t.query(api.queries.history, {
      paginationOpts: { cursor: null, numItems: 10 },
      purpose: "analytics",
      subjectRef: "rw",
    });
    expect(hist.page.map((e) => e.decision)).toEqual([
      "withdrawn",
      "withdrawn",
    ]);
  });
});

describe("consent — getStatesForSubject", () => {
  test("returns every purpose held by one subject", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "multi",
      version: "1",
    });
    await t.mutation(api.mutations.record, {
      decision: "denied",
      purpose: "marketing",
      subjectRef: "multi",
      version: "1",
    });
    const states = await t.query(api.queries.getStatesForSubject, {
      subjectRef: "multi",
    });
    expect(states).toHaveLength(2);
    expect(states.map((s) => s.purpose).sort()).toEqual([
      "analytics",
      "marketing",
    ]);
  });

  test("returns an empty array for an unknown subject", async () => {
    const t = setup();
    expect(
      await t.query(api.queries.getStatesForSubject, { subjectRef: "none" }),
    ).toEqual([]);
  });
});

describe("consent — history (paginated ledger)", () => {
  test("respects the page size and returns a continue cursor, newest-first", async () => {
    const t = setup();
    for (const index of Array.from({ length: 3 }).keys()) {
      vi.setSystemTime(index);
      await t.mutation(api.mutations.record, {
        decision: index % 2 === 0 ? "granted" : "denied",
        purpose: "analytics",
        subjectRef: "h",
        version: "1",
      });
    }
    const first = await t.query(api.queries.history, {
      paginationOpts: { cursor: null, numItems: 2 },
      purpose: "analytics",
      subjectRef: "h",
    });
    expect(first.page).toHaveLength(2);
    expect(first.isDone).toBe(false);
    // newest-first: at=2 then at=1
    expect(first.page.map((e) => e.at)).toEqual([2, 1]);

    const second = await t.query(api.queries.history, {
      paginationOpts: { cursor: first.continueCursor, numItems: 2 },
      purpose: "analytics",
      subjectRef: "h",
    });
    expect(second.page).toHaveLength(1);
    expect(second.isDone).toBe(true);
    expect(second.page[0]?.at).toBe(0);
  });

  test("history on an empty pair returns an empty done page", async () => {
    const t = setup();
    const r = await t.query(api.queries.history, {
      paginationOpts: { cursor: null, numItems: 10 },
      purpose: "analytics",
      subjectRef: "empty",
    });
    expect(r.page).toEqual([]);
    expect(r.isDone).toBe(true);
  });
});

describe("consent — host proof validator + defaultVersion (strict client)", () => {
  test("valid proof round-trips and the default version is applied", async () => {
    const t = setup();
    await t.mutation(api.mutations.recordStrict, {
      proof: { policyHash: "abc" },
      purpose: "analytics",
      subjectRef: "s_ok",
    });
    const gate = await t.query(api.queries.check, {
      purpose: "analytics",
      requiredVersion: "2024-policy",
      subjectRef: "s_ok",
    });
    expect(gate.granted).toBe(true);
    expect(gate.version).toBe("2024-policy");

    const hist = await t.query(api.queries.historyStrict, {
      paginationOpts: { cursor: null, numItems: 10 },
      purpose: "analytics",
      subjectRef: "s_ok",
    });
    expect(hist.page[0]?.proof).toEqual({ policyHash: "abc" });
  });

  test("invalid proof is rejected before storage (record)", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.recordStrict, {
        proof: { policyHash: 123 },
        purpose: "analytics",
        subjectRef: "s_bad",
      }),
    ).rejects.toThrow(/invalid proof/);
    // nothing landed
    expect(
      await t.query(api.queries.getState, {
        purpose: "analytics",
        subjectRef: "s_bad",
      }),
    ).toBeNull();
  });

  test("invalid proof is rejected on withdraw too", async () => {
    const t = setup();
    await t.mutation(api.mutations.recordStrict, {
      proof: { policyHash: "abc" },
      purpose: "analytics",
      subjectRef: "s_w",
    });
    await expect(
      t.mutation(api.mutations.withdrawStrict, {
        proof: { policyHash: 999 },
        purpose: "analytics",
        subjectRef: "s_w",
      }),
    ).rejects.toThrow(/invalid proof/);
  });

  test("the validator's output is stored, not the raw input", async () => {
    const t = setup();
    await t.mutation(api.mutations.recordStrict, {
      proof: { extra: "dropped", policyHash: "abc" },
      purpose: "analytics",
      subjectRef: "s_narrow",
    });
    // read through the client without a validator: the stored value is the narrowed one
    const hist = await t.query(api.queries.history, {
      paginationOpts: { cursor: null, numItems: 10 },
      purpose: "analytics",
      subjectRef: "s_narrow",
    });
    expect(hist.page[0]?.proof).toEqual({ policyHash: "abc" });
  });

  test("a stored proof the validator rejects makes history throw on read", async () => {
    const t = setup();
    // stored by the client without a validator
    await t.mutation(api.mutations.record, {
      decision: "granted",
      proof: { policyHash: 123 },
      purpose: "analytics",
      subjectRef: "s_read",
      version: "1",
    });
    await expect(
      t.query(api.queries.historyStrict, {
        paginationOpts: { cursor: null, numItems: 10 },
        purpose: "analytics",
        subjectRef: "s_read",
      }),
    ).rejects.toThrow(/invalid proof/);
  });

  test('defaultVersion defaults to "1" when the client has no options', async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "dv",
    });
    await t.mutation(api.mutations.recordMarketing, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "dv",
    });
    await expect(
      t
        .query(api.queries.getState, {
          purpose: "analytics",
          subjectRef: "dv",
        })
        .then((result) => result?.version),
    ).resolves.toBe("1");
    await expect(
      t
        .query(api.queries.getMarketingState, {
          purpose: "analytics",
          subjectRef: "dv",
        })
        .then((result) => result?.version),
    ).resolves.toBe("1");
  });
});

describe("consent — mount-safety (independent named mount)", () => {
  test("the same subject+purpose in two mounts is independent", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "shared",
      version: "1",
    });
    await t.mutation(api.mutations.recordMarketing, {
      decision: "denied",
      purpose: "analytics",
      subjectRef: "shared",
    });
    await expect(
      t
        .query(api.queries.getState, {
          purpose: "analytics",
          subjectRef: "shared",
        })
        .then((result) => result?.decision),
    ).resolves.toBe("granted");
    await expect(
      t
        .query(api.queries.getMarketingState, {
          purpose: "analytics",
          subjectRef: "shared",
        })
        .then((result) => result?.decision),
    ).resolves.toBe("denied");
    expect(await t.mutation(api.mutations.pruneMarketing, {})).toBe(0);
  });

  test("check and history are isolated between the default and marketing mounts", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "iso2",
      version: "1",
    });
    await t.mutation(api.mutations.recordMarketing, {
      decision: "denied",
      purpose: "ads",
      subjectRef: "iso2",
    });
    const page = { paginationOpts: { cursor: null, numItems: 10 } };

    // default mount sees only its own analytics grant
    await expect(
      t.query(api.queries.check, isoPair("analytics")),
    ).resolves.toHaveProperty("granted", true);
    await expect(
      t
        .query(api.queries.check, isoPair("ads"))
        .then((result) => result.decision),
    ).resolves.toBeNull();
    await expect(
      t
        .query(api.queries.history, { ...isoPair("analytics"), ...page })
        .then((result) => result.page),
    ).resolves.toHaveLength(1);
    await expect(
      t
        .query(api.queries.history, { ...isoPair("ads"), ...page })
        .then((result) => result.page),
    ).resolves.toEqual([]);

    // marketing mount sees only its own ads denial
    const marketingCheck = await t.query(
      components.marketing.queries.check,
      isoPair("ads"),
    );
    expect(marketingCheck.decision).toBe("denied");
    expect(marketingCheck.granted).toBe(false);
    await expect(
      t
        .query(components.marketing.queries.check, isoPair("analytics"))
        .then((result) => result.decision),
    ).resolves.toBeNull();
    const marketingHistory = await t.query(
      components.marketing.queries.history,
      {
        ...isoPair("ads"),
        ...page,
      },
    );
    expect(marketingHistory.page.map((e) => e.decision)).toEqual(["denied"]);
    await expect(
      t
        .query(components.marketing.queries.history, {
          ...isoPair("analytics"),
          ...page,
        })
        .then((result) => result.page),
    ).resolves.toEqual([]);
  });
});

describe("consent — prune (bounded, ledger-only, self-rescheduling)", () => {
  test("prunes only ledger events past the cutoff, keeps current state", async () => {
    const t = setup();
    // old event
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "p",
      version: "1",
    });
    // a fresh event after the cutoff
    vi.setSystemTime(1000);
    await t.mutation(api.mutations.record, {
      decision: "denied",
      purpose: "analytics",
      subjectRef: "p",
      version: "1",
    });

    const removed = await t.mutation(api.mutations.prune, {
      batch: 200,
      before: 100,
    });
    expect(removed).toBe(1);

    // ledger lost the old row but kept the fresh one
    const hist = await t.query(api.queries.history, {
      paginationOpts: { cursor: null, numItems: 10 },
      purpose: "analytics",
      subjectRef: "p",
    });
    expect(hist.page.map((e) => e.at)).toEqual([1000]);

    // current state (the live gate) is untouched
    const state = await t.query(api.queries.getState, {
      purpose: "analytics",
      subjectRef: "p",
    });
    expect(state?.decision).toBe("denied");
  });

  test("prune with no cutoff honors the 365-day retention window", async () => {
    const t = setup();
    for (const decision of ["granted", "denied"] as const) {
      await t.mutation(api.mutations.record, {
        decision,
        purpose: "analytics",
        subjectRef: "d",
        version: "1",
      });
    }
    // Both events are at 0; the superseded grant goes, the current denial stays.
    vi.setSystemTime(31_536_000_000);
    expect(await t.mutation(api.mutations.prune, {})).toBe(0);
    vi.setSystemTime(31_536_000_001);
    expect(await t.mutation(api.mutations.prune, {})).toBe(1);
  });

  test.each([1, 500])("accepts the batch bound %s", async (batch) => {
    const t = setup();
    for (const decision of ["granted", "denied"] as const) {
      await t.mutation(api.mutations.record, {
        decision,
        purpose: "analytics",
        subjectRef: "b",
        version: "1",
      });
    }
    expect(await t.mutation(api.mutations.prune, { batch, before: 1 })).toBe(1);
  });

  test.each([Number.NaN, 0, -1, 1.5, 501, Infinity])(
    "rejects invalid batch %s",
    async (batch) => {
      const t = setup();
      await expect(t.mutation(api.mutations.prune, { batch })).rejects.toThrow(
        /INVALID_BATCH|integer between/,
      );
    },
  );

  test.each([Number.NaN, Infinity, -Infinity])(
    "rejects the non-finite cutoff %s",
    async (before) => {
      const t = setup();
      await expect(t.mutation(api.mutations.prune, { before })).rejects.toThrow(
        /INVALID_BEFORE|finite/,
      );
    },
  );

  test("prune on an empty ledger returns 0", async () => {
    const t = setup();
    expect(
      await t.mutation(api.mutations.prune, { batch: 200, before: 9_999_999 }),
    ).toBe(0);
  });

  test("prune above the batch size self-reschedules and clears the whole tail", async () => {
    const t = setup();
    for (const index of Array.from({ length: 5 }).keys()) {
      vi.setSystemTime(index);
      await t.mutation(api.mutations.record, {
        decision: "granted",
        purpose: "analytics",
        subjectRef: `t${index}`,
        version: "1",
      });
    }
    for (const index of Array.from({ length: 5 }).keys()) {
      vi.setSystemTime(500 + index);
      await t.mutation(api.mutations.record, {
        decision: "denied",
        purpose: "analytics",
        subjectRef: `t${index}`,
        version: "1",
      });
    }
    vi.setSystemTime(1000);
    const firstPass = await t.mutation(api.mutations.prune, {
      batch: 2,
      before: 1000,
    });
    expect(firstPass).toBe(2);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    // all 5 superseded grants swept; each pair keeps its current denial
    for (const index of Array.from({ length: 5 }).keys()) {
      const hist = await t.query(api.queries.history, {
        paginationOpts: { cursor: null, numItems: 10 },
        purpose: "analytics",
        subjectRef: `t${index}`,
      });
      expect(hist.page.map((e) => e.decision)).toEqual(["denied"]);
    }
  });

  test("a tail that is an exact multiple of the batch is cleared and the sweep stops", async () => {
    const t = setup();
    for (const index of Array.from({ length: 4 }).keys()) {
      vi.setSystemTime(index);
      await t.mutation(api.mutations.record, {
        decision: "granted",
        purpose: "analytics",
        subjectRef: "m",
        version: "1",
      });
    }
    vi.setSystemTime(1000);
    expect(
      await t.mutation(api.mutations.prune, { batch: 2, before: 1000 }),
    ).toBe(2);
    // the first page deletes 2 of the 3 superseded events; the short second page stops
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const hist = await t.query(api.queries.history, {
      paginationOpts: { cursor: null, numItems: 10 },
      purpose: "analytics",
      subjectRef: "m",
    });
    expect(hist.page.map((e) => e.at)).toEqual([3]);
    expect(
      await t.mutation(api.mutations.prune, { batch: 2, before: 1000 }),
    ).toBe(0);
  });

  test("the default batch is 200 and the scheduler clears the rest", async () => {
    const t = setup();
    for (const index of Array.from({ length: 201 }).keys()) {
      vi.setSystemTime(index);
      await t.mutation(api.mutations.record, {
        decision: "granted",
        purpose: "analytics",
        subjectRef: "bulk",
        version: "1",
      });
    }
    vi.setSystemTime(1000);
    const history = () =>
      t.query(api.queries.history, {
        paginationOpts: { cursor: null, numItems: 10 },
        purpose: "analytics",
        subjectRef: "bulk",
      });
    expect(await t.mutation(api.mutations.prune, { before: 1000 })).toBe(200);
    // oldest first: only the newest event survives the first pass
    await expect(
      history().then((result) => result.page.map((e) => e.at)),
    ).resolves.toEqual([200]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    // the newest event is the proof behind the current decision: never pruned
    await expect(
      history().then((result) => result.page.map((e) => e.at)),
    ).resolves.toEqual([200]);
  });
});

describe("consent — prune keeps the proof behind each current decision", () => {
  const DAY = 86_400_000;

  test("the default sweep keeps the only event behind a still-active grant", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      proof: { policyHash: "abc" },
      purpose: "analytics",
      subjectRef: "u",
      version: "1",
    });
    vi.setSystemTime(366 * DAY);
    // What the built-in daily cron runs.
    expect(await t.mutation(api.mutations.prune, {})).toBe(0);
    await expect(
      t
        .query(api.queries.check, {
          purpose: "analytics",
          subjectRef: "u",
        })
        .then((result) => result.granted),
    ).resolves.toBe(true);
    const { page } = await history(t, "u");
    expect(page.map((e) => e.proof)).toEqual([{ policyHash: "abc" }]);
  });

  test("older events go, the newest stays even when it is a withdrawal", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "w",
      version: "1",
    });
    vi.setSystemTime(1);
    await t.mutation(api.mutations.withdraw, {
      purpose: "analytics",
      subjectRef: "w",
    });
    expect(await t.mutation(api.mutations.prune, { before: 1000 })).toBe(1);
    await expect(
      history(t, "w").then((result) =>
        result.page.map((e) => [e.decision, e.at]),
      ),
    ).resolves.toEqual([["withdrawn", 1]]);
  });

  test("the sweep skips kept events and reaches the superseded ones after them", async () => {
    const t = setup();
    // Five pairs whose only event is kept, all older than the events to delete.
    for (const index of Array.from({ length: 5 }).keys()) {
      vi.setSystemTime(index);
      await t.mutation(api.mutations.record, {
        decision: "granted",
        purpose: "analytics",
        subjectRef: `keep${index}`,
        version: "1",
      });
    }
    // One pair with two superseded events, after the kept ones in `at` order.
    for (const [at, decision] of [
      [10, "granted"],
      [11, "denied"],
      [12, "granted"],
    ] as const) {
      vi.setSystemTime(at);
      await t.mutation(api.mutations.record, {
        decision,
        purpose: "analytics",
        subjectRef: "old",
        version: "1",
      });
    }
    vi.setSystemTime(1000);
    // Kept events are not read, so the first page already removes both superseded ones.
    expect(
      await t.mutation(api.mutations.prune, { batch: 2, before: 1000 }),
    ).toBe(2);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await expect(
      history(t, "old").then((result) => result.page.map((e) => e.at)),
    ).resolves.toEqual([12]);
    for (const index of Array.from({ length: 5 }).keys()) {
      await expect(
        history(t, `keep${index}`).then((result) => result.page),
      ).resolves.toHaveLength(1);
    }
  });
});

describe("consent — eraseSubject (one subject's data, bounded)", () => {
  test("erases one subject's states and events, and no other subject's", async () => {
    const t = setup();
    for (const subjectRef of ["leaver", "stayer"]) {
      for (const purpose of ["analytics", "ads"]) {
        await t.mutation(api.mutations.record, {
          decision: "granted",
          proof: "203.0.113.7",
          purpose,
          subjectRef,
          version: "1",
        });
      }
    }
    await t.mutation(api.mutations.withdraw, {
      purpose: "ads",
      subjectRef: "leaver",
    });
    // 2 states + 3 events
    expect(
      await t.mutation(api.mutations.eraseSubject, { subjectRef: "leaver" }),
    ).toBe(5);
    expect(
      await t.query(api.queries.getStatesForSubject, { subjectRef: "leaver" }),
    ).toEqual([]);
    await expect(history(t, "leaver", "ads")).resolves.toHaveProperty(
      "page",
      [],
    );
    await expect(history(t, "leaver", "analytics")).resolves.toHaveProperty(
      "page",
      [],
    );
    await expect(
      t
        .query(api.queries.check, {
          purpose: "analytics",
          subjectRef: "leaver",
        })
        .then((result) => result.granted),
    ).resolves.toBe(false);
    expect(
      await t.query(api.queries.getStatesForSubject, { subjectRef: "stayer" }),
    ).toHaveLength(2);
    await expect(
      history(t, "stayer", "analytics").then((result) => result.page),
    ).resolves.toHaveLength(1);
    expect(
      await t.mutation(api.mutations.eraseSubject, { subjectRef: "leaver" }),
    ).toBe(0);
  });

  test("more rows than the batch self-reschedules until the subject is gone", async () => {
    const t = setup();
    for (const purpose of ["a", "b", "c"]) {
      for (const decision of ["granted", "denied"] as const) {
        await t.mutation(api.mutations.record, {
          decision,
          purpose,
          subjectRef: "big",
          version: "1",
        });
      }
    }
    // 3 states + 6 events = 9 rows; the first pass removes the 2 states it reads.
    expect(
      await t.mutation(api.mutations.eraseSubject, {
        batch: 2,
        subjectRef: "big",
      }),
    ).toBe(2);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(
      await t.query(api.queries.getStatesForSubject, { subjectRef: "big" }),
    ).toEqual([]);
    for (const purpose of ["a", "b", "c"]) {
      await expect(history(t, "big", purpose)).resolves.toHaveProperty(
        "page",
        [],
      );
    }
  });

  test("a subject ref that only prefixes another is not touched", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "user-10",
      version: "1",
    });
    expect(
      await t.mutation(api.mutations.eraseSubject, { subjectRef: "user-1" }),
    ).toBe(0);
    await expect(
      history(t, "user-10", "analytics").then((result) => result.page),
    ).resolves.toHaveLength(1);
  });

  test("rejects an empty subjectRef", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.eraseSubject, { subjectRef: "" }),
    ).rejects.toThrow(/INVALID_ARGUMENT|non-empty/);
  });

  test.each([Number.NaN, 0, 1.5, 501, Infinity])(
    "rejects invalid batch %s",
    async (batch) => {
      const t = setup();
      await expect(
        t.mutation(api.mutations.eraseSubject, { batch, subjectRef: "u" }),
      ).rejects.toThrow(/INVALID_BATCH|integer between/);
    },
  );
});

describe("consent — built-in prune cron", () => {
  test("registers a daily self-rescheduling prune job with the default page size", () => {
    expect(PRUNE_INTERVAL).toEqual({ hours: 24 });
    expect(PRUNE_BATCH).toBe(200);
    expect(Object.keys(crons.crons)).toContain("consent:prune");
    const job = crons.crons["consent:prune"];
    expect(job?.name).toBe("mutations:prune");
    expect(job?.args).toEqual([{ batch: 200 }]);
  });
});

describe("consent — host/component table isolation", () => {
  test("the host purpose catalog lives in the host table, separate from the component", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, {
      decision: "granted",
      purpose: "analytics",
      subjectRef: "iso",
      version: "1",
    });
    await t.mutation(api.mutations.addPurpose, {
      key: "analytics",
      requiredVersion: "1",
    });
    // the host catalog is readable from the host table
    expect(await t.query(api.queries.getPurpose, { key: "analytics" })).toBe(
      "1",
    );
    // the component consent is unaffected
    await expect(
      t
        .query(api.queries.getState, {
          purpose: "analytics",
          subjectRef: "iso",
        })
        .then((result) => result?.decision),
    ).resolves.toBe("granted");
    // a purpose in the catalog with no consent row is fine — fully decoupled
    await t.mutation(api.mutations.addPurpose, {
      key: "orphan",
      requiredVersion: "1",
    });
    expect(await t.query(api.queries.getPurpose, { key: "orphan" })).toBe("1");
    expect(
      await t.query(api.queries.getState, {
        purpose: "orphan",
        subjectRef: "iso",
      }),
    ).toBeNull();
  });
});

describe("consent — client event view", () => {
  test("history events keep the key order subjectRef, purpose, decision, version, proof, at", async () => {
    const page = [
      {
        at: 1,
        decision: "granted" as const,
        proof: "receipt",
        purpose: "analytics",
        subjectRef: "u",
        version: "1",
      },
    ];
    const ctx = {
      runQuery: () =>
        Promise.resolve({ continueCursor: "", isDone: true, page }),
    };
    const result = await marketing.history(ctx as never, "u", "analytics", {
      cursor: "",
      numItems: 1,
    });
    expect(result.page.map((event) => Object.keys(event))).toEqual([
      ["subjectRef", "purpose", "decision", "version", "proof", "at"],
    ]);
  });
});
