import { appHome, exec } from "herdr";

// Shared by the panel and status copies of this mod; never persisted.
let cached = null, fetchedAt = 0, pending = null, pendingAt = 0, generation = 0;
// A fetch can't take longer than the exec timeout. Older ones were stranded by a
// mod reload (this module's state outlives the copies that started them) and
// never settle, so start over rather than wait on them forever.
const STALE_MS = 70000;
export function invalidateAgenda() { cached = null; fetchedAt = 0; pending = null; generation++; }
export async function agenda(force = false) {
  if (pending && Date.now() - pendingAt < STALE_MS) return pending;
  if (!force && cached && Date.now() - fetchedAt < 300000) return cached;
  const currentGeneration = generation;
  const request = (async () => {
    const result = await exec("node", [appHome() + "/mods/calendar/agenda.cjs"], { timeout: 60000 });
    if (result.code !== 0) throw new Error("Could not load calendar. Check your connection and try again.");
    const data = JSON.parse(result.stdout);
    if (generation === currentGeneration) { cached = data; fetchedAt = Date.now(); }
    return data;
  })();
  pending = request; pendingAt = Date.now();
  try { return await request; } finally { if (pending === request) pending = null; }
}
