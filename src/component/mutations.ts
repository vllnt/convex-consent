import { ConvexError, v } from "convex/values";

import {
  DEFAULT_RETENTION_MS,
  MAX_PRUNE_BATCH,
  MAX_REF_LENGTH,
} from "../shared.js";

import { api, internal } from "./_generated/api.js";
import type { Doc } from "./_generated/dataModel.js";
import type { MutationCtx } from "./_generated/server.js";
import { internalMutation, mutation } from "./_generated/server.js";
import { consentDecision, jsonValue } from "./validators.js";

/**
 * A named string argument. The checks below take an ordered list, not an object,
 * because the first bad field in this order is the one the error names.
 */
type Field = readonly [name: string, value: string];

/** Reject empty identifiers: an empty ref/purpose/version would store a meaningless ledger row. */
function assertNonEmpty(fields: readonly Field[]): void {
  for (const [name, value] of fields) {
    if (value === "") {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: `${name} must be non-empty`,
      });
    }
  }
}

/**
 * Reject values longer than {@link MAX_REF_LENGTH} Unicode code points
 * (`Array.from(value)`, so an emoji counts once, not as two UTF-16 code units).
 */
function assertMaxLength(fields: readonly Field[]): void {
  for (const [name, value] of fields) {
    // A string never has more code points than UTF-16 units, so short values skip the count.
    if (
      value.length > MAX_REF_LENGTH &&
      Array.from(value).length > MAX_REF_LENGTH
    ) {
      throw new ConvexError({
        code: "INVALID_ARGUMENT",
        message: `${name} must be at most ${MAX_REF_LENGTH} characters (Unicode code points)`,
      });
    }
  }
}

/**
 * Append a ledger event as the newest of its pair (`superseded: false`) and mark
 * the event it replaces `superseded: true`, so `prune` can find replaced events
 * by index without reading the kept ones. "Newest" is by `at`: if the server
 * clock went back between two records of a pair, one replaced row can stay
 * unflagged and is then never pruned (nothing is ever deleted wrongly).
 */
async function appendEvent(
  ctx: MutationCtx,
  event: Omit<Doc<"consentEvents">, "_creationTime" | "_id" | "superseded">,
): Promise<void> {
  const previous = await newestEvent(ctx, event.subjectRef, event.purpose);
  if (previous !== null) {
    await ctx.db.patch("consentEvents", previous._id, { superseded: true });
  }
  await ctx.db.insert("consentEvents", { ...event, superseded: false });
}

/** The current-state row of one `(subjectRef, purpose)` pair, or `null`. */
function currentState(ctx: MutationCtx, subjectRef: string, purpose: string) {
  return ctx.db
    .query("consentState")
    .withIndex("by_subject_purpose", (q) =>
      q.eq("subjectRef", subjectRef).eq("purpose", purpose),
    )
    .unique();
}

/** The newest ledger event of one `(subjectRef, purpose)` pair, or `null`. */
function newestEvent(
  ctx: MutationCtx,
  subjectRef: string,
  purpose: string,
): Promise<Doc<"consentEvents"> | null> {
  return ctx.db
    .query("consentEvents")
    .withIndex("by_subject_purpose_at", (q) =>
      q.eq("subjectRef", subjectRef).eq("purpose", purpose),
    )
    .order("desc")
    .first();
}

/**
 * Record a consent decision for a `(subjectRef, purpose)` pair. Appends one
 * immutable row to the `consentEvents` ledger — the GDPR proof — and overwrites
 * the `consentState` projection so the next {@link check}/{@link getState} reads
 * the new decision. `at` is stamped from the server clock (`Date.now()` inside
 * the handler — never caller-supplied), so the ledger order cannot be skewed by a
 * client clock.
 *
 * `subjectRef` and `purpose` are opaque host strings; `version` is the policy
 * version the subject consented to (defaults to the host's `defaultVersion` at
 * the client boundary); `proof` is opaque host evidence stored verbatim. The
 * ledger row is the legal record — its content is never changed (the event it
 * replaces is only flagged `superseded`), and retention sweeps it only
 * `prune` once a later event replaced it.
 *
 * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when `subjectRef`, `purpose`
 *   or `version` is empty; or when a new pair has a `subjectRef` or `purpose`
 *   longer than {@link MAX_REF_LENGTH} Unicode code points, or a `version` that
 *   differs from the pair's current one is longer than that. A pair stored
 *   earlier with longer values can still be re-recorded with the same version.
 */
