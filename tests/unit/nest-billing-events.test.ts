import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { nestPreflight, nestSettle } from "../../src/lib/nestBilling/client.ts";
import { readNestBillingEvents, saveNestBillingEvent } from "../../src/lib/db/nestBillingEvents.ts";

test("pull settles locally, preserves the admission delivery mode and requires a cursor anchor", async () => {
  const ticket = randomUUID();
  const requestId = randomUUID();
  const before = readNestBillingEvents(0, null, 250);
  assert.ok(before.rows);
  const initial = (before.rows as Array<{ sequence: number; id: string }>).at(-1);
  saveNestBillingEvent(ticket, "admitted", "pull", JSON.stringify({ billingRequestId: requestId }));

  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async () => assert.fail("settlement made a network request in pull mode");
  try {
    const input = {
      ticket,
      billingRequestId: requestId,
      status: 200,
      usage: { promptTokens: 7, completionTokens: 3, totalTokens: 10 },
      durationMs: 50,
    };
    assert.deepEqual(await nestSettle(input), { ok: true });
    assert.deepEqual(await nestSettle(input), { ok: true });
  } finally {
    globalThis.fetch = fetchBefore;
  }

  const batch = readNestBillingEvents(initial?.sequence ?? 0, initial?.id ?? null, 10);
  assert.equal(batch.source, before.source);
  const rows = batch.rows as Array<{
    sequence: number;
    id: string;
    kind: string;
    delivery: string;
  }>;
  assert.deepEqual(
    rows.map(({ kind, delivery }) => [kind, delivery]),
    [
      ["admitted", "pull"],
      ["settlement", "pull"],
    ]
  );
  assert.equal(readNestBillingEvents(rows[1].sequence, randomUUID(), 10).cursorMismatch, true);
  assert.deepEqual(readNestBillingEvents(rows[1].sequence, rows[1].id, 10).rows, []);
});

test("pull preflight requires confirmation that Nest can apply settlements", async () => {
  const before = {
    enabled: process.env.NEST_BILLING_ENABLED,
    delivery: process.env.NEST_BILLING_SETTLEMENT_MODE,
    fetch: globalThis.fetch,
  };
  process.env.NEST_BILLING_ENABLED = "1";
  process.env.NEST_BILLING_SETTLEMENT_MODE = "pull";
  const input = { key: "sk-local-fixture", model: "test-model", stream: false };
  try {
    globalThis.fetch = async (_url, init) => {
      assert.equal(new Headers(init?.headers).get("x-nest-settlement-mode"), "pull");
      return Response.json({ ticket: randomUUID() });
    };
    assert.equal((await nestPreflight(input)).ok, false);
    globalThis.fetch = async () => Response.json({ ticket: randomUUID(), settlementMode: "pull" });
    assert.equal((await nestPreflight(input)).ok, true);
  } finally {
    globalThis.fetch = before.fetch;
    if (before.enabled === undefined) delete process.env.NEST_BILLING_ENABLED;
    else process.env.NEST_BILLING_ENABLED = before.enabled;
    if (before.delivery === undefined) delete process.env.NEST_BILLING_SETTLEMENT_MODE;
    else process.env.NEST_BILLING_SETTLEMENT_MODE = before.delivery;
  }
});
