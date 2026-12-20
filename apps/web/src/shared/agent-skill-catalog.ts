import type { AgentSkillCatalogEntry } from "@rakazo/contracts";
import { rpc } from "./rpc";

export async function readAgentSkillCatalog(threadId?: string) {
  const catalog: AgentSkillCatalogEntry[] = [];
  const limit = 200;
  for (let offset = 0; ; offset += limit) {
    const page = await rpc.agentSkills.list({ ...(threadId ? { threadId } : {}), offset });
    catalog.push(...page);
    if (page.length < limit) return catalog;
  }
}
