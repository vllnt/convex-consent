/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./component/_generated/api.js";
import schema from "./component/schema.js";
import { MAX_REF_LENGTH } from "./shared.js";

const modules = import.meta.glob("./component/**/*.ts");

function setup() {
  return convexTest(schema, modules);
}

describe("consent component — indexes", () => {
  test("consentState keeps only the by_subject_purpose index", () => {
    const indexes = schema.tables.consentState[" indexes"]().map((index) => index.indexDescriptor);
    expect(indexes).toEqual(["by_subject_purpose"]);
  });

  test("getStatesForSubject returns every purpose of one subject only", async () => {
    const t = setup();
    for (const purpose of ["marketing", "analytics"]) {
      await t.mutation(api.mutations.record, { subjectRef: "u", purpose, decision: "granted", version: "1" });
    }
    await t.mutation(api.mutations.record, { subjectRef: "u2", purpose: "analytics", decision: "denied", version: "1" });
    const states = await t.query(api.queries.getStatesForSubject, { subjectRef: "u" });
    expect(states.map((s) => s.purpose)).toEqual(["analytics", "marketing"]);
    expect(states.every((s) => s.subjectRef === "u")).toBe(true);
  });

  test("getStatesForSubject orders purposes by UTF-8 bytes, uppercase before lowercase", async () => {
    const t = setup();
    for (const purpose of ["ads", "Alpha", "beta"]) {
      await t.mutation(api.mutations.record, { subjectRef: "o", purpose, decision: "granted", version: "1" });
    }
    const states = await t.query(api.queries.getStatesForSubject, { subjectRef: "o" });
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
  const base = { subjectRef: "u", purpose: "p", decision: "granted", version: "1" } as const;
  const atLimit = "x".repeat(MAX_REF_LENGTH);
  const overLimit = "x".repeat(MAX_REF_LENGTH + 1);

  test("the cap is 512", () => {
    expect(MAX_REF_LENGTH).toBe(512);
  });

  test.each(["subjectRef", "purpose", "version"] as const)("record accepts a %s of exactly 512", async (field) => {
    const t = setup();
    const args = { ...base, [field]: atLimit };
    await expect(t.mutation(api.mutations.record, args)).resolves.toMatchObject({ at: expect.any(Number) });
    expect(await t.query(api.queries.getState, { subjectRef: args.subjectRef, purpose: args.purpose })).toMatchObject({
      version: args.version,
    });
  });

  test.each(["subjectRef", "purpose", "version"] as const)(
    "record rejects a %s of 513 with INVALID_ARGUMENT and writes nothing",
    async (field) => {
      const t = setup();
      const args = { ...base, [field]: overLimit };
      expect(await errorCode(t.mutation(api.mutations.record, args))).toBe("INVALID_ARGUMENT");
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
      await expect(
        t.mutation(api.mutations.record, { ...base, purpose: `emoji-${field}`, [field]: emoji512 }),
      ).resolves.toMatchObject({ at: expect.any(Number) });
      expect(
        await errorCode(
          t.mutation(api.mutations.record, { ...base, purpose: `emoji-${field}-2`, [field]: `${emoji512}\u{1F600}` }),
        ),
      ).toBe("INVALID_ARGUMENT");
    }
  });

  test("a new over-long version for an existing short pair throws", async () => {
    const t = setup();
    await t.mutation(api.mutations.record, base);
    expect(await errorCode(t.mutation(api.mutations.record, { ...base, version: overLimit }))).toBe("INVALID_ARGUMENT");
    expect(await t.query(api.queries.getState, { subjectRef: "u", purpose: "p" })).toMatchObject({ version: "1" });
    const page = { numItems: 10, cursor: null };
    expect(
      (await t.query(api.queries.history, { subjectRef: "u", purpose: "p", paginationOpts: page })).page,
    ).toHaveLength(1);
  });

  test("the empty-value check still runs first", async () => {
    const t = setup();
    await expect(
      t.mutation(api.mutations.record, { ...base, subjectRef: overLimit, purpose: "" }),
    ).rejects.toThrow(/purpose must be non-empty/);
  });

  test("a pair stored earlier with over-long values stays readable, re-recordable and withdrawable", async () => {
    const t = setup();
    const ref = { subjectRef: overLimit, purpose: overLimit };
    const page = { numItems: 10, cursor: null };
    await t.run(async (ctx) => {
      await ctx.db.insert("consentEvents", { ...ref, decision: "granted", version: overLimit, at: 1 });
      await ctx.db.insert("consentState", { ...ref, decision: "granted", version: overLimit, at: 1 });
    });

    expect(await t.query(api.queries.check, { ...ref, requiredVersion: overLimit })).toMatchObject({
      granted: true,
      stale: false,
      decision: "granted",
      version: overLimit,
    });
    expect(await t.query(api.queries.getState, ref)).toMatchObject({ decision: "granted", version: overLimit });
    expect(await t.query(api.queries.getStatesForSubject, { subjectRef: overLimit })).toMatchObject([
      { purpose: overLimit, version: overLimit },
    ]);
    expect((await t.query(api.queries.history, { ...ref, paginationOpts: page })).page).toMatchObject([
      { decision: "granted", version: overLimit },
    ]);

    await expect(
      t.mutation(api.mutations.record, { ...ref, decision: "granted", version: overLimit }),
    ).resolves.toMatchObject({ at: expect.any(Number) });
    await expect(t.mutation(api.mutations.withdraw, ref)).resolves.toMatchObject({ at: expect.any(Number) });
    expect(await t.query(api.queries.check, ref)).toMatchObject({ granted: false, decision: "withdrawn" });

    expect(
      await errorCode(t.mutation(api.mutations.record, { ...ref, decision: "granted", version: `${overLimit}z` })),
    ).toBe("INVALID_ARGUMENT");
    await expect(
      t.mutation(api.mutations.record, { ...ref, decision: "granted", version: "2" }),
    ).resolves.toMatchObject({ at: expect.any(Number) });
    expect(await t.query(api.queries.check, { ...ref, requiredVersion: "2" })).toMatchObject({
      granted: true,
      stale: false,
      version: "2",
    });
    expect((await t.query(api.queries.history, { ...ref, paginationOpts: page })).page).toHaveLength(4);
  });
});

describe("consent component — prune reads only what it removes", () => {
  const recordAt = async (t: ReturnType<typeof setup>, at: number, subjectRef: string, decision: "granted" | "denied") => {
    vi.setSystemTime(at);
    await t.mutation(api.mutations.record, { subjectRef, purpose: "p", decision, version: "1" });
  };
  const events = (t: ReturnType<typeof setup>) =>
    t.run((ctx) => ctx.db.query("consentEvents").collect());

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("many kept old events do not add reads to a sweep", async () => {
    // Real Convex limits, plus a read cap far below the 300 kept events.
    const t = convexTest({ schema, modules, transactionLimits: { documentsRead: 40 } });
    for (let i = 0; i < 300; i++) {
      await recordAt(t, i, `keep${i}`, "granted");
    }
    await recordAt(t, 400, "old", "granted");
    await recordAt(t, 401, "old", "denied");
    vi.setSystemTime(1_000);
    expect(await t.mutation(api.mutations.prune, { before: 1_000, batch: 200 })).toBe(1);
    // A second daily run has nothing to read and deletes nothing.
    expect(await t.mutation(api.mutations.prune, { before: 1_000, batch: 200 })).toBe(0);
    const page = { numItems: 10, cursor: null };
    expect((await t.query(api.queries.history, { subjectRef: "old", purpose: "p", paginationOpts: page })).page)
      .toMatchObject([{ decision: "denied", at: 401 }]);
    expect((await t.query(api.queries.history, { subjectRef: "keep0", purpose: "p", paginationOpts: page })).page)
      .toHaveLength(1);
  });

  test("rows written before the flag existed are swept with a bounded number of reads", async () => {
    // About 3 reads per row (the row, its pair's newest event, the write), whatever the table size.
    const t = convexTest({ schema, modules, transactionLimits: { documentsRead: 40 } });
    await t.run(async (ctx) => {
      for (let i = 0; i < 150; i++) {
        for (const at of [i, 200 + i]) {
          await ctx.db.insert("consentEvents", { subjectRef: `l${i}`, purpose: "p", decision: "granted", version: "1", at });
        }
      }
    });
    vi.setSystemTime(1_000);
    expect(await t.mutation(api.mutations.prune, { before: 1_000, batch: 10 })).toBe(10);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const left = await t.run(async (ctx) => {
      const range = (superseded: boolean | undefined) =>
        ctx.db.query("consentEvents").withIndex("by_superseded_at", (q) => q.eq("superseded", superseded)).first();
      return { unchecked: await range(undefined), superseded: await range(true) };
    });
    expect(left).toEqual({ unchecked: null, superseded: null });
    const page = { numItems: 10, cursor: null };
    expect((await t.query(api.queries.history, { subjectRef: "l149", purpose: "p", paginationOpts: page })).page)
      .toMatchObject([{ at: 349 }]);
  });

  test("events written before the superseded flag existed are swept once", async () => {
    const t = setup();
    const legacy = { purpose: "p", decision: "granted", version: "1" } as const;
    await t.run(async (ctx) => {
      // Pair a: two old events, the older one superseded. Pair b: one old event. Pair c: one recent event.
      await ctx.db.insert("consentEvents", { ...legacy, subjectRef: "a", at: 1 });
      await ctx.db.insert("consentEvents", { ...legacy, subjectRef: "a", at: 2 });
      await ctx.db.insert("consentEvents", { ...legacy, subjectRef: "b", at: 3 });
      await ctx.db.insert("consentEvents", { ...legacy, subjectRef: "c", at: 2_000 });
    });
    vi.setSystemTime(5_000);
    expect(await t.mutation(api.mutations.prune, { before: 1_000, batch: 200 })).toBe(1);
    const rows = await events(t);
    expect(rows.map((e) => [e.subjectRef, e.at, e.superseded])).toEqual([
      ["a", 2, false],
      ["b", 3, false],
      ["c", 2_000, undefined],
    ]);
    // A later event on an unchecked legacy pair marks the old one, so the next sweep deletes it.
    await recordAt(t, 6_000, "c", "denied");
    expect(await t.mutation(api.mutations.prune, { before: 3_000, batch: 200 })).toBe(1);
    expect((await events(t)).map((e) => [e.subjectRef, e.at])).toEqual([
      ["a", 2],
      ["b", 3],
      ["c", 6_000],
    ]);
  });

  test("a full legacy page schedules the next one", async () => {
    const t = setup();
    await t.run(async (ctx) => {
      for (let at = 0; at < 5; at++) {
        await ctx.db.insert("consentEvents", { subjectRef: "l", purpose: "p", decision: "granted", version: "1", at });
      }
    });
    vi.setSystemTime(1_000);
    expect(await t.mutation(api.mutations.prune, { before: 1_000, batch: 2 })).toBe(2);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await events(t)).map((e) => [e.at, e.superseded])).toEqual([[4, false]]);
  });

  test("a page scheduled with a cursor by an earlier version still runs", async () => {
    const t = setup();
    await recordAt(t, 0, "s", "granted");
    await recordAt(t, 1, "s", "denied");
    await t.mutation(internal.mutations.pruneContinue, { before: 1_000, batch: 200, cursor: "old-cursor" });
    expect((await events(t)).map((e) => e.at)).toEqual([1]);
  });
});
