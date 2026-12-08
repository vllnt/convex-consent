import { convexTest } from "convex-test";
import { expect, test } from "vitest";

import { register } from "../../src/test";

import { api } from "./_generated/api";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");

test("register accepts a host schema with its own tables and named mounts", async () => {
  const t = convexTest(schema, modules);
  register(t);
  register(t, "other");

  await t.run(async (ctx) => {
    await ctx.db.insert("purposes", { key: "analytics", requiredVersion: "1" });
  });
  await t.mutation(api.mutations.record, {
    decision: "granted",
    purpose: "analytics",
    subjectRef: "user_1",
    version: "1",
  });

  const gate = await t.query(api.queries.check, {
    purpose: "analytics",
    requiredVersion: "1",
    subjectRef: "user_1",
  });
  expect(gate.granted).toBe(true);
  const purposes = await t.run((ctx) => ctx.db.query("purposes").collect());
  expect(purposes).toHaveLength(1);
});
