import type { SkillDef, Tool, ToolContext, ToolResult } from '../types.js';
import { getSkillCatalog, setSkillCatalog } from './catalog.js';
import { errorResult, oneLine } from './util.js';

export interface SkillInput {
  skill: string;
  args?: string;
}

const INTRO = `Load a skill: a packaged set of instructions (and sometimes scripts or reference files) for a particular kind of task.

- When the user's request matches one of the skills below, call this tool FIRST, then follow the instructions it returns.
- "skill" is the exact name from the list (plugin skills look like "plugin:name"; the part after the colon also works). Pass optional "args" if the user gave arguments.
- The result includes the skill's base directory; resolve any relative paths it mentions against that directory.
- If the user types "/<name>" for a listed skill, that is a request to load it.
- Do not load a skill that is already loaded in this conversation, and do not invent skill names.

Available skills:`;

function describeSkills(skills: SkillDef[]): string {
  if (skills.length === 0) return '(none installed)';
  return skills.map((s) => `- ${s.name}: ${oneLine(s.description || 'No description.', 300)}`).join('\n');
}

function availableSkills(ctx?: ToolContext): SkillDef[] {
  const fromCtx = ctx?.extensions?.skills;
  if (Array.isArray(fromCtx) && fromCtx.length) return fromCtx;
  return getSkillCatalog();
}

export function findSkill(name: string, skills: SkillDef[]): SkillDef | undefined {
  const n = String(name ?? '').trim().replace(/^\//, '');
  if (!n) return undefined;
  const exact = skills.find((s) => s.name === n);
  if (exact) return exact;
  const ci = skills.find((s) => s.name.toLowerCase() === n.toLowerCase());
  if (ci) return ci;
  // "plugin:skill" given as "skill", or the other way round
  const suffix = n.includes(':') ? n.split(':').pop()! : n;
  return skills.find((s) => (s.name.includes(':') ? s.name.split(':').pop()! : s.name).toLowerCase() === suffix.toLowerCase());
}

export function createSkillTool(): Tool<SkillInput> {
  return {
    name: 'Skill',
    get description() {
      return `${INTRO}\n${describeSkills(getSkillCatalog())}`;
    },
    inputSchema: {
      type: 'object',
      properties: {
        skill: { type: 'string', description: 'The skill name, e.g. "pdf" or "my-plugin:review".' },
        args: { type: 'string', description: 'Optional arguments for the skill.' },
      },
      required: ['skill'],
      additionalProperties: false,
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => false,
    renderCall(input) {
      return `Skill(${input?.skill ?? ''}${input?.args ? ` ${oneLine(input.args, 40)}` : ''})`;
    },
    ruleContent(input) {
      return input?.skill;
    },
    validate(input) {
      if (!input || typeof input.skill !== 'string' || !input.skill.trim()) return 'skill is required';
      if (input.args !== undefined && typeof input.args !== 'string') return 'args must be a string';
      return undefined;
    },
    async call(input, ctx): Promise<ToolResult> {
      if (ctx.extensions?.skills?.length) setSkillCatalog(ctx.extensions.skills);
      const skills = availableSkills(ctx);
      const def = findSkill(input.skill, skills);
      if (!def) {
        const names = skills.map((s) => s.name);
        return errorResult(`Unknown skill "${input.skill}". ${names.length ? `Available skills: ${names.join(', ')}` : 'No skills are installed.'}`);
      }
      let body: string;
      try {
        body = await def.load();
      } catch (e) {
        return errorResult(`Could not load skill "${def.name}" from ${def.path}: ${(e as Error).message}`);
      }
      let content = `Base directory for this skill: ${def.dir}\n\n${body.trim()}`;
      if (input.args && input.args.trim()) content += `\n\nARGUMENTS: ${input.args.trim()}`;
      return { content, display: { summary: `Loaded skill ${def.name}` } };
    },
  };
}
