import { NextResponse } from "next/server";
import { BACKEND_URL } from "@/lib/backend";

export async function DELETE(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  let upstream: Response;
  try {
    upstream = await fetch(
      `${BACKEND_URL}/payment-intents/${encodeURIComponent(id)}`,
      { method: "DELETE", cache: "no-store" }
    );
  } catch (error) {
    console.error("[payment-intents] Could not reach backend", error);
    return NextResponse.json({ cancelled: false }, { status: 503 });
  }

  const data = await upstream.json().catch(() => ({ cancelled: false }));
  return NextResponse.json(data, { status: upstream.status });
}
