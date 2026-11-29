import test from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./harness.mjs";

const P = "0783346c-ea2d-4fda-bda3-79d17fcaf768";

test("check_limosa_compliance reports incomplete posted workers instead of an empty list (demo test #1)", async () => {
  const h = await startHarness({
    // /limosa/audit is declaration history: empty for a project never declared
    [`GET /limosa/audit`]: () => [200, []],
    [`GET /limosa/batch`]: ({ query }) => [200, query.projectId === P ? { projectId: P, count: 2, workers: [
      { workerUserId: "w1", name: "Piotr Szymański", required: true, complete: false, missing: ["worker.a1 (EXPIRED 2026-11-20)"], a1: { status: "EXPIRED", blocking: true, expiryDate: "2026-11-20" }, warnings: [] },
      { workerUserId: "w2", name: "Adam Dąbrowski", required: true, complete: true, missing: [], a1: { status: "EXPIRES_DURING_POSTING", blocking: false, expiryDate: "2026-12-15" }, warnings: ["A1 expires on 2026-12-15"] },
    ] } : { workers: [] }],
  });
  try {
    const r = await h.call("check_limosa_compliance", { projectId: P });
    assert.equal(r.isError, false);
    assert.equal(r.data.verdict, "NOT_READY");
    assert.equal(r.data.workers.length, 2);
    assert.equal(r.data.summary.a1Blocking, 1);
    assert.deepEqual(r.data.workers[0].missing, ["worker.a1 (EXPIRED 2026-11-20)"]);
    assert.equal(r.data.workers[1].warnings.length, 1);
  } finally { h.close(); }
});

test("an empty result only means nobody is posted", async () => {
  const h = await startHarness({
    [`GET /limosa/batch`]: () => [200, { workers: [{ workerUserId: "w3", name: "Jan Peeters", required: false, complete: true, missing: [], reason: "DOMESTIC_ASSIGNMENT" }] }],
  });
  try {
    const r = await h.call("check_limosa_compliance", { projectId: P });
    assert.equal(r.data.verdict, "NO_POSTED_WORKERS");
    assert.equal(r.data.summary.postingRequired, 0);
  } finally { h.close(); }
});
