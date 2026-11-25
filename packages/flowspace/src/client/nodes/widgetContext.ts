import { createContext } from "react";
import type { JsonObject } from "../../types.ts";
export const CanvasWidgetContext = createContext<{
  applyConfig: (nodeId: string, patch: JsonObject) => Promise<JsonObject>;
} | null>(null);
