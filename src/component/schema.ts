import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { consentDecision, jsonValue } from "./validators.js";

/**
 * Two sandboxed tables — the consent ledger's own concern.
 *
 * `consentEvents` is the **append-only** legal record (GDPR Art. 7(1) proof): a
 * row is inserted on every grant/deny/withdraw. Its decision, version, proof and
 * time are never changed; the only later write is `superseded: true` once a newer
 * event of the same pair exists. Rows are only ever deleted by the retention prune
 * (superseded rows only) or `eraseSubject`. `subjectRef` and `purpose` are opaque
 * host strings; `proof` is opaque host evidence (policy hash, IP, UA). The
 * `by_subject_purpose_at` index reads one pair's history newest-first; the
 * `by_superseded_at` index lets the retention sweep read only superseded rows
 * (`true`) and, once, rows written before the flag existed (field missing).
 * `by_at` is no longer read; it stays until a later release so upgrading does
 * not delete an index.
 *
 * `consentState` is the derived **current-decision projection** — exactly one
 * row per `(subjectRef, purpose)`, overwritten on each new event. It is the O(1)
 * runtime gate the host queries before processing; `by_subject_purpose` resolves
 * a single pair and, by its `subjectRef` prefix, every purpose for one subject.
 */
export default defineSchema({
  consentEvents: defineTable({
    subjectRef: v.string(),
    purpose: v.string(),
    decision: consentDecision,
    version: v.string(),
    proof: v.optional(jsonValue),
    at: v.number(),
    /** `false` while newest of its pair, `true` once replaced; missing on rows written before the flag existed. */
    superseded: v.optional(v.boolean()),
  })
    .index("by_subject_purpose_at", ["subjectRef", "purpose", "at"])
    .index("by_superseded_at", ["superseded", "at"])
    // Unused; kept to avoid an index deletion on upgrade. Removed in a later release.
    .index("by_at", ["at"]),

  consentState: defineTable({
    subjectRef: v.string(),
    purpose: v.string(),
    decision: consentDecision,
    version: v.string(),
    at: v.number(),
  })
    .index("by_subject_purpose", ["subjectRef", "purpose"]),
});
