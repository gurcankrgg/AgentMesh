import { NextResponse } from "next/server";
import { BACKEND_URL } from "@/lib/backend";

export async function POST() {
  let upstream: Response;
  try {
    upstream = await fetch(`${BACKEND_URL}/payment-intents/preview`, {
      method: "POST",
      cache: "no-store",
    });
  } catch (error) {
    console.error("[payment-intents] Could not reach backend", error);
    return NextResponse.json(
      {
        error: "backend_unavailable",
        message:
          "The AgentMesh backend is unavailable. For local development, run pnpm server:dev.",
      },
      { status: 503 }
    );
  }

  const data = await upstream.json().catch(() => null);
  if (!data) {
    return NextResponse.json(
      {
        error: "invalid_backend_response",
        message: "The AgentMesh backend returned an invalid response.",
      },
      { status: 502 }
    );
  }
  return NextResponse.json(data, { status: upstream.status });
}
