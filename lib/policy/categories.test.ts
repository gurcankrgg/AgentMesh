import assert from "node:assert/strict";
import test from "node:test";
import {
  CATEGORY_POLICY,
  allowsSettlement,
  describeCategoryStages,
  planTaskStages,
  resolveCategoryPolicy,
} from "./categories";
import { TaskCategorySchema, type TaskCategory } from "@/lib/types";

const CATEGORIES = TaskCategorySchema.options;

test("every category documents its stages", () => {
  for (const category of CATEGORIES) {
    const policy = CATEGORY_POLICY[category];
    assert.equal(policy.category, category);
    assert.ok(policy.stages.length >= 2, `${category} needs research and risk`);
    assert.deepEqual(policy.stages.slice(0, 2), ["research", "risk"]);
    assert.ok(policy.completionSummary.length > 0);
    assert.equal(describeCategoryStages(category).length, policy.stages.length);
  }
});

test("settlement is allowed for execution requests only", () => {
  for (const category of CATEGORIES) {
    const policy = CATEGORY_POLICY[category];
    if (category === "execution-request") {
      assert.equal(policy.settlement, "allowed");
      assert.deepEqual(policy.stages, ["research", "risk", "settlement"]);
    } else {
      assert.equal(policy.settlement, "forbidden");
      assert.ok(!policy.stages.includes("settlement"));
    }
  }
});

test("unknown categories fall back to the read-only policy", () => {
  const policy = resolveCategoryPolicy("settlement-request");
  assert.equal(policy.settlement, "forbidden");
  assert.equal(policy.outcome, "read-only");
  assert.deepEqual(policy.stages, ["research", "risk"]);
  assert.equal(allowsSettlement("settlement-request", "approved"), false);
  assert.equal(allowsSettlement(undefined, "approved"), false);
});

test("settlement requires an approved execution request", () => {
  assert.equal(allowsSettlement("execution-request", "approved"), true);
  assert.equal(allowsSettlement("execution-request", "rejected"), false);
  assert.equal(allowsSettlement("execution-request", undefined), false);
  assert.equal(allowsSettlement("research", "approved"), false);
  assert.equal(allowsSettlement("wallet-monitoring", "approved"), false);
});

test("an approved read-only category ends without settlement", () => {
  for (const category of CATEGORIES.filter((entry) => entry !== "execution-request")) {
    const plan = planTaskStages(category, "approved");
    assert.equal(plan.outcome, "read-only", category);
    assert.ok(!plan.stages.includes("settlement"), category);
    assert.match(plan.summary, /no payment/i);
  }
});

test("an approved execution request settles", () => {
  const plan = planTaskStages("execution-request", "approved");
  assert.equal(plan.outcome, "settled");
  assert.deepEqual(plan.stages, ["research", "risk", "settlement"]);
});

test("a rejected decision ends after evaluation for every category", () => {
  for (const category of CATEGORIES) {
    const plan = planTaskStages(category as TaskCategory, "rejected");
    assert.equal(plan.outcome, "rejected");
    assert.deepEqual(plan.stages, ["research", "risk"]);
    assert.match(plan.summary, /no payment/i);
  }
});
