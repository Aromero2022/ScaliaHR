import { loadConfig } from "./config.js";
import { log } from "./log.js";
import { startOutboxRelay } from "./relay.js";
import { startStorageSweep } from "./storage-sweep.js";
import { startWorker } from "./worker.js";

const boss = await startWorker(loadConfig());
// D59: the service relays the outbox; tests start the relay only where they need it.
const relay = startOutboxRelay(boss);
// D75 (PR 7a): asks for a storage.sweep at start and every hour.
const sweep = startStorageSweep(boss);
log("info", "worker.started");

let stopping = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (stopping) return;
  stopping = true;
  log("info", "worker.stopping", { signal });
  await relay.stop();
  sweep.stop();
  await boss.stop({ graceful: true, timeout: 30_000 });
  process.exit(0);
}

process.on("SIGTERM", (signal) => void shutdown(signal));
process.on("SIGINT", (signal) => void shutdown(signal));
