import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer, type AddressInfo } from "node:net";
import test from "node:test";
import express, { type Request } from "express";
import { chromium, type Browser, type BrowserContext } from "playwright";
import type {
  CoordinationEvent,
  ExecutionResult,
  Task,
  TaskCreateInput,
} from "@/lib/types";

type FixtureRecord = {
  task: Task;
  events: CoordinationEvent[];
  execution: ExecutionResult | null;
  owner: string;
  clients: Set<(event: CoordinationEvent) => void>;
};

function fixtureServer() {
  const app = express();
  const records = new Map<string, FixtureRecord>();
  const revokedOwners = new Set<string>();
  const scheduled = new Set<ReturnType<typeof setTimeout>>();
  let acceptingTasks = true;
  app.use(express.json());

  function ownerOf(req: Request): string | undefined {
    return req.headers.cookie
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith("agentmesh_session="))
      ?.slice("agentmesh_session=".length);
  }

  function recordFor(req: Request, id: string): FixtureRecord | undefined {
    const record = records.get(id);
    const owner = ownerOf(req);
    return record && owner && !revokedOwners.has(owner) && record.owner === owner
      ? record
      : undefined;
  }

  app.get("/tasks", (req, res) => {
    const owner = ownerOf(req);
    res.json({
      tasks: owner
        && !revokedOwners.has(owner)
        ? [...records.values()].filter((record) => record.owner === owner).map((record) => record.task)
        : [],
    });
  });

  app.post("/tasks", (req, res) => {
    if (!acceptingTasks) {
      return res.status(503).json({ error: "The AgentMesh backend is unavailable." });
    }
    const input = req.body as TaskCreateInput;
    let owner = ownerOf(req);
    if (!owner || revokedOwners.has(owner)) {
      owner = randomBytes(24).toString("base64url");
      res.setHeader(
        "Set-Cookie",
        `agentmesh_session=${owner}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`
      );
    }
    const createdAt = new Date().toISOString();
    const id = randomBytes(5).toString("hex");
    const task: Task = {
      ...input,
      id,
      status: "submitted",
      createdAt,
      updatedAt: createdAt,
      participants: [],
    };
    const initialEvent: CoordinationEvent = {
      id: `${id}-submitted`,
      taskId: id,
      type: "task.submitted",
      timestamp: createdAt,
      layer: "system",
      payloadPreview: "Fixture task accepted",
    };
    records.set(id, {
      task,
      events: [initialEvent],
      execution: null,
      owner,
      clients: new Set(),
    });
    return res.status(201).json({ task });
  });

  app.post("/session/revoke", (req, res) => {
    const owner = ownerOf(req);
    if (owner) revokedOwners.add(owner);
    res.setHeader(
      "Set-Cookie",
      "agentmesh_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"
    );
    return res.status(204).end();
  });

  app.get("/tasks/:id/receipt", (req, res) => {
    const record = recordFor(req, req.params.id);
    if (!record) return res.status(404).json({ error: "not_found" });
    if (!record.execution) return res.status(404).json({ error: "receipt_not_found" });
    return res.json({ execution: record.execution });
  });

  app.get("/tasks/:id", (req, res) => {
    const record = recordFor(req, req.params.id);
    if (!record) return res.status(404).json({ error: "not_found" });
    return res.json({
      task: record.task,
      events: record.events,
      execution: record.execution,
    });
  });

  app.get("/stream/:taskId", (req, res) => {
    const record = recordFor(req, req.params.taskId);
    if (!record) return res.status(404).json({ error: "not_found" });
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    const send = (event: CoordinationEvent) => res.write(`data: ${JSON.stringify(event)}\n\n`);
    record.events.forEach(send);
    record.clients.add(send);

    const approved = !record.task.prompt.toLowerCase().includes("reject");
    const eventTypes: CoordinationEvent["type"][] = [
      "discovery.completed",
      "skill.invoked",
      "skill.responded",
      "skill.invoked",
      "skill.responded",
      ...(approved
        ? ["stellar.authorized", "execution.requested", "execution.confirmed", "audit.recorded"] as const
        : []),
      "task.completed",
    ];
    let index = 0;
    let timer: ReturnType<typeof setTimeout>;
    const publishNext = () => {
      if (index >= eventTypes.length) return;
      const type = eventTypes[index++];
      const event: CoordinationEvent = {
        id: `${record.task.id}-${index}`,
        taskId: record.task.id,
        type,
        timestamp: new Date().toISOString(),
        layer: type.startsWith("stellar") || type.startsWith("execution") || type === "audit.recorded"
          ? "stellar"
          : "system",
        ...(type === "skill.responded" && index === 5
          ? {
              skill: "score_risk",
              data: {
                risk_score: approved ? 8 : 2,
                decision: approved ? "approved" : "rejected",
                rationale: approved ? "Fixture approved the task." : "Fixture rejected the task.",
              },
            }
          : {}),
        ...(type === "execution.confirmed"
          ? {
              data: {
                operationId: "audit.browser-fixture",
                txHash: "fixture-transaction-hash",
                ledger: 456,
                feeCharged: "100",
                logs: ["payment 0.0000001 XLM", "audit key audit.browser-fixture"],
              },
            }
          : {}),
        ...(type === "audit.recorded"
          ? { data: { auditKey: "audit.browser-fixture", txHash: "fixture-transaction-hash" } }
          : {}),
      };
      if (type === "discovery.completed") record.task.status = "discovering";
      if (type === "skill.invoked") record.task.status = "coordinating";
      if (type === "skill.responded" && event.data?.decision) {
        record.task.riskScore = event.data.risk_score as number;
        record.task.riskDecision = event.data.decision as "approved" | "rejected";
        record.task.finalSummary = event.data.rationale as string;
      }
      if (type === "execution.requested") record.task.status = "execution-pending";
      if (type === "execution.confirmed") {
        record.task.status = "execution-complete";
        record.task.executionTxHash = "fixture-transaction-hash";
        record.task.executionLedger = 456;
        record.execution = {
          taskId: record.task.id,
          operationId: "audit.browser-fixture",
          status: "succeeded",
          txHash: "fixture-transaction-hash",
          ledger: 456,
          feeCharged: "100",
          chain: "stellar-testnet",
          startedAt: event.timestamp,
          completedAt: event.timestamp,
          logs: ["payment 0.0000001 XLM", "audit key audit.browser-fixture"],
        };
      }
      if (type === "audit.recorded") record.task.auditKey = "audit.browser-fixture";
      if (type === "task.completed") record.task.status = "execution-complete";
      record.task.updatedAt = event.timestamp;
      record.events.push(event);
      record.clients.forEach((client) => client(event));
      timer = setTimeout(publishNext, 35);
      scheduled.add(timer);
    };
    timer = setTimeout(publishNext, 35);
    scheduled.add(timer);

    res.on("close", () => {
      clearTimeout(timer);
      scheduled.delete(timer);
      record.clients.delete(send);
    });
    return undefined;
  });

  return {
    app,
    setAvailable(available: boolean) {
      acceptingTasks = available;
    },
    async close() {
      scheduled.forEach(clearTimeout);
      scheduled.clear();
    },
  };
}

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve()))
  );
  return port;
}

