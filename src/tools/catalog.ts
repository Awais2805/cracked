/**
 * Module-level catalogs of subagents and skills. Tool descriptions are static strings on the
 * Tool object, so Task and Skill expose them through getters that read these catalogs.
 * main.ts calls setAgentCatalog / setSkillCatalog (or passes the registry to builtinTools)
 * after loading extensions, and again after a reload.
 */
import type { AgentDef, ExtensionRegistry, SkillDef } from '../types.js';

let agents: AgentDef[] = [];
let skills: SkillDef[] = [];

export function setAgentCatalog(defs: AgentDef[] | undefined | null): void {
  agents = Array.isArray(defs) ? [...defs] : [];
}

export function setSkillCatalog(defs: SkillDef[] | undefined | null): void {
  skills = Array.isArray(defs) ? [...defs] : [];
}

/** Convenience: refresh both catalogs from an extension registry. */
export function setCatalogsFromExtensions(ext: ExtensionRegistry | undefined | null): void {
  if (!ext) return;
  setAgentCatalog(ext.agents);
  setSkillCatalog(ext.skills);
}

export function getAgentCatalog(): AgentDef[] {
  return agents;
}

export function getSkillCatalog(): SkillDef[] {
  return skills;
}
