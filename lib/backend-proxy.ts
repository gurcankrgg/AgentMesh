const JSON_DEADLINE_MS = 15_000;
const STREAM_CONNECT_DEADLINE_MS = 10_000;
const SESSION_COOKIE = "agentmesh_session";

/**
 * Only the AgentMesh session cookie crosses the proxy boundary. Other browser
 * cookies stay on the Next.js origin.
 */
export function sessionCookieHeader(request: Request): string | undefined {
  const pair = request.headers
    .get("cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`));
  const value = pair?.slice(SESSION_COOKIE.length + 1);
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? `${SESSION_COOKIE}=${value}` : undefined;
}

type LinkedSignal = {
  signal: AbortSignal;
  timedOut: () => boolean;
  clearDeadline: () => void;
  dispose: () => void;
};

function linkRequestSignal(request: Request, deadlineMs: number): LinkedSignal {
  const controller = new AbortController();
  let didTimeOut = false;
  const abortFromRequest = () => controller.abort(request.signal.reason);
  if (request.signal.aborted) abortFromRequest();
  else request.signal.addEventListener("abort", abortFromRequest, { once: true });

  const timer = setTimeout(() => {
    didTimeOut = true;
    controller.abort(new DOMException("Backend request timed out", "TimeoutError"));
  }, deadlineMs);

  return {
    signal: controller.signal,
    timedOut: () => didTimeOut,
    clearDeadline: () => clearTimeout(timer),
    dispose: () => {
      clearTimeout(timer);
      request.signal.removeEventListener("abort", abortFromRequest);
    },
  };
}

function json(data: unknown, status: number, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { status, headers: responseHeaders });
}

function requestWasCancelled(request: Request): Response | null {
  return request.signal.aborted ? new Response(null, { status: 499 }) : null;
}

function transportFailure(request: Request, timedOut: boolean): Response {
  const cancelled = requestWasCancelled(request);
  if (cancelled) return cancelled;
  return timedOut
    ? json({ error: "The AgentMesh backend timed out. Try again shortly." }, 504)
    : json({ error: "The AgentMesh backend is unavailable. Try again shortly." }, 503);
}

function renderRoutingFailure(upstream: Response): Response | null {
  const routing = upstream.headers.get("x-render-routing");
  if (upstream.status === 503 && routing === "suspend") {
    return json({ error: "The AgentMesh backend is waking up on Render. Try again shortly." }, 503, {
      "Retry-After": upstream.headers.get("retry-after") ?? "5",
    });
  }
  if (upstream.status === 404 && routing === "no-server") {
    return json({ error: "No AgentMesh backend is available at the configured service URL." }, 502);
  }
  return null;
}

async function normalizeJsonResponse(
  upstream: Response,
  request?: Request,
  timedOut?: () => boolean
): Promise<Response> {
  const routingFailure = renderRoutingFailure(upstream);
  if (routingFailure) return routingFailure;

  let data: unknown;
  try {
    data = await upstream.json();
  } catch {
    if (request?.signal.aborted) return requestWasCancelled(request)!;
    if (timedOut?.()) {
      return json({ error: "The AgentMesh backend timed out. Try again shortly." }, 504);
    }
    const status = upstream.ok ? 502 : upstream.status;
    const headers = new Headers();
    const retryAfter = upstream.headers.get("retry-after");
    if (retryAfter) headers.set("Retry-After", retryAfter);
    return json(
      { error: "The AgentMesh backend returned an invalid response. Try again shortly." },
      status,
      headers
    );
  }

  const headers = new Headers();
  const retryAfter = upstream.headers.get("retry-after");
  if (retryAfter) headers.set("Retry-After", retryAfter);
  const setCookies = upstream.headers.getSetCookie?.() ?? [];
  const single = upstream.headers.get("set-cookie");
  for (const cookie of setCookies.length > 0 ? setCookies : single ? [single] : []) {
    headers.append("set-cookie", cookie);
  }
  return json(data, upstream.status, headers);
}

export async function proxyJson(
  baseUrl: string,
  path: string,
  request: Request,
  init: RequestInit = {},
  deadlineMs = JSON_DEADLINE_MS
): Promise<Response> {
  const linked = linkRequestSignal(request, deadlineMs);
  try {
    const headers = new Headers(init.headers);
    const cookie = sessionCookieHeader(request);
    if (cookie) headers.set("Cookie", cookie);
    const upstream = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
      cache: "no-store",
      signal: linked.signal,
    });
    const response = await normalizeJsonResponse(upstream, request, linked.timedOut);
    const cancelled = requestWasCancelled(request);
    return cancelled ?? response;
  } catch {
    return transportFailure(request, linked.timedOut());
  } finally {
    linked.dispose();
  }
}

export async function proxyEventStream(
  baseUrl: string,
  path: string,
  request: Request,
  connectDeadlineMs = STREAM_CONNECT_DEADLINE_MS
): Promise<Response> {
  const linked = linkRequestSignal(request, connectDeadlineMs);
  let upstream: Response;
  try {
    const cookie = sessionCookieHeader(request);
    upstream = await fetch(`${baseUrl}${path}`, {
      headers: {
        Accept: "text/event-stream",
        ...(cookie ? { Cookie: cookie } : {}),
        ...(request.headers.get("last-event-id")
          ? { "Last-Event-ID": request.headers.get("last-event-id")! }
          : {}),
      },
      cache: "no-store",
      signal: linked.signal,
    });
  } catch {
    const failure = transportFailure(request, linked.timedOut());
    linked.dispose();
    return failure;
  }

  if (!upstream.ok) {
    try {
      return await normalizeJsonResponse(upstream, request, linked.timedOut);
    } finally {
      linked.dispose();
    }
  }
  const contentType = upstream.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    linked.dispose();
    await upstream.body?.cancel().catch(() => undefined);
    return json({ error: "The AgentMesh backend returned an invalid event stream." }, 502);
  }
  // The deadline only covers connecting and receiving response headers. A healthy SSE
  // stream can remain open indefinitely; the client request signal stays linked.
  linked.clearDeadline();
  if (!upstream.body) {
    linked.dispose();
    return json({ error: "The AgentMesh backend returned an empty event stream." }, 502);
  }

  const reader = upstream.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          linked.dispose();
          controller.close();
        } else {
          controller.enqueue(value);
        }
      } catch (error) {
        linked.dispose();
        controller.error(error);
      }
    },
    async cancel(reason) {
      linked.dispose();
      await reader.cancel(reason);
    },
  });

  return new Response(body, {
    status: upstream.status,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}