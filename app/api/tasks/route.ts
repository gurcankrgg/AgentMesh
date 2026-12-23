import { NextResponse } from "next/server";
import { BACKEND_URL } from "@/lib/backend";

async function proxyTasks(init: RequestInit) {
  let upstream: Response;
  try {
    upstream = await fetch(`${BACKEND_URL}/tasks`, init);
  } catch (error) {
    console.error("[tasks] Could not reach backend", error);
    return NextResponse.json(
      { error: "The AgentMesh backend is unavailable. For local development, run pnpm server:dev." },
      { status: 503 }
    );
  }

  const renderRouting = upstream.headers.get("x-render-routing");
  if (upstream.status === 503 && renderRouting === "suspend") {
    return NextResponse.json(
      { error: "The AgentMesh backend is suspended on Render." },
      { status: 503 }
    );
  }
  if (upstream.status === 404 && renderRouting === "no-server") {
    return NextResponse.json(
      { error: "Render has no service at the configured AgentMesh backend URL." },
      { status: 502 }
    );
  }

  try {
    const data = await upstream.json();
    return NextResponse.json(data, { status: upstream.status });
  } catch {
    console.error("[tasks] Invalid response from backend", {
      status: upstream.status,
      contentType: upstream.headers.get("content-type"),
    });
    if (upstream.status === 503) {
      return NextResponse.json(
        { error: "The AgentMesh backend is temporarily unavailable." },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { error: "The AgentMesh backend returned an invalid response." },
      { status: 502 }
    );
  }
}

export async function GET() {
  return proxyTasks({ cache: "no-store" });
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const headers = new Headers({ "Content-Type": "application/json" });
  const idempotencyKey = request.headers.get("Idempotency-Key");
  if (idempotencyKey !== null) headers.set("Idempotency-Key", idempotencyKey);
  return proxyTasks({
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}
