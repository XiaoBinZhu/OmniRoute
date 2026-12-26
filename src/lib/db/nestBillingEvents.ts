import { randomUUID } from "node:crypto";
import { getDbInstance } from "./core";

export type NestBillingEventKind = "admitted" | "settlement";
export type NestBillingDelivery = "push" | "pull";

export function saveNestBillingEvent(
  ticket: string,
  kind: NestBillingEventKind,
  delivery: NestBillingDelivery,
  payload: string
) {
  const db = getDbInstance();
  db.prepare(
    `INSERT INTO nest_billing_events (id, ticket, kind, delivery, created_at, payload)
     VALUES (?, ?, ?, COALESCE(
       (SELECT delivery FROM nest_billing_events WHERE ticket = ? AND kind = 'admitted'), ?
     ), ?, ?) ON CONFLICT (ticket, kind) DO NOTHING`
  ).run(randomUUID(), ticket, kind, ticket, delivery, new Date().toISOString(), payload);

  const event = db
    .prepare("SELECT id, delivery, payload FROM nest_billing_events WHERE ticket = ? AND kind = ?")
    .get(ticket, kind) as { id: string; delivery: NestBillingDelivery; payload: string };

  if (event.payload !== payload) {
    throw new Error("Conflicting Nest billing event for the same ticket");
  }
  return event;
}

export function stageNestBillingSettlement(
  ticket: string,
  delivery: NestBillingDelivery,
  payload: string,
  delayMs: number
) {
  const db = getDbInstance();
  return db.transaction(() => {
    const event = saveNestBillingEvent(ticket, "settlement", delivery, payload);
    if (event.delivery === "push") {
      const now = Date.now();
      db.prepare(
        `INSERT INTO nest_billing_outbox
           (id, created_at, ticket, payload, attempts, status, next_attempt_at)
         VALUES (?, ?, ?, ?, 0, 'pending', ?) ON CONFLICT (id) DO NOTHING`
      ).run(
        event.id,
        new Date(now).toISOString(),
        ticket,
        payload,
        new Date(now + delayMs).toISOString()
      );
    }
    return event;
  })();
}

export function updateNestBillingDelivery(
  id: string,
  status: "pending" | "sent" | "dead",
  httpStatus: number | null,
  detail?: string
): void {
  getDbInstance()
    .prepare(
      `UPDATE nest_billing_outbox SET status = ?, last_status = ?, last_error = ?
      WHERE id = ? AND status = 'pending'`
    )
    .run(status, httpStatus, detail?.slice(0, 1000) ?? null, id);
}

export function readNestBillingEvents(after: number, anchor: string | null, limit: number) {
  const db = getDbInstance();
  return db.transaction(() => {
    db.prepare(
      "INSERT INTO nest_billing_event_source (singleton, id) VALUES (1, ?) ON CONFLICT DO NOTHING"
    ).run(randomUUID());
    const { id: source } = db
      .prepare("SELECT id FROM nest_billing_event_source WHERE singleton = 1")
      .get() as { id: string };
    if (
      after > 0 &&
      !db
        .prepare("SELECT 1 FROM nest_billing_events WHERE sequence = ? AND id = ?")
        .get(after, anchor)
    ) {
      return { source, cursorMismatch: true as const };
    }
    const rows = db
      .prepare(
        `SELECT sequence, id, kind, delivery, created_at AS createdAt, payload
         FROM nest_billing_events WHERE sequence > ? ORDER BY sequence LIMIT ?`
      )
      .all(after, limit);
    return { source, rows };
  })();
}
