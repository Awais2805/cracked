import type { ExtensionRegistry, Tool } from '../types.js';
import { bashTool } from './bash.js';
import { bashOutputTool } from './bashOutput.js';
import { setCatalogsFromExtensions } from './catalog.js';
import { editTool } from './edit.js';
import { exitPlanModeTool } from './exitPlanMode.js';
import { globTool } from './glob.js';
import { grepTool } from './grep.js';
import { killShellTool } from './killShell.js';
import { lsTool } from './ls.js';
import { multiEditTool } from './multiEdit.js';
import { notebookEditTool } from './notebookEdit.js';
import { readTool } from './read.js';
import { createSkillTool } from './skill.js';
import { createTaskTool } from './task.js';
import { taskOutputTool } from './taskOutput.js';
import { todoWriteTool } from './todoWrite.js';
import { webFetchTool } from './webFetch.js';
import { webSearchTool } from './webSearch.js';
import { writeTool } from './write.js';

export { setAgentCatalog, setSkillCatalog, setCatalogsFromExtensions, getAgentCatalog, getSkillCatalog } from './catalog.js';
export { listShells, killAllShells, killShell, setShellOwner, type BackgroundShell } from './shells.js';
export { isReadOnlyCommand, parseCommand, suggestBashRule } from './bashParse.js';
export { renderTodos } from './todoWrite.js';
export { setDisplayCwd } from './util.js';
export { clearWebFetchCache } from './webFetch.js';

/** Names of the builtin tools, in the order builtinTools() returns them. */
export const BUILTIN_TOOL_NAMES = [
  'Task', 'TaskOutput', 'Bash', 'BashOutput', 'KillShell', 'Glob', 'Grep', 'LS', 'Read', 'Edit', 'MultiEdit', 'Write',
  'NotebookEdit', 'WebFetch', 'WebSearch', 'TodoWrite', 'Skill', 'ExitPlanMode',
] as const;

/**
 * The builtin tool set. Task and Skill read their descriptions from the module catalogs;
 * pass the extension registry here (or call setAgentCatalog/setSkillCatalog) so they list
 * the available agents and skills.
 */
export function builtinTools(opts?: { extensions?: ExtensionRegistry }): Tool[] {
  if (opts?.extensions) setCatalogsFromExtensions(opts.extensions);
  return [
    createTaskTool(),
    taskOutputTool,
    bashTool,
    bashOutputTool,
    killShellTool,
    globTool,
    grepTool,
    lsTool,
    readTool,
    editTool,
    multiEditTool,
    writeTool,
    notebookEditTool,
    webFetchTool,
    webSearchTool,
    todoWriteTool,
    createSkillTool(),
    exitPlanModeTool,
  ];
}
