import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";

import { query } from "./_generated/server";
import { consent, marketing, strict } from "./clients";
import { checkView, decision, paginated, stateView } from "./validators";

export const check = query({
  args: {
    purpose: v.string(),
    requiredVersion: v.optional(v.string()),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    consent.check(ctx, a.subjectRef, a.purpose, a.requiredVersion),
  returns: checkView,
});

export const getState = query({
  args: { purpose: v.string(), subjectRef: v.string() },
  handler: (ctx, a) => consent.getState(ctx, a.subjectRef, a.purpose),
  returns: stateView,
});

export const getStatesForSubject = query({
  args: { subjectRef: v.string() },
  handler: (ctx, a) => consent.getStatesForSubject(ctx, a.subjectRef),
  returns: v.array(
    v.object({
      at: v.number(),
      decision,
      purpose: v.string(),
      subjectRef: v.string(),
      version: v.string(),
    }),
  ),
});

export const history = query({
  args: {
    paginationOpts: paginationOptsValidator,
    purpose: v.string(),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    consent.history(ctx, a.subjectRef, a.purpose, a.paginationOpts),
  returns: paginated,
});

export const getMarketingState = query({
  args: { purpose: v.string(), subjectRef: v.string() },
  handler: (ctx, a) => marketing.getState(ctx, a.subjectRef, a.purpose),
  returns: stateView,
});

export const historyStrict = query({
  args: {
    paginationOpts: paginationOptsValidator,
    purpose: v.string(),
    subjectRef: v.string(),
  },
  handler: (ctx, a) =>
    strict.history(ctx, a.subjectRef, a.purpose, a.paginationOpts),
  returns: paginated,
});

export const getPurpose = query({
  args: { key: v.string() },
  handler: async (ctx, { key }) => {
    const row = await ctx.db
      .query("purposes")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();
    return row?.requiredVersion ?? null;
  },
  returns: v.union(v.null(), v.string()),
});