export const record = mutation({
  args: {
    decision: consentDecision,
    proof: v.optional(jsonValue),
    purpose: v.string(),
    subjectRef: v.string(),
    version: v.string(),
  },
  handler: async (ctx, args) => {
    assertNonEmpty([
      ["subjectRef", args.subjectRef],
      ["purpose", args.purpose],
      ["version", args.version],
    ]);
    const existing = await currentState(ctx, args.subjectRef, args.purpose);
    if (existing === null) {
      assertMaxLength([
        ["subjectRef", args.subjectRef],
        ["purpose", args.purpose],
      ]);
    }
    if (existing?.version !== args.version) {
      assertMaxLength([["version", args.version]]);
    }
    const projection = {
      at: Date.now(),
      decision: args.decision,
      purpose: args.purpose,
      subjectRef: args.subjectRef,
      version: args.version,
    };
    await appendEvent(ctx, { ...projection, proof: args.proof });
    await (existing === null
      ? ctx.db.insert("consentState", projection)
      : ctx.db.patch("consentState", existing._id, projection));
    return { at: projection.at };
  },
  returns: v.object({ at: v.number() }),
});

/** Throws unless the pair has a current decision and that decision is `granted`. */
function assertGranted(
  state: Doc<"consentState"> | null,
  subjectRef: string,
  purpose: string,
): asserts state is Doc<"consentState"> {
  if (state === null) {
    throw new ConvexError({
      code: "NO_CONSENT",
      message: `no consent recorded for "${subjectRef}" / "${purpose}"`,
    });
  }
  if (state.decision !== "granted") {
    throw new ConvexError({
      code: "NOT_GRANTED",
      message: `consent for "${subjectRef}" / "${purpose}" is "${state.decision}", not "granted" — nothing to withdraw`,
    });
  }
}

/**
 * Withdraw a granted consent — the GDPR Art. 7(3) path (withdrawing must be as
 * easy as giving). Appends a `withdrawn` event and projects it, but only when the
 * subject holds a `granted` decision now for the purpose; withdrawing
 * something never granted is a no-op error rather than a silent ledger entry, so
 * the audit trail stays meaningful.
 *
 * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when `subjectRef` or `purpose`
 *   is empty.
 * @throws `ConvexError({ code: "NO_CONSENT" })` when no consent was ever recorded
 *   for the pair.
 * @throws `ConvexError({ code: "NOT_GRANTED" })` when the current decision is not
 *   `granted` (already `denied`/`withdrawn`) — there is nothing to withdraw.
 */
export const withdraw = mutation({
  args: {
    proof: v.optional(jsonValue),
    purpose: v.string(),
    subjectRef: v.string(),
  },
  handler: async (ctx, args) => {
    assertNonEmpty([
      ["subjectRef", args.subjectRef],
      ["purpose", args.purpose],
    ]);
    const state = await currentState(ctx, args.subjectRef, args.purpose);
    assertGranted(state, args.subjectRef, args.purpose);

    const at = Date.now();
    await appendEvent(ctx, {
      at,
      decision: "withdrawn",
      proof: args.proof,
      purpose: args.purpose,
      subjectRef: args.subjectRef,
      version: state.version,
    });
    await ctx.db.patch("consentState", state._id, {
      at,
      decision: "withdrawn",
    });
    return { at };
  },
  returns: v.object({ at: v.number() }),
});

/** Reject a `batch` outside 1..{@link MAX_PRUNE_BATCH} or not an integer. */
function assertBatch(batch: number): void {
  if (!Number.isInteger(batch) || batch < 1 || batch > MAX_PRUNE_BATCH) {
    throw new ConvexError({
      code: "INVALID_BATCH",
      message: `batch must be an integer between 1 and ${MAX_PRUNE_BATCH}`,
    });
  }
}

/**
 * One page of a {@link prune} sweep: delete up to `batch` events with `at < before`
 * that a later event replaced (`superseded: true`, via the `by_superseded_at`
 * index, oldest first). Kept events are never read. If the page has room left, it
 * then checks rows written before the flag existed (field missing) the old way:
 * delete the row unless the row is the newest of its pair, else set
 * `superseded: false` so no later page reads it again. Every row read leaves the
 * swept range, so no cursor is needed; a full page schedules the next one. Returns the count deleted.
 */
/** Up to `limit` rows with `at < before` and no `superseded` flag, oldest first. */
function unflaggedRows(ctx: MutationCtx, before: number, limit: number) {
  return ctx.db
    .query("consentEvents")
    .withIndex("by_superseded_at", (q) =>
      // eslint-disable-next-line unicorn/no-useless-undefined -- the index range compares against undefined; without it q.eq fails TS2554
      q.eq("superseded", undefined).lt("at", before),
    )
    .take(limit);
}

/**
 * Rows written before the `superseded` flag existed: delete each one a newer
 * event replaced, flag the newest of its pair `superseded: false`. Returns the
 * count deleted.
 */
