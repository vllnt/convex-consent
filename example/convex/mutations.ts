import { v } from "convex/values";

import { mutation } from "./_generated/server";
import { consent, marketing, strict } from "./clients";
import { decision, proofValue } from "./validators";

export const record = mutation({
  args: {
    decision,
    proof: v.optional(proofValue),
    purpose: v.string(),
    subjectRef: v.string(),
    version: v.optional(v.string()),
  },
  handler: (ctx, a) =>
    consent.record(ctx, a.subjectRef, a.purpose, a.decision, {
      proof: a.proof,
      ...(a.version === undefined ? {} : { version: a.version }),
    }),
  returns: v.object({ at: v.number() }),
});

export const withdraw = mutation({
  args: {
    proof: v.optional(proofValue),
    purpose: v.string(),
    subjectRef: v.string(),
  },
  // eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- the example passes raw host data so the client's proofValidator decides
  handler: (ctx, a) => consent.withdraw(ctx, a.subjectRef, a.purpose, a.proof),
  returns: v.object({ at: v.number() }),
});

export const prune = mutation({
  args: { batch: v.optional(v.number()), before: v.optional(v.number()) },
  handler: (ctx, a) =>
    consent.prune(ctx, {
      ...(a.batch === undefined ? {} : { batch: a.batch }),
      ...(a.before === undefined ? {} : { before: a.before }),
    }),
  returns: v.number(),
});

export const eraseSubject = mutation({
  args: { batch: v.optional(v.number()), subjectRef: v.string() },
  handler: (ctx, a) =>
    consent.eraseSubject(
      ctx,
      a.subjectRef,
      a.batch === undefined ? {} : { batch: a.batch },
    ),
  returns: v.number(),
});

/** Named-mount variants — prove a second instance is independent. */
export const recordMarketing = mutation({
  args: { decision, purpose: v.string(), subjectRef: v.string() },
  handler: (ctx, a) =>
    marketing.record(ctx, a.subjectRef, a.purpose, a.decision),
  returns: v.object({ at: v.number() }),
});

export const pruneMarketing = mutation({
  args: {},
  handler: (ctx) => marketing.prune(ctx),
  returns: v.number(),
});

/** Strict-client variants — exercise the proof validator + defaultVersion. */
export const recordStrict = mutation({
  args: { proof: proofValue, purpose: v.string(), subjectRef: v.string() },
  handler: (ctx, a) =>
    strict.record(ctx, a.subjectRef, a.purpose, "granted", { proof: a.proof }),
  returns: v.object({ at: v.number() }),
});

export const withdrawStrict = mutation({
  args: { proof: proofValue, purpose: v.string(), subjectRef: v.string() },
  // eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- the example passes raw host data so the client's proofValidator decides
  handler: (ctx, a) => strict.withdraw(ctx, a.subjectRef, a.purpose, a.proof),
  returns: v.object({ at: v.number() }),
});

/**
 * Host-side purpose-catalog helper — writes the host's own `purposes` table,
 * wholly outside the component's sandbox, proving host/component table
 * isolation. The component is purpose-agnostic; the catalog is the host's.
 */
export const addPurpose = mutation({
  args: { key: v.string(), requiredVersion: v.string() },
  handler: async (ctx, { key, requiredVersion }) => {
    await ctx.db.insert("purposes", { key, requiredVersion });
    return null;
  },
  returns: v.null(),
});
