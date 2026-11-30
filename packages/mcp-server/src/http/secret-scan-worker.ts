/**
 * secret-scan-worker.ts — runs the import's secret scan OFF the hosted server's event loop
 * (W2 review, fix round 1). A staged file can be up to 8 MB; scanning that synchronously
 * blocks every other request for hundreds of ms (measured, see the lane report). The
 * import posts { id, text, format } here and gets the scrub result (or ok:false) back.
 * Pure: no file system, no network — only core's fail-closed scrubSecretsStrict.
 */
import { parentPort } from "node:worker_threads";
import { scrubSecretsStrict, type SecretScrubFormat } from "agent-recall-core";

interface ScanRequest { id: number; text: string; format: SecretScrubFormat }

parentPort?.on("message", (m: ScanRequest) => {
  try {
    const r = scrubSecretsStrict(m.text, m.format);
    parentPort?.postMessage({ id: m.id, ok: true, content: r.content, redactedCount: r.redactedCount });
  } catch {
    parentPort?.postMessage({ id: m.id, ok: false });
  }
});
