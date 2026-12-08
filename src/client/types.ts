/** Public TypeScript surface for the consent client. */

/**
 * The three consent decisions a subject can hold for a purpose. `granted` and
 * `denied` are explicit answers to the prompt; `withdrawn` revokes a prior grant.
 */
export type ConsentDecision = "denied" | "granted" | "withdrawn";

/**
 * Validates and narrows an opaque stored value to a host type `T` at the client
 * boundary. Receives the raw value the component returned (`unknown`) and MUST
 * return a typed `T` or throw. A hand-written parser or a Zod `.parse` fits;
 * `convex/values` validators have no `.parse`. Omit it to keep the value
 * unvalidated.
 *
 * @typeParam T - The host's stored type (the consent `proof`).
 */
export type Parser<T> = (value: unknown) => T;

/** One immutable row in the consent ledger — a recorded decision plus its proof. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface ConsentEvent<TProof = unknown> {
  /** Absolute ms timestamp the decision was recorded (server clock). */
  at: number;
  /** The recorded decision. */
  decision: ConsentDecision;
  /** The opaque host proof recorded with the decision (narrowed if a `proofValidator` is set). */
  proof?: TProof;
  /** The opaque host-supplied purpose key. */
  purpose: string;
  /** The opaque host-supplied subject identifier. */
  subjectRef: string;
  /** The policy version the subject consented to. */
  version: string;
}

/** The current decision for one `(subjectRef, purpose)` pair. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface ConsentState {
  /** Absolute ms timestamp of the latest decision (server clock). */
  at: number;
  /** The latest decision. */
  decision: ConsentDecision;
  /** The opaque host-supplied purpose key. */
  purpose: string;
  /** The opaque host-supplied subject identifier. */
  subjectRef: string;
  /** The policy version of the latest decision. */
  version: string;
}

/** The answer to "may I process `purpose` for `subjectRef`?" returned by `check`. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface ConsentCheck {
  /** The current decision timestamp, or `null` if none was ever recorded. */
  at: null | number;
  /** The current decision, or `null` if none was ever recorded. */
  decision: ConsentDecision | null;
  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, which this change keeps identical
  /** The gate: `true` only when the latest decision is `granted` and the version matches any requirement. */
  granted: boolean;
  /** `true` when a `granted` decision has a `version` different from `requiredVersion` (string inequality, not version ordering) — re-prompt. */
  stale: boolean;
  /** The current version, or `null` if none was ever recorded. */
  version: null | string;
}

/** Per-call options for {@link Consent.record}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface RecordOptions<TProof> {
  /** The opaque host proof to store (validated against `proofValidator`). */
  proof?: TProof;
  /** The policy version the subject consented to (defaults to the client's `defaultVersion`); at most 512 characters (Unicode code points). */
  version?: string;
}

/** Construction options for the {@link Consent} client. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- interface vs type alias is part of the published .d.ts; changing it waits for the next major
export interface ConsentOptions<TProof> {
  /**
   * The policy version stamped on a decision when `record` is called without an
   * explicit `version`. Lets a host bump its policy version in one place. Defaults
   * to `"1"`. At most 512 characters (Unicode code points), or `record` without an
   * explicit `version` throws `INVALID_ARGUMENT` for every new pair and every pair
   * whose current version differs.
   */
  defaultVersion?: string;
  /**
   * Validates/narrows a stored `proof` to `TProof` at the boundary — applied to
   * the `proof` passed into `record`/`withdraw` (before storage) and the `proof`
   * returned by `history`. Throws on a mismatch. Omit to leave proof unvalidated.
   */
  proofValidator?: Parser<TProof>;
}
