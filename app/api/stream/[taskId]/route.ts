import { BACKEND_URL } from "@/lib/backend";

export async function GET(
  request: Request,
  context: { params: Promise<{ taskId: string }> }
) {
  const { taskId } = await context.params;

  /* Forward Last-Event-ID so the backend resumes strictly after the last
     event this client saw instead of replaying the whole task. */
  const headers: Record<string, string> = { Accept: "text/event-stream" };
  const lastEventId = request.headers.get("last-event-id");
  if (lastEventId) headers["Last-Event-ID"] = lastEventId;

  const upstream = await fetch(
    `${BACKEND_URL}/stream/${encodeURIComponent(taskId)}`,
    {
      headers,
      signal: request.signal,
    }
  );

  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
