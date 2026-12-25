import { NextResponse } from "next/server";
import { BACKEND_URL } from "@/lib/backend";
import { sessionCookieHeader } from "@/lib/backend-proxy";

export async function POST(request: Request) {
  try {
    const cookie = sessionCookieHeader(request);
    const upstream = await fetch(`${BACKEND_URL}/session/revoke`, {
      method: "POST",
      headers: cookie ? { Cookie: cookie } : undefined,
    });
    const response = new NextResponse(null, { status: upstream.status });
    const setCookie = upstream.headers.get("set-cookie");
    if (setCookie) response.headers.set("set-cookie", setCookie);
    return response;
  } catch {
    return NextResponse.json(
      { error: "The AgentMesh backend is unavailable." },
      { status: 503 }
    );
  }
}
