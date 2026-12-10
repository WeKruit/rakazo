import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Logger } from "./types.js";

/** How often a service reports how busy its process was; one line per window. */
const WINDOW_MS = 60_000;

/**
 * Logs `process.health` once a minute: event-loop delay and CPU time spent in the window. A
 * request's time that is not database time (http.request.completed's http.duration_ms minus
 * db.ms) is the process waiting for its own turn; this says how long that wait was.
 */
export function reportProcessHealth(logger: Logger, windowMs = WINDOW_MS): () => void {
  const delay = monitorEventLoopDelay({ resolution: 20 });
  delay.enable();
  let cpu = process.cpuUsage();
  const timer = setInterval(() => {
    const used = process.cpuUsage(cpu);
    cpu = process.cpuUsage();
    logger.info("process.health", {
      eventLoopP50Ms: Math.round(delay.percentile(50) / 1e6),
      eventLoopP99Ms: Math.round(delay.percentile(99) / 1e6),
      eventLoopMaxMs: Math.round(delay.max / 1e6),
      cpuUserMs: Math.round(used.user / 1000),
      cpuSystemMs: Math.round(used.system / 1000),
      windowMs,
      rssMb: Math.round(process.memoryUsage.rss() / 1048576),
    });
    delay.reset();
  }, windowMs);
  timer.unref();
  return () => {
    clearInterval(timer);
    delay.disable();
  };
}
