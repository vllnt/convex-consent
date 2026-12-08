import { v } from "convex/values";

/** Opaque host proof, passed to the client unchanged so its `proofValidator` decides. */
export const proofValue = v.any();

export const decision = v.union(
  v.literal("granted"),
  v.literal("denied"),
  v.literal("withdrawn"),
);

export const stateView = v.union(
  v.null(),
  v.object({
    at: v.number(),
    decision,
    purpose: v.string(),
    subjectRef: v.string(),
    version: v.string(),
  }),
);

export const checkView = v.object({
  at: v.union(v.number(), v.null()),
  decision: v.union(decision, v.null()),
  granted: v.boolean(),
  stale: v.boolean(),
  version: v.union(v.string(), v.null()),
});

export const eventView = v.object({
  at: v.number(),
  decision,
  proof: v.optional(proofValue),
  purpose: v.string(),
  subjectRef: v.string(),
  version: v.string(),
});

export const paginated = v.object({
  continueCursor: v.string(),
  isDone: v.boolean(),
  page: v.array(eventView),
  pageStatus: v.optional(
    v.union(
      v.literal("SplitRecommended"),
      v.literal("SplitRequired"),
      v.null(),
    ),
  ),
  splitCursor: v.optional(v.union(v.string(), v.null())),
});
