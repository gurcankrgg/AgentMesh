import { BACKEND_URL } from "@/lib/backend";
import { proxyJson } from "@/lib/backend-proxy";

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const { id } = await context.params;
  return proxyJson(BACKEND_URL, `/tasks/${encodeURIComponent(id)}/refresh`, request, {
    method: "POST",
  });
}