async function waitForNext(url: string, process: ChildProcess, getOutput: () => string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (process.exitCode !== null) {
      throw new Error(`Next.js exited before becoming ready:\n${getOutput()}`);
    }
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // The production server is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Next.js did not become ready:\n${getOutput()}`);
}

async function stopChild(child: ChildProcess) {
  if (child.exitCode !== null || child.killed) return;
  child.kill("SIGTERM");
  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    once(child, "exit"),
    new Promise((resolve) => {
      timeout = setTimeout(resolve, 5000);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}

test("production browser journey stays local and covers approval, rejection, history, isolation, outage, and recovery", async (t) => {
  const root = process.cwd();
  await readFile(join(root, ".next", "BUILD_ID"), "utf8");

  const fixture = fixtureServer();
  const backend = fixture.app.listen(0, "127.0.0.1");
  await once(backend, "listening");
  const backendAddress = backend.address() as AddressInfo;
  const port = await freePort();
  const appUrl = `http://127.0.0.1:${port}`;
  const output: string[] = [];
  const next = spawn(
    process.execPath,
    [join(root, "node_modules", "next", "dist", "bin", "next"), "start", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        NODE_ENV: "production",
        NEXT_TELEMETRY_DISABLED: "1",
        BACKEND_URL: `http://127.0.0.1:${backendAddress.port}`,
        PORT: String(port),
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  next.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  next.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));

  let browser: Browser | undefined;
  const contexts: BrowserContext[] = [];
  const externalRequests: string[] = [];
  const browserRequests: string[] = [];
  const traceDirectory = join(root, "test-results");
  const tracePath = join(traceDirectory, "task-journey-failure.zip");
  let tracingContext: BrowserContext | undefined;
  let failed = false;
  t.after(async () => {
    if (tracingContext) {
      if (failed) {
        await mkdir(traceDirectory, { recursive: true });
        await tracingContext.tracing.stop({ path: tracePath });
      } else {
        await tracingContext.tracing.stop();
      }
    }
    await Promise.all(contexts.map((context) => context.close()));
    await browser?.close();
    await fixture.close();
    backend.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      backend.close((error) => (error ? reject(error) : resolve()))
    );
    await stopChild(next);
  });

  try {
    await waitForNext(`${appUrl}/dashboard`, next, () => output.join(""));
    browser = await chromium.launch({ headless: true });

    const ownerContext = await browser.newContext();
    contexts.push(ownerContext);
    tracingContext = ownerContext;
    await ownerContext.tracing.start({ screenshots: true, snapshots: true, sources: true });
    await ownerContext.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      browserRequests.push(url.href);
      if (url.protocol === "data:" || url.protocol === "blob:" || url.origin === appUrl) {
        await route.continue();
      } else {
        externalRequests.push(url.href);
        await route.abort();
      }
    });

    const page = await ownerContext.newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(`${appUrl}/dashboard`);
    await page.getByLabel("Title").fill("Approved browser journey");
    await page.getByLabel("Task prompt").fill("Approve this deterministic fixture task.");
    await page.getByRole("button", { name: "Dispatch to agents" }).click();
    await page.waitForURL(/\/tasks\/[a-f0-9]+$/);
    const approvedTaskUrl = page.url();
    await page.getByText("Task complete", { exact: true }).waitFor();
    await page.getByText("Fixture approved the task.").waitFor();
    await page.getByText("Confirmed", { exact: true }).waitFor();
    await page.getByText(/^operation audit\.browser-fixture$/).waitFor();
    const sessionCookie = (await ownerContext.cookies()).find(
      (cookie) => cookie.name === "agentmesh_session"
    );
    assert.ok(sessionCookie);
    assert.equal(sessionCookie.httpOnly, true);
    assert.equal(sessionCookie.sameSite, "Lax");
    const receipt = await page.evaluate(async (id) => {
      const response = await fetch(`/api/tasks/${id}/receipt`);
      return { status: response.status, body: await response.json() };
    }, page.url().split("/").at(-1)!);
    assert.equal(receipt.status, 200);
    assert.equal(receipt.body.execution.ledger, 456);

    const otherContext = await browser.newContext();
    contexts.push(otherContext);
    await otherContext.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === "data:" || url.protocol === "blob:" || url.origin === appUrl) {
        await route.continue();
      } else {
        externalRequests.push(url.href);
        await route.abort();
      }
    });
    const otherPage = await otherContext.newPage();
    otherPage.setDefaultTimeout(10_000);
    await otherPage.goto(`${appUrl}/tasks`);
    await otherPage.getByText("No tasks yet.").waitFor();
    const taskId = approvedTaskUrl.split("/").at(-1)!;
    const directTask = await otherPage.evaluate(async (id) => {
      const response = await fetch(`/api/tasks/${id}`);
      return response.status;
    }, taskId);
    const directStream = await otherPage.evaluate(async (id) => {
      const response = await fetch(`/api/stream/${id}`);
      return response.status;
    }, taskId);
    assert.equal(directTask, 404);
    assert.equal(directStream, 404);

    await page.goto(`${appUrl}/tasks`);
    await page.getByText("Approved browser journey").waitFor();
    await page.locator(`a[href="/tasks/${taskId}"]`).click();
    await page.getByText("Task complete", { exact: true }).waitFor();

    await page.on("dialog", (dialog) => dialog.accept());
    await page.goto(`${appUrl}/tasks`);
    await page.getByRole("button", { name: "Forget this browser" }).click();
    await page.getByText("No tasks yet.").waitFor();
    assert.equal(
      await page.evaluate(async (id) => (await fetch(`/api/tasks/${id}`)).status, taskId),
      404
    );

    await page.goto(`${appUrl}/dashboard`);
    await page.getByLabel("Title").fill("Rejected browser journey");
    await page.getByLabel("Task prompt").fill("Reject this deterministic fixture task.");
    await page.getByRole("button", { name: "Dispatch to agents" }).click();
    await page.waitForURL(/\/tasks\/[a-f0-9]+$/);
    await page.getByText("Task complete", { exact: true }).waitFor();
    await page.getByText("Fixture rejected the task.").waitFor();
    await page.getByText("Task completed without a Stellar transaction.").waitFor();
    assert.equal(await page.getByText("Confirmed", { exact: true }).count(), 0);

    fixture.setAvailable(false);
    await page.goto(`${appUrl}/dashboard`);
    await page.getByLabel("Title").fill("Recovered browser journey");
    await page.getByLabel("Task prompt").fill("Recover after the local fixture outage.");
    await page.getByRole("button", { name: "Dispatch to agents" }).click();
    await page.getByRole("alert").getByText("The AgentMesh backend is unavailable.").waitFor();
    fixture.setAvailable(true);
    await page.getByRole("button", { name: "Dispatch to agents" }).click();
    await page.waitForURL(/\/tasks\/[a-f0-9]+$/);
    await page.getByText("Task complete", { exact: true }).waitFor();

    assert.deepEqual(externalRequests, []);
    assert.equal(
      browserRequests.some((url) => url.includes(sessionCookie.value)),
      false
    );
  } catch (error) {
    failed = true;
    throw error;
  }
});
