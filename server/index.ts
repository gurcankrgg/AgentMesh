import { config } from "dotenv";
import { createApp } from "./app";

config({ path: ".env.local" });
config();

const app = createApp();
const port = process.env.PORT ?? 4000;
app.listen(port, () =>
  console.log(`[server] AgentMesh Stellar Testnet backend on :${port}`)
);
