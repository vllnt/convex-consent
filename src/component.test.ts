/// <reference types="vite/client" />
import { ConvexError } from "convex/values";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { api, internal } from "./component/_generated/api.js";
import schema from "./component/schema.js";
import { MAX_REF_LENGTH } from "./shared.js";

const modules = import.meta.glob("./component/**/*.ts");

/** Convex pagination options for the first page of ten. */
// eslint-disable-next-line unicorn/no-null -- Convex pagination takes a null first-page cursor
const FIRST_PAGE = { cursor: null, numItems: 10 };

function setup() {
  return convexTest(schema, modules);
}

describe("consent component — indexes", () => {
  test("consentState keeps only the by_subject_purpose index", () => {
    const indexes = schema.tables.consentState[" indexes"]().map(
      (index) => index.indexDescriptor,
    );
    expect(indexes).toEqual(["by_subject_purpose"]);
  });

  test("getStatesForSubject returns every purpose of one subject only", async () => {
    const t = setup();
    for (const purpose of ["marketing", "analytics"]) {
      await t.mutation(api.mutations.record, {
        decision: "granted",
        purpose,
        subjectRef: "u",
        version: "1",
      });
    }
    await t.mutation(api.mutations.record, {
      decision: "denied",
      purpose: "analytics",
      subjectRef: "u2",
      version: "1",
    });
    const states = await t.query(api.queries.getStatesForSubject, {
      subjectRef: "u",
    });
    expect(states.map((s) => s.purpose)).toEqual(["analytics", "marketing"]);
    expect(states.every((s) => s.subjectRef === "u")).toBe(true);
  });

  test("getStatesForSubject orders purposes by UTF-8 bytes, uppercase before lowercase", async () => {
    const t = setup();
    for (const purpose of ["ads", "Alpha", "beta"]) {
      await t.mutation(api.mutations.record, {
        decision: "granted",
        purpose,
        subjectRef: "o",
        version: "1",
      });
    }
    const states = await t.query(api.queries.getStatesForSubject, {
      subjectRef: "o",
    });
    expect(states.map((s) => s.purpose)).toEqual(["Alpha", "ads", "beta"]);
  });
});

/** Resolve to the `ConvexError` code `promise` rejects with; fail if it resolves. */
async function errorCode(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ConvexError) {
      return (error.data as { code?: unknown }).code;
    }
    throw error;
  }
  throw new Error("expected a ConvexError, but the call succeeded");
}

