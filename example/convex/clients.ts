import { Consent } from "../../src/client";

import { components } from "./_generated/api";

/**
 * Host-app wrappers. The host owns auth: resolve identity here, then pass an
 * opaque `subjectRef`, a `purpose` key, and opaque `proof` into the client. Time
 * is server-sourced inside the component — there is no `at` override to pass.
 */
export const consent = new Consent<string | { policyHash: string }>(
  components.consent,
);

/** A second client on the named `marketing` mount — proves mount-safe isolation. */
export const marketing = new Consent(components.marketing);

/**
 * A strict client that validates proof against a host parser and pins a default
 * policy version — proves the `proofValidator` boundary and `defaultVersion`.
 */
export const strict = new Consent<{ policyHash: string }>(components.consent, {
  defaultVersion: "2024-policy",
  proofValidator: (value) => {
    if (
      typeof value !== "object" ||
      value === null ||
      typeof (value as { policyHash?: unknown }).policyHash !== "string"
    ) {
      throw new Error("invalid proof: expected { policyHash: string }");
    }
    // Return only the known field: the validator's output is what gets stored.
    return { policyHash: (value as { policyHash: string }).policyHash };
  },
});
