import { BACKEND_URL } from "@/lib/backend";
import { proxyJson } from "@/lib/backend-proxy";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  const headers = new Headers();
  const token = request.headers.get("X-Cancel-Token");
  if (token !== null) headers.set("X-Cancel-Token", token);
  return proxyJson(BACKEND_URL, `/tasks/${encodeURIComponent(id)}/cancel`, request, {
    method: "POST",
    headers,
  });
}