describe("consent component — ref length cap", () => {
  const base = {
    decision: "granted",
    purpose: "p",
    subjectRef: "u",
    version: "1",
  } as const;
  const atLimit = "x".repeat(MAX_REF_LENGTH);
  const overLimit = "x".repeat(MAX_REF_LENGTH + 1);

  test("the cap is 512", () => {
    expect(MAX_REF_LENGTH).toBe(512);
  });

  test.each(["subjectRef", "purpose", "version"] as const)(
    "record accepts a %s of exactly 512",
    async (field) => {
      const t = setup();
      const arguments_ = { ...base, [field]: atLimit };
      await expect(
        t.mutation(api.mutations.record, arguments_),
      ).resolves.toMatchObject({ at: expect.any(Number) });
      expect(
        await t.query(api.queries.getState, {
          purpose: arguments_.purpose,
          subjectRef: arguments_.subjectRef,
        }),
      ).toMatchObject({
        version: arguments_.version,
      });
    },
  );

  test.each(["subjectRef", "purpose", "version"] as const)(
    "record rejects a %s of 513 with INVALID_ARGUMENT and writes nothing",
    async (field) => {
      const t = setup();
      const arguments_ = { ...base, [field]: overLimit };
      expect(
        await errorCode(t.mutation(api.mutations.record, arguments_)),
      ).toBe("INVALID_ARGUMENT");
      const rows = await t.run(async (ctx) => ({
        events: await ctx.db.query("consentEvents").collect(),
        states: await ctx.db.query("consentState").collect(),
      }));
      expect(rows).toEqual({ events: [], states: [] });
    },
  );

  test("the cap counts Unicode code points: 512 emoji pass, 513 throw", async () => {
    const t = setup();
    const emoji512 = "\u{1F600}".repeat(MAX_REF_LENGTH);
    expect(emoji512.length).toBe(MAX_REF_LENGTH * 2);
    for (const field of ["subjectRef", "purpose", "version"] as const) {
      // `[field]` follows the spread so it overrides `purpose` when field is purpose.
      const atCap = { ...base, purpose: `emoji-${field}` };
      await expect(
        t.mutation(api.mutations.record, { ...atCap, [field]: emoji512 }),
      ).resolves.toMatchObject({ at: expect.any(Number) });
      const overCap = { ...base, purpose: `emoji-${field}-2` };
      expect(
        await errorCode(
          t.mutation(api.mutations.record, {
            ...overCap,
            [field]: `${emoji512}\u{1F600}`,
          }),
        ),
      ).toBe("INVALID_ARGUMENT");
    }
  });

  test("a new over-long version for an existing short pair throws", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, base);
    expect(
      await errorCode(
        t.mutation(api.mutations.record, { ...base, version: overLimit }),
      ),
    ).toBe("INVALID_ARGUMENT");
    expect(
      await t.query(api.queries.getState, { purpose: "p", subjectRef: "u" }),
    ).toMatchObject({ version: "1" });
    const page = FIRST_PAGE;
    await expect(
      t
        .query(api.queries.history, {
          paginationOpts: page,
          purpose: "p",
          subjectRef: "u",
        })
        .then((result) => result.page),
    ).resolves.toHaveLength(1);
  });

  test("the empty-value check still runs first", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.record, {
        ...base,
        purpose: "",
        subjectRef: overLimit,
      }),
    ).rejects.toThrow(/purpose must be non-empty/);
  });

  test("with several bad fields the error names the first in subjectRef, purpose, version order", async () => {
    const t = setup();
    const empty = { ...base, purpose: "", subjectRef: "", version: "" };
    await expect(t.mutation(api.mutations.record, empty)).rejects.toThrow(
      /subjectRef must be non-empty/,
    );
    await expect(
      t.mutation(api.mutations.record, { ...base, purpose: "", version: "" }),
    ).rejects.toThrow(/purpose must be non-empty/);
    await expect(
      t.mutation(api.mutations.withdraw, { purpose: "", subjectRef: "" }),
    ).rejects.toThrow(/subjectRef must be non-empty/);
    await expect(
      t.mutation(api.mutations.record, {
        ...base,
        purpose: overLimit,
        subjectRef: overLimit,
      }),
    ).rejects.toThrow(/subjectRef must be at most/);
  });

  test("a pair stored earlier with over-long values stays readable, re-recordable and withdrawable", async () => {
    const t = setup();
    const ref = { purpose: overLimit, subjectRef: overLimit };
    const page = FIRST_PAGE;
    await t.run(async (ctx) => {
      await ctx.db.insert("consentEvents", {
        ...ref,
        at: 1,
        decision: "granted",
        version: overLimit,
      });
      await ctx.db.insert("consentState", {
        ...ref,
        at: 1,
        decision: "granted",
        version: overLimit,
      });
    });

    expect(
      await t.query(api.queries.check, { ...ref, requiredVersion: overLimit }),
    ).toMatchObject({
      decision: "granted",
      granted: true,
      stale: false,
      version: overLimit,
    });
    expect(await t.query(api.queries.getState, ref)).toMatchObject({
      decision: "granted",
      version: overLimit,
    });
    expect(
      await t.query(api.queries.getStatesForSubject, { subjectRef: overLimit }),
    ).toMatchObject([{ purpose: overLimit, version: overLimit }]);
    await expect(
      t
        .query(api.queries.history, { ...ref, paginationOpts: page })
        .then((result) => result.page),
    ).resolves.toMatchObject([{ decision: "granted", version: overLimit }]);

    await expect(
      t.mutation(api.mutations.record, {
        ...ref,
        decision: "granted",
        version: overLimit,
      }),
    ).resolves.toMatchObject({ at: expect.any(Number) });
    await expect(
      t.mutation(api.mutations.withdraw, ref),
    ).resolves.toMatchObject({ at: expect.any(Number) });
    expect(await t.query(api.queries.check, ref)).toMatchObject({
      decision: "withdrawn",
      granted: false,
    });

    expect(
      await errorCode(
        t.mutation(api.mutations.record, {
          ...ref,
          decision: "granted",
          version: `${overLimit}z`,
        }),
      ),
    ).toBe("INVALID_ARGUMENT");
    await expect(
      t.mutation(api.mutations.record, {
        ...ref,
        decision: "granted",
        version: "2",
      }),
    ).resolves.toMatchObject({ at: expect.any(Number) });
    expect(
      await t.query(api.queries.check, { ...ref, requiredVersion: "2" }),
    ).toMatchObject({
      granted: true,
      stale: false,
      version: "2",
    });
    await expect(
      t
        .query(api.queries.history, { ...ref, paginationOpts: page })
        .then((result) => result.page),
    ).resolves.toHaveLength(4);
  });
});

