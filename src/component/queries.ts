import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";

import type { Doc } from "./_generated/dataModel";
import { query } from "./_generated/server.js";
import {
  consentCheckView,
  consentEventView,
  consentStateView,
} from "./validators.js";

/** Project a stored ledger row to its public event view (drops internal fields). */
function eventView(e: Doc<"consentEvents">) {
  return {
    at: e.at,
    decision: e.decision,
    proof: e.proof,
    purpose: e.purpose,
    subjectRef: e.subjectRef,
    version: e.version,
  };
}

/** Project a stored projection row to its public state view. */
function stateView(s: Doc<"consentState">) {
  return {
    at: s.at,
    decision: s.decision,
    purpose: s.purpose,
    subjectRef: s.subjectRef,
    version: s.version,
  };
}

/**
 * The runtime gate: may the host process `purpose` for `subjectRef`? Reads the
 * O(1) current-state projection. `granted` is `true` only when the latest
 * decision is `granted` AND — if a `requiredVersion` is supplied — the consented
 * `version` matches it. When the granted `version` differs from `requiredVersion`
 * (string inequality, not version ordering), `stale` is `true` (and `granted`
 * is `false`) so the host re-prompts. With no recorded consent every field is
 * `null`/`false`.
 */
export const check = query({
  args: {
    purpose: v.string(),
    requiredVersion: v.optional(v.string()),
    subjectRef: v.string(),
  },
  handler: async (ctx, args) => {
    const state = await ctx.db
      .query("consentState")
      .withIndex("by_subject_purpose", (q) =>
        q.eq("subjectRef", args.subjectRef).eq("purpose", args.purpose),
      )
      .unique();
    if (state === null) {
      return {
        at: null,
        decision: null,
        granted: false,
        stale: false,
        version: null,
      };
    }
    const versionMatches =
      args.requiredVersion === undefined ||
      state.version === args.requiredVersion;
    const isGranted = state.decision === "granted";
    return {
      at: state.at,
      decision: state.decision,
      granted: isGranted && versionMatches,
      stale: isGranted && !versionMatches,
      version: state.version,
    };
  },
  returns: consentCheckView,
});

/** The raw current decision for one `(subjectRef, purpose)` pair, or `null`. */
export const getState = query({
  args: { purpose: v.string(), subjectRef: v.string() },
  handler: async (ctx, args) => {
    const state = await ctx.db
      .query("consentState")
      .withIndex("by_subject_purpose", (q) =>
        q.eq("subjectRef", args.subjectRef).eq("purpose", args.purpose),
      )
      .unique();
    return state === null ? null : stateView(state);
  },
  returns: v.union(v.null(), consentStateView),
});

/** Every current decision held by one subject, across all purposes. */
export const getStatesForSubject = query({
  args: { subjectRef: v.string() },
  handler: async (ctx, args) => {
    const states = await ctx.db
      .query("consentState")
      .withIndex("by_subject_purpose", (q) =>
        q.eq("subjectRef", args.subjectRef),
      )
      .collect();
    return states.map(stateView);
  },
  returns: v.array(consentStateView),
});

/**
 * Page the immutable consent ledger for one `(subjectRef, purpose)` pair,
 * newest-first via the `by_subject_purpose_at` index. Takes the standard Convex
 * `paginationOpts` and returns the standard paginated envelope (`page`, `isDone`,
 * `continueCursor`) — the retained proof trail (events already pruned are gone)
 * for an audit or a data subject request.
 */
export const history = query({
  args: {
    paginationOpts: paginationOptsValidator,
    purpose: v.string(),
    subjectRef: v.string(),
  },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("consentEvents")
      .withIndex("by_subject_purpose_at", (q) =>
        q.eq("subjectRef", args.subjectRef).eq("purpose", args.purpose),
      )
      .order("desc")
      .paginate(args.paginationOpts);
    return { ...result, page: result.page.map(eventView) };
  },
  returns: v.object({
    continueCursor: v.string(),
    isDone: v.boolean(),
    page: v.array(consentEventView),
    pageStatus: v.optional(
      v.union(
        v.literal("SplitRecommended"),
        v.literal("SplitRequired"),
        v.null(),
      ),
    ),
    splitCursor: v.optional(v.union(v.string(), v.null())),
  }),
});
