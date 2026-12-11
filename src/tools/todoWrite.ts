import type { TodoItem, Tool, ToolResult } from '../types.js';
import { errorResult } from './util.js';

export interface TodoWriteInput {
  todos: TodoItem[];
}

const STATUSES = new Set(['pending', 'in_progress', 'completed']);

const DESCRIPTION = `Create or update the task list for the current session. Each call replaces the whole list.

Use it to plan and track multi-step work so the user can follow your progress:
- Use it for tasks with three or more distinct steps, for non-trivial changes that need planning, when the user gives you several things to do, or when they ask for a todo list. Skip it for a single trivial step or a purely conversational answer.
- Each item has "content" (imperative, e.g. "Add input validation to the signup form"), "status" (pending, in_progress or completed) and "activeForm" (present continuous, shown while it runs, e.g. "Adding input validation").
- Keep exactly one item in_progress while you are working. Mark it in_progress BEFORE starting it, and completed as soon as it is truly done; do not batch several completions together.
- Only mark an item completed when it is fully finished: tests pass, nothing is left half-done. If you hit a blocker, keep it in_progress and add a new item describing what needs resolving.
- Add newly discovered work as new items; remove items that are no longer relevant.`;

const MARK: Record<TodoItem['status'], string> = { completed: '[x]', in_progress: '[~]', pending: '[ ]' };

export function renderTodos(todos: TodoItem[]): string {
  if (todos.length === 0) return '(no todos)';
  return todos.map((t) => `${MARK[t.status] ?? '[ ]'} ${t.status === 'in_progress' && t.activeForm ? t.activeForm : t.content}`).join('\n');
}

export const todoWriteTool: Tool<TodoWriteInput> = {
  name: 'TodoWrite',
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        description: 'The complete, updated todo list.',
        items: {
          type: 'object',
          properties: {
            content: { type: 'string', minLength: 1, description: 'What needs to be done, in imperative form.' },
            status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
            activeForm: { type: 'string', description: 'Present-continuous form shown while the item is in progress.' },
          },
          required: ['content', 'status'],
          additionalProperties: false,
        },
      },
    },
    required: ['todos'],
    additionalProperties: false,
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => false,
  renderCall(input) {
    const n = Array.isArray(input?.todos) ? input.todos.length : 0;
    return `TodoWrite(${n} item${n === 1 ? '' : 's'})`;
  },
  validate(input) {
    if (!input || !Array.isArray(input.todos)) return 'todos must be an array';
    for (let i = 0; i < input.todos.length; i++) {
      const t = input.todos[i] as any;
      if (!t || typeof t !== 'object') return `todos[${i}] must be an object`;
      if (typeof t.content !== 'string' || !t.content.trim()) return `todos[${i}].content must be a non-empty string`;
      if (!STATUSES.has(t.status)) return `todos[${i}].status must be pending, in_progress or completed`;
      if (t.activeForm !== undefined && typeof t.activeForm !== 'string') return `todos[${i}].activeForm must be a string`;
    }
    return undefined;
  },
  async call(input, ctx): Promise<ToolResult> {
    if (!Array.isArray(input?.todos)) return errorResult('todos must be an array');
    const todos: TodoItem[] = input.todos.map((t) => ({
      content: String(t.content).trim(),
      status: t.status,
      ...(typeof t.activeForm === 'string' && t.activeForm.trim() ? { activeForm: t.activeForm.trim() } : {}),
    }));
    ctx.todos.set(todos);
    const done = todos.filter((t) => t.status === 'completed').length;
    const active = todos.filter((t) => t.status === 'in_progress').length;
    const pending = todos.length - done - active;
    let content = `Todo list updated: ${todos.length} item${todos.length === 1 ? '' : 's'} (${done} completed, ${active} in progress, ${pending} pending). Keep it current as you work.`;
    if (active > 1) content += ' Note: more than one item is in progress; normally finish one before starting the next.';
    if (todos.length > 0 && active === 0 && pending > 0) content += ' Mark the next item in_progress when you start it.';
    return { content, display: { summary: `${done}/${todos.length} done`, body: renderTodos(todos) } };
  },
};
