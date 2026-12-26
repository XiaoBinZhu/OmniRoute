import { timingSafeEqual } from "node:crypto";
import { readNestBillingEvents } from "@/lib/db/nestBillingEvents";
import { nestBillingConfig } from "@/lib/nestBilling/config";

export async function GET(request: Request): Promise<Response> {
  const expected = Buffer.from(nestBillingConfig().edgeSecret);
  const provided = Buffer.from(request.headers.get("x-edge-secret") ?? "");
  const headers = { "cache-control": "no-store" };
  if (
    !expected.length ||
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  ) {
    return Response.json({ ok: false }, { status: 401, headers });
  }

  const params = new URL(request.url).searchParams;
  const after = Number(params.get("after") ?? 0);
  const anchor = params.get("anchor");
  const limit = Number(params.get("limit") ?? 100);
  if (
    !Number.isSafeInteger(after) ||
    after < 0 ||
    (after > 0 && !anchor) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 250
  ) {
    return Response.json({ ok: false }, { status: 400, headers });
  }
  const batch = readNestBillingEvents(after, anchor, limit);
  if (batch.cursorMismatch) {
    return Response.json({ ok: false, reason: "cursor_mismatch" }, { status: 409, headers });
  }
  return Response.json({ ok: true, ...batch }, { headers });
}
