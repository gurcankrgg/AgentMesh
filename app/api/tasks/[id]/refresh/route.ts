import { NextResponse } from "next/server";
import { BACKEND_URL } from "@/lib/backend";

export async function POST(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  try {
    const res = await fetch(
      `${BACKEND_URL}/tasks/${encodeURIComponent(id)}/refresh`,
      { method: "POST", cache: "no-store" }
    );
    return NextResponse.json(await res.json(), { status: res.status });
  } catch (error) {
    console.error("[tasks] Could not refresh task status", error);
    return NextResponse.json(
      { error: "The AgentMesh backend is unavailable." },
      { status: 503 }
    );
  }
}