async function sweepUnflagged(
  ctx: MutationCtx,
  rows: Doc<"consentEvents">[],
): Promise<number> {
  let deleted = 0;
  for (const row of rows) {
    const newest = await newestEvent(ctx, row.subjectRef, row.purpose);
    if (newest?._id === row._id) {
      await ctx.db.patch("consentEvents", row._id, { superseded: false });
    } else {
      await ctx.db.delete("consentEvents", row._id);
      deleted++;
    }
  }
  return deleted;
}

async function prunePage(
  ctx: MutationCtx,
  before: number,
  batch: number,
): Promise<number> {
  const superseded = await ctx.db
    .query("consentEvents")
    .withIndex("by_superseded_at", (q) =>
      q.eq("superseded", true).lt("at", before),
    )
    .take(batch);
  for (const row of superseded) {
    await ctx.db.delete("consentEvents", row._id);
  }

  const unchecked =
    superseded.length < batch
      ? await unflaggedRows(ctx, before, batch - superseded.length)
      : [];
  const deleted = superseded.length + (await sweepUnflagged(ctx, unchecked));

  if (superseded.length + unchecked.length === batch) {
    await ctx.scheduler.runAfter(0, internal.mutations.pruneContinue, {
      batch,
      before,
    });
  }
  return deleted;
}

/**
 * Delete superseded ledger events whose `at < before` in pages of up to `batch`
 * events, oldest first, and return the count removed in the first pass. `before`
 * defaults to the server clock minus the 365-day retention window when omitted,
 * so the built-in cron sweeps the events past retention as of the run.
 * While a page is full, the sweep self-reschedules through `ctx.scheduler`. A
 * sweep reads the events it deletes, not the kept ones (rows written before the
 * `superseded` flag existed are checked once, then flagged).
 *
 * The newest event of each `(subjectRef, purpose)` pair is never deleted: that is
 * the proof behind the pair's current decision (GDPR Art. 7(1)), whatever its
 * age. Only superseded events go. The `consentState` projection is never swept
 * either. Idempotent: only ever removes superseded, past-cutoff rows.
 */
export const prune = mutation({
  args: { batch: v.number(), before: v.optional(v.number()) },
  handler: async (ctx, args) => {
    assertBatch(args.batch);
    if (args.before !== undefined && !Number.isFinite(args.before)) {
      throw new ConvexError({
        code: "INVALID_BEFORE",
        message: "before must be finite",
      });
    }
    return prunePage(
      ctx,
      args.before ?? Date.now() - DEFAULT_RETENTION_MS,
      args.batch,
    );
  },
  returns: v.number(),
});

/**
 * Next page of a {@link prune} sweep, scheduled by the previous page. `cursor` is
 * ignored: the handler accepts it so a page scheduled by an earlier version still runs.
 */
export const pruneContinue = internalMutation({
  args: {
    batch: v.number(),
    before: v.number(),
    cursor: v.optional(v.string()),
  },
  handler: (ctx, args) => prunePage(ctx, args.before, args.batch),
  returns: v.number(),
});

/**
 * Erase one subject: delete up to `batch` of its rows per pass, its
 * `consentState` rows first (so `check` stops granting at once), then its
 * `consentEvents`, all purposes, at any age. Other subjects are not touched. If
 * a full batch was removed there may be more, so the erase self-reschedules
 * through `ctx.scheduler` until a short pass. Returns the count removed in the
 * first pass. Use it for an erasure request (GDPR Art. 17); stop recording for
 * the subject first, or a decision recorded mid-erase may be kept.
 *
 * @throws `ConvexError({ code: "INVALID_ARGUMENT" })` when `subjectRef` is empty.
 * @throws `ConvexError({ code: "INVALID_BATCH" })` when `batch` is not an
 *   integer between 1 and {@link MAX_PRUNE_BATCH}.
 */
export const eraseSubject = mutation({
  args: { batch: v.number(), subjectRef: v.string() },
  handler: async (ctx, args) => {
    assertNonEmpty([["subjectRef", args.subjectRef]]);
    assertBatch(args.batch);
    const states = await ctx.db
      .query("consentState")
      .withIndex("by_subject_purpose", (q) =>
        q.eq("subjectRef", args.subjectRef),
      )
      .take(args.batch);
    const events =
      states.length < args.batch
        ? await ctx.db
            .query("consentEvents")
            .withIndex("by_subject_purpose_at", (q) =>
              q.eq("subjectRef", args.subjectRef),
            )
            .take(args.batch - states.length)
        : [];
    for (const row of states) {
      await ctx.db.delete("consentState", row._id);
    }
    for (const row of events) {
      await ctx.db.delete("consentEvents", row._id);
    }
    const removed = states.length + events.length;
    if (removed === args.batch) {
      await ctx.scheduler.runAfter(0, api.mutations.eraseSubject, args);
    }
    return removed;
  },
  returns: v.number(),
});
