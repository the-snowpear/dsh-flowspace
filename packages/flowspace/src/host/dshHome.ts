import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Match published DSH rc.3, reading the environment at each call (including tests/profile launchers). */
export function resolveDshHome(): string {
  const configured = process.env.DSH_HOME;
  const path = configured !== undefined && configured.trim().length > 0 ? configured : join(homedir(), ".dsh");
  const expanded = path === "~" ? homedir() : path.startsWith("~/") || path.startsWith("~\\") ? join(homedir(), path.slice(2)) : path;
  return resolve(expanded);
}