/** Records a consent decision at a fixed server time. */
async function recordAt(
  t: ReturnType<typeof setup>,
  {
    at,
    decision,
    subjectRef,
  }: { at: number; decision: "denied" | "granted"; subjectRef: string },
) {
  vi.setSystemTime(at);
  await t.mutation(api.mutations.record, {
    decision,
    purpose: "p",
    subjectRef,
    version: "1",
  });
}

/** Every stored consent event. */
async function events(t: ReturnType<typeof setup>) {
  return t.run((ctx) => ctx.db.query("consentEvents").collect());
}

describe("consent component — prune reads only what it removes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("many kept old events do not add reads to a sweep", async () => {
    // Real Convex limits, plus a read cap far below the 300 kept events.
    const t = convexTest({
      modules,
      schema,
      transactionLimits: { documentsRead: 40 },
    });
    for (const index of Array.from({ length: 300 }).keys()) {
      await recordAt(t, {
        at: index,
        decision: "granted",
        subjectRef: `keep${index}`,
      });
    }
    await recordAt(t, { at: 400, decision: "granted", subjectRef: "old" });
    await recordAt(t, { at: 401, decision: "denied", subjectRef: "old" });
    vi.setSystemTime(1000);
    expect(
      await t.mutation(api.mutations.prune, { batch: 200, before: 1000 }),
    ).toBe(1);
    // A second daily run has nothing to read and deletes nothing.
    expect(
      await t.mutation(api.mutations.prune, { batch: 200, before: 1000 }),
    ).toBe(0);
    const page = FIRST_PAGE;
    await expect(
      t
        .query(api.queries.history, {
          paginationOpts: page,
          purpose: "p",
          subjectRef: "old",
        })
        .then((result) => result.page),
    ).resolves.toMatchObject([{ at: 401, decision: "denied" }]);
    await expect(
      t
        .query(api.queries.history, {
          paginationOpts: page,
          purpose: "p",
          subjectRef: "keep0",
        })
        .then((result) => result.page),
    ).resolves.toHaveLength(1);
  });

  test("rows written before the flag existed are swept with a bounded number of reads", async () => {
    // About 3 reads per row (the row, its pair's newest event, the write), whatever the table size.
    const t = convexTest({
      modules,
      schema,
      transactionLimits: { documentsRead: 40 },
    });
    await t.run(async (ctx) => {
      for (const index of Array.from({ length: 150 }).keys()) {
        for (const at of [index, 200 + index]) {
          await ctx.db.insert("consentEvents", {
            at,
            decision: "granted",
            purpose: "p",
            subjectRef: `l${index}`,
            version: "1",
          });
        }
      }
    });
    vi.setSystemTime(1000);
    expect(
      await t.mutation(api.mutations.prune, { batch: 10, before: 1000 }),
    ).toBe(10);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const left = await t.run(async (ctx) => {
      const range = (superseded?: boolean) =>
        ctx.db
          .query("consentEvents")
          .withIndex("by_superseded_at", (q) => q.eq("superseded", superseded))
          .first();
      return {
        superseded: await range(true),
        unchecked: await range(),
      };
    });
    expect(left.superseded).toBeNull();
    expect(left.unchecked).toBeNull();
    const page = FIRST_PAGE;
    await expect(
      t
        .query(api.queries.history, {
          paginationOpts: page,
          purpose: "p",
          subjectRef: "l149",
        })
        .then((result) => result.page),
    ).resolves.toMatchObject([{ at: 349 }]);
  });

  test("events written before the superseded flag existed are swept once", async () => {
    const t = setup();
    const legacy = { decision: "granted", purpose: "p", version: "1" } as const;
    await t.run(async (ctx) => {
      // Pair a: two old events, the older one superseded. Pair b: one old event. Pair c: one recent event.
      await ctx.db.insert("consentEvents", {
        ...legacy,
        at: 1,
        subjectRef: "a",
      });
      await ctx.db.insert("consentEvents", {
        ...legacy,
        at: 2,
        subjectRef: "a",
      });
      await ctx.db.insert("consentEvents", {
        ...legacy,
        at: 3,
        subjectRef: "b",
      });
      await ctx.db.insert("consentEvents", {
        ...legacy,
        at: 2000,
        subjectRef: "c",
      });
    });
    vi.setSystemTime(5000);
    expect(
      await t.mutation(api.mutations.prune, { batch: 200, before: 1000 }),
    ).toBe(1);
    const rows = await events(t);
    expect(rows.map((e) => [e.subjectRef, e.at, e.superseded])).toEqual([
      ["a", 2, false],
      ["b", 3, false],
      ["c", 2000, undefined],
    ]);
    // A later event on an unchecked legacy pair marks the old one, so the next sweep deletes it.
    await recordAt(t, { at: 6000, decision: "denied", subjectRef: "c" });
    expect(
      await t.mutation(api.mutations.prune, { batch: 200, before: 3000 }),
    ).toBe(1);
    await expect(
      events(t).then((result) => result.map((e) => [e.subjectRef, e.at])),
    ).resolves.toEqual([
      ["a", 2],
      ["b", 3],
      ["c", 6000],
    ]);
  });

  test("a full legacy page schedules the next one", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      for (const at of Array.from({ length: 5 }).keys()) {
        await ctx.db.insert("consentEvents", {
          at,
          decision: "granted",
          purpose: "p",
          subjectRef: "l",
          version: "1",
        });
      }
    });
    vi.setSystemTime(1000);
    expect(
      await t.mutation(api.mutations.prune, { batch: 2, before: 1000 }),
    ).toBe(2);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await expect(
      events(t).then((result) => result.map((e) => [e.at, e.superseded])),
    ).resolves.toEqual([[4, false]]);
  });

  test("a page scheduled with a cursor by an earlier version still runs", async () => {
    const t = setup();
    await recordAt(t, { at: 0, decision: "granted", subjectRef: "s" });
    await recordAt(t, { at: 1, decision: "denied", subjectRef: "s" });
    await t.mutation(internal.mutations.pruneContinue, {
      batch: 200,
      before: 1000,
      cursor: "old-cursor",
    });
    await expect(
      events(t).then((result) => result.map((e) => e.at)),
    ).resolves.toEqual([1]);
  });
});
