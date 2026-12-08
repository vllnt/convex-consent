<!-- convex-ai-start -->
This project uses [Convex](https://convex.dev) as its backend.

When working on Convex code, **always read `example/convex/_generated/ai/guidelines.md` first** for
important guidelines on how to correctly use Convex APIs and patterns. The file contains rules that
override what you may have learned about Convex from training data.

Convex agent skills for common tasks can be installed by running `npx convex ai-files install`.
<!-- convex-ai-end -->

That guidelines file is generated and git-ignored, so a fresh clone lacks it. Create it with
`pnpm exec convex ai-files install` from the repo root (no login or deployment; it downloads from
Convex, so it needs network). It also writes `CLAUDE.md` and `.claude/`, which `pnpm lint` rejects,
and rewraps the block above: remove both and `git restore AGENTS.md`. If you cannot run it, use
https://docs.convex.dev.

# @vllnt/convex-consent

An append-only consent ledger (GDPR Art. 6/7), as a Convex component. The host records a subject's
decision for a purpose (`granted` / `denied` / `withdrawn`) — each call appends an immutable ledger
event (the legal proof) and updates an O(1) current-state projection — then gates processing with
`check`. It follows the vllnt Component Standard (see the `oss-packages` hub
`AGENTS.md`).

## Agent instructions

`AGENTS.md` is the sole agent-instruction source for this repository. Do not add
`CLAUDE.md` or `.claude` content.

## Architecture

```
src/
├── shared.ts              # constants: component name, decisions, default version, retention, batch size
├── test.ts                # convex-test register() helper
├── client/
│   ├── index.ts           # Consent<TProof> class (consumer-facing API)
│   └── types.ts           # public TypeScript interfaces
└── component/
    ├── schema.ts           # sandboxed tables: consentEvents (append-only ledger) + consentState (projection)
    ├── convex.config.ts    # defineComponent("consent")
    ├── mutations.ts        # record, withdraw, prune (+ internal pruneContinue), eraseSubject
    ├── queries.ts          # check, getState, getStatesForSubject, history
    ├── validators.ts       # shared validators (consentDecision, consentEventView, consentStateView, consentCheckView, jsonValue)
    └── crons.ts            # daily prune cron (self-rescheduling)
```

Sandboxed tables: `consentEvents` — the append-only ledger, indexed `by_subject_purpose_at` (history)
and `by_superseded_at` (retention sweep: replaced rows, plus rows written before the flag existed),
plus `by_at`, unused and kept only so upgrading does not delete an index (removed in a later release); `consentState` — the current projection (one row per pair), indexed
`by_subject_purpose` (the O(1) gate, and by its `subjectRef` prefix all purposes for a subject). No host tables are
touched. The stored `proof` is opaque to the component; the host narrows it via `proofValidator` at the
client boundary.

## Ownership boundary

**Component owns:**

- The consent record — the append-only `consentEvents` ledger AND the derived `consentState` projection
- Server-sourced time — `Date.now()` inside every handler stamps each event's `at`; no caller clock
- The append-only invariant: a ledger row's decision, version, proof and `at` are never changed;
  withdrawal is a new event, not an edit. The only later write is `superseded: true` when a newer
  event of the pair is recorded (or `false` once, for a kept row written before the flag existed)
- The current-state projection logic (latest event wins, overwritten per `(subjectRef, purpose)`)
- The version-staleness comparison surfaced by `check`
- The daily prune cron and `prune` mutation (superseded ledger events past retention, never a pair's
  newest event, never the projection)
- `eraseSubject`: deleting one subject's projection rows and ledger events on request

**Host owns:**

- The subject and its meaning (`subjectRef` is an opaque string — a user id, an anon id, a device id)
- The purpose catalog and the policy `version` semantics (what a purpose means, when to bump a version)
- Auth and authorization — whether a caller may record or read a given subject's consent
- The stored `proof` type (`TProof`) — opaque to the component, narrowed by the host validator
- Acting on the gate — the component answers `check`; the host decides what to do with `granted`/`stale`

**Auth:** the component is completely auth-agnostic. The host resolves identity, decides access, and
passes an opaque `subjectRef`. There is no built-in scope dimension — the host namespaces refs itself, or
mounts a second instance (`app.use(component, { name })`) for a static partition (e.g. web vs marketing
consent).

## Key design decisions

- **Append-only ledger is the proof (the core invariant):** `record`/`withdraw` only ever INSERT a new
  event into `consentEvents`; the only patch is the `superseded: true` flag on the event it replaces
  (prune bookkeeping — the decision, version, proof and time are never changed). Rows are deleted only
  by retention `prune` or `eraseSubject`. Immutability of the recorded decisions is what
  makes the ledger a defensible GDPR Art. 7(1) record; a withdrawal is a new `withdrawn` event, not an
  edit of the grant. The mutable `consentState` row is a derived projection, not the source of truth.

- **State projection is the O(1) gate:** every event overwrites exactly one `consentState` row per
  `(subjectRef, purpose)`, so `check` is a single indexed `unique()` read rather than a ledger scan. The
  two structures are deliberately split — ledger for proof, projection for speed.

- **Server-sourced time:** every handler stamps each event's `at` from `Date.now()` internally; no API
  surface accepts a caller-supplied timestamp. Ledger order and retention cannot be skewed by a client
  clock.

- **Withdrawal requires a live grant:** `withdraw` throws `NO_CONSENT` (nothing recorded) or
  `NOT_GRANTED` (current decision isn't `granted`) rather than appending a meaningless `withdrawn` event.
  Keeping the trail honest matters more than a silent no-op. A host that wants idempotent revoke calls
  `record(..., "withdrawn")` directly.

- **Versioned consent (the part that's easy to get wrong):** every decision carries a policy `version`;
  `check(requiredVersion)` returns `stale: true` (and `granted: false`) when a grant's `version` is not
  equal to `requiredVersion` — a string comparison, not version ordering, so a newer stored version is
  stale too — and a policy change re-prompts instead of silently honoring outdated consent.
  `defaultVersion` lets a host bump its policy version in one place.

- **Typed-generic opaque proof, never `v.any()` dumped raw:** `proof` rides through the single documented
  `jsonValue` alias and is narrowed to `TProof` by the host parser at the client boundary on both write
  and read when the host passes `proofValidator`; without one, the stored value is only typed as `TProof`. `subjectRef`/`purpose` are opaque host strings the component never
  inspects.

- **Prune is ledger-only + bounded + self-rescheduling, and keeps current proof:** `prune` reads up to
  `batch` ledger events (default 200) past their `at` cutoff per pass, only rows flagged
  `superseded: true` (via the `by_superseded_at` index; kept rows are never read), and deletes them:
  the newest event of each `(subjectRef, purpose)` pair is the proof behind the current decision
  (GDPR Art. 7(1)) and is never pruned. Rows written before the flag existed are checked once the old
  way (deleted unless newest, else flagged `superseded: false`). Every row read leaves the swept range,
  so no cursor is needed: a full page schedules the next one via `ctx.scheduler` (internal
  `pruneContinue`, which ignores a `cursor` left by an older version) until a page is not full. The
  `consentState` projection — the live gate — is NEVER pruned. Idempotent; the built-in daily cron
  drives it. Default retention 365 days (proof must survive an audit window).

- **Per-subject erasure:** `eraseSubject` deletes one subject's `consentState` rows (first, to close the
  gate) and its `consentEvents` by the `subjectRef` prefix of the existing indexes, in bounded
  self-rescheduling passes. It is the only path that deletes the projection.

- **Backend-only (no `./react` entry):** consent state is read through an ordinary reactive `useQuery`
  over the host's own re-exported `check`/`getState` refs — a dedicated hook would wrap the host's `api`
  with no added value, and consent proof is sensitive with server-side gating (no safe client surface).
  Explicit analysis decision (see README); re-run when a real management-surface consumer appears.

## Conventions

- Mutations in `mutations.ts`, queries in `queries.ts` (enforced by `convexNode` from `@vllnt/eslint-config/convex-node`).
- Explicit `args` + `returns` on every Convex function.
- Host data via typed generics / host validators — never `v.any()` dumps; `jsonValue` is the documented
  last resort for the stored opaque `proof`.
- 100% test coverage is BLOCKING (`vitest.config.mts` thresholds: statements, branches, functions, lines).
- Runtime deps: only official `@convex-dev/*` + `@vllnt/*`.

## Docs sync

| Changed | Update in the same commit |
|---------|--------------------------|
| Public API (record/withdraw/check/getState/getStatesForSubject/history/prune/eraseSubject signatures) | README `## API` table, `docs/API.md` (one heading per export), `llms.txt` summary |
| Config options / defaults (validators, defaultVersion, retention, batch) | README `## Limits and gotchas`, `docs/API.md` `Consent` / `ConsentOptions` / `prune` sections |
| Schema / tables / indexes | `docs/API.md` `## Data model`, Architecture above |
| Error codes | README `## Errors and fixes` table, `docs/API.md` → `## Error codes` table, `llms.txt` summary |
| `peerDependencies.convex` version | `llms.txt` context line (`convex@^X.Y.Z`), `docs/API.md` Compatibility line, README `## Compatibility` |
| Decisions / version-staleness / append-only semantics | `docs/API.md` mutation+query sections, Key design decisions above |
| Shipped docs set (`package.json` `files`: `docs/API.md`, `CHANGELOG.md`, `llms.txt`) | The `required` list in `scripts/test-package.mjs` (run by `pnpm build`, and so by CI) |
| Any change | `pnpm generate:llms` to validate the `llms.txt` index (no bundle is generated) |
| README, `llms.txt`, `docs/`, public exports or thrown error codes | `pnpm check:docs` (run by `pnpm lint`): the docs contract in `scripts/check-documentation.mjs` — README sections and order, install and first example in the first 40 lines, tagged code blocks, resolving relative links and anchors, every export (with TSDoc) and error code documented, shared Links block, footer and `llms.txt` Ecosystem block, no retired vllnt domain. `pnpm build` runs it again on the installed tarball, type-checks every README `ts` example against the built package and runs the README test example |

Grep old values before committing (e.g. after a `peerDependencies.convex` bump, `git grep "1.41.0"` → only the new range survives).

## Generated code

- Every `**/_generated/**` file is owned exclusively by Convex CLI codegen.
- Never create, edit, lint, or format generated files manually.
- Run `pnpm codegen` to regenerate them and commit the generated output unchanged.

## Foundation

This package follows @vllnt/typescript and @vllnt/eslint-config strictly. Never
turn off a tsconfig flag, add a local rule override or ignore, or use an inline
eslint config to get green. A disable comment is for one line, names the rule
and gives a reason (`// eslint-disable-next-line <rule> -- <why>`). If a rule is
wrong, fix it in @vllnt/eslint-config. `pnpm lint` and `pnpm typecheck` pass
with zero warnings.
