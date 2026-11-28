import { z } from "zod";

export const concreteHost = z.string().refine((host) => {
  if (!/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/i.test(host) || host.includes("..")) return false;
  const name = new URL("http://" + host).hostname.toLowerCase();
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local")) return false;
  if (/^\d+(?:\.\d+){3}$/.test(name)) {
    const [a, b, c, d] = name.split(".").map(Number);
    return (
      [a, b, c, d].every((n) => n <= 255) &&
      a !== 0 &&
      a !== 10 &&
      a !== 127 &&
      a < 224 &&
      !(a === 169 && b === 254) &&
      !(a === 172 && b >= 16 && b <= 31) &&
      !(a === 192 && b === 168) &&
      !(a === 100 && b >= 64 && b <= 127)
    );
  }
  return name.includes(".");
}, "Hosts must be concrete public domains or public IP addresses");
export const packPermissions = z.strictObject({
  hosts: z.array(concreteHost).optional(),
  connections: z.array(z.string()).optional(),
  llm: z.boolean().optional(),
  vars: z.enum(["none", "read", "write"]).optional(),
  files: z.enum(["none", "spill-only", "workspace-read", "workspace-write"]).optional(),
  webhook: z.boolean().optional(),
});
