import { config } from "dotenv";
import { pathToFileURL } from "node:url";
import { exitOnBadConfig } from "@/lib/config/load-env";
import { endpointConfig, executionConfig } from "@/lib/config/runtime";
import { StellarTestnetClient } from "@/lib/stellar/client";
import { discoverAgents } from "@/lib/stellar/registry";
import { analyzeToken } from "@/agents/research-alpha/skills";
import { scoreRisk } from "@/agents/risk-sentinel/skills";
import { createApp, type AppLifecycle } from "./app";
import { installShutdownSignals, ShutdownCoordinator } from "./shutdown";

config({ path: ".env.local" });
config();

let shuttingDown = false;

const app = createApp({
  providers: { discoverAgents, analyzeToken, scoreRisk },
  settle: async (input) => {
    const settings = executionConfig(process.env);
    const client = new StellarTestnetClient(settings.secret, settings.horizonUrl);
    return client.settleAndRecordAudit({
      ...input,
      destination: settings.destination,
      amountXlm: settings.amountXlm,
    });
  },
  isShuttingDown: () => shuttingDown,
});

export { app };

export function startServer(): void {
  exitOnBadConfig("backend", ["discovery", "endpoints"]);
  const { port } = endpointConfig(process.env);
  const server = app.listen(port, () =>
    console.log(`[server] AgentMesh Stellar Testnet backend on :${port}`)
  );
  const lifecycle = app.locals.lifecycle as AppLifecycle;
  const graceMs = Number(process.env.SHUTDOWN_GRACE_MS ?? 10_000);
  const coordinator = new ShutdownCoordinator({
    graceMs,
    closeServer: (callback) => server.close(callback),
    closeStreams: lifecycle.closeStreams,
    activeWork: () => lifecycle.activeWork(),
  });

  let exitStarted = false;
  installShutdownSignals(
    () => {
      shuttingDown = true;
      return coordinator.shutdown();
    },
    (code) => {
      if (exitStarted) return;
      exitStarted = true;
      process.exit(code);
    }
  );
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) startServer();
