import { NextResponse } from "next/server";
import { BACKEND_URL } from "@/lib/backend";

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;

  let res: Response;
  try {
    res = await fetch(`${BACKEND_URL}/tasks/${encodeURIComponent(id)}`, {
      cache: "no-store",
    });
  } catch (error) {
    console.error("[task] Could not reach backend", error);
    return NextResponse.json({ error: "backend_unavailable" }, { status: 503 });
  }

  if (res.status === 404) {
    return NextResponse.json({ error: "not_found" }, { status: 404 });
  }
  if (res.status === 401 || res.status === 403) {
    return NextResponse.json({ error: "denied" }, { status: res.status });
  }
  if (!res.ok) {
    return NextResponse.json({ error: "upstream_error" }, { status: 502 });
  }

  try {
    const data = await res.json();
    return NextResponse.json(data);
  } catch {
    return NextResponse.json({ error: "invalid_response" }, { status: 502 });
  }
}
