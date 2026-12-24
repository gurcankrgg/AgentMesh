import { NextResponse } from "next/server";
import { BACKEND_URL } from "@/lib/backend";

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    const upstream = await fetch(`${BACKEND_URL}/tasks/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      cache: "no-store",
    });
    return NextResponse.json(await upstream.json(), { status: upstream.status });
  } catch (error) {
    console.error("[cancel] Could not reach backend", error);
    return NextResponse.json({ error: "The AgentMesh backend is unavailable." }, { status: 503 });
  }
}
