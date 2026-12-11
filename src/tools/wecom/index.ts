import type { MemorySource } from "../../memory/store.js";
import type { WecomGateway } from "../../wecom/client.js";
import { createWecomTools } from "./im.js";

export function createWecomToolsForGateway(gateway: WecomGateway, source: () => MemorySource) {
  return createWecomTools(gateway, source);
}
