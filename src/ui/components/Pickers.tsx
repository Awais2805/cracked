import path from 'node:path';
import React, { useMemo, useState } from 'react';
import chalk from 'chalk';
import type { AppDeps, AgentApi, Effort } from '../../types.js';
import { theme } from '../theme.js';
import { userPrompts } from '../../session/checkpoints.js';
import { runtime } from '../../commands/runtime.js';
import { memoryTargetPath, type MemoryTarget } from '../../prompt/memory.js';
import { memoryFilePath } from '../../prompt/system.js';
import { SelectList, type SelectItem } from './SelectList.js';
import { TextField } from './TextField.js';
import { formatTokens, plural, relativeTime, tildify, truncateEnd } from '../format.js';

export type PickerKind =
  | 'model' | 'resume' | 'effort' | 'permissions' | 'agents' | 'mcp' | 'config' | 'help' | 'skills' | 'plugins' | 'hooks' | 'rewind' | 'subagents';

export interface PickerProps {
  kind: PickerKind;
  deps: AppDeps;
  agent: AgentApi;
  width: number;
  onClose(message?: string): void;
  onResume(id: string): void;
  /** run a slash command (the rewind picker runs /rewind <n>) */
  onCommand?(text: string): void;
}

const EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_HINT: Record<Effort, string> = {
  low: 'fastest, minimal thinking',
  medium: 'balanced',
  high: 'deeper reasoning',
  xhigh: 'extended reasoning',
  max: 'maximum thinking budget',
};

export function Picker(p: PickerProps) {
  switch (p.kind) {
    case 'model':
      return <ModelPicker {...p} />;
    case 'effort':
      return <EffortPicker {...p} />;
    case 'resume':
      return <ResumePicker {...p} />;
    case 'permissions':
      return <PermissionsPicker {...p} />;
    case 'rewind':
      return <RewindPicker {...p} />;
    default:
      return <InfoPicker {...p} />;
  }
}

function ModelPicker({ deps, agent, width, onClose }: PickerProps) {
  const items: SelectItem[] = deps.config.models.map((m) => ({
    value: m.id,
    label: m.alias ?? m.label,
    hint: m.id,
    detail: `${formatTokens(m.contextWindow)} ctx · effort ${m.defaultEffort}`,
    current: m.id === agent.model,
  }));
  const initial = Math.max(0, items.findIndex((i) => i.current));
  return (
    <SelectList
      title="Select model"
      subtitle={`current: ${items[initial]?.label ?? agent.model}`}
      items={items}
      width={width}
      initialIndex={initial}
      onCancel={() => onClose()}
      onSelect={(it) => {
        try {
          agent.setModel(it.value);
          onClose(`model set to ${it.label} (${it.value})`);
        } catch (e) {
          onClose(`could not switch model: ${(e as Error).message}`);
        }
      }}
    />
  );
}

function EffortPicker({ agent, width, onClose }: PickerProps) {
  const items: SelectItem[] = EFFORTS.map((e) => ({ value: e, label: e, detail: EFFORT_HINT[e], current: e === agent.effort }));
  const initial = Math.max(0, EFFORTS.indexOf(agent.effort));
  return (
    <SelectList
      title="Reasoning effort"
      items={items}
      width={width}
      initialIndex={initial}
      onCancel={() => onClose()}
      onSelect={(it) => {
        agent.setEffort(it.value as Effort);
        onClose(`effort set to ${it.value}`);
      }}
    />
  );
}

function ResumePicker({ deps, agent, width, onClose, onResume }: PickerProps) {
  const items: SelectItem[] = useMemo(() => {
    try {
      return deps.sessions
        .list(deps.config.cwd)
        .filter((s) => s.messageCount > 0)
        .map((s) => ({
          value: s.id,
          label: truncateEnd((s.title || '(untitled)').replace(/\s+/g, ' '), 60),
          hint: relativeTime(s.updatedAt),
          detail: plural(s.messageCount, 'message'),
          current: s.id === agent.sessionId,
        }));
    } catch {
      return [];
    }
  }, [deps, agent]);
  return (
    <SelectList
      title="Resume a conversation"
      subtitle={`${items.length} in this project`}
      items={items}
      width={width}
      filterable
      maxVisible={12}
      onCancel={() => onClose()}
      onSelect={(it) => onResume(it.value)}
    />
  );
}

function PermissionsPicker({ deps, width, onClose }: PickerProps) {
  const t = theme();
  const [adding, setAdding] = useState<'allow' | 'deny' | null>(null);
  const [version, setVersion] = useState(0);
  const [msg, setMsg] = useState<string | null>(null);
  const rules = useMemo(() => {
    try {
      return deps.permissions.rules();
    } catch {
      return { allow: [], deny: [], ask: [] };
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deps, version]);
  const items: SelectItem[] = [
    { value: 'add:allow', label: '+ add allow rule', detail: 'e.g. Bash(npm test:*), Edit(src/**)' },
    { value: 'add:deny', label: '+ add deny rule', detail: 'e.g. Bash(rm:*), WebFetch' },
    ...rules.allow.map((r) => ({ value: 'allow:' + r, label: t.ok('allow ') + r, hint: '' })),
    ...rules.deny.map((r) => ({ value: 'deny:' + r, label: t.err('deny  ') + r, hint: '' })),
    ...rules.ask.map((r) => ({ value: 'ask:' + r, label: t.warn('ask   ') + r, hint: '' })),
  ];
  const remove = (value: string) => {
    const i = value.indexOf(':');
    const kind = value.slice(0, i) as 'allow' | 'deny' | 'ask';
    const rule = value.slice(i + 1);
    const pm = deps.permissions as typeof deps.permissions & {
      removeRule?: (kind: 'allow' | 'deny' | 'ask', rule: string, scope: 'session' | 'project' | 'user') => void;
    };
    if (typeof pm.removeRule === 'function') {
      try {
        pm.removeRule(kind, rule, 'project');
        setMsg(`removed ${kind} rule ${rule}`);
      } catch (e) {
        setMsg(`could not remove: ${(e as Error).message}`);
      }
    } else {
      setMsg('removing rules is not supported by this permission manager; edit .cracked/settings.json');
    }
    setVersion((v) => v + 1);
  };
  if (adding) {
    return (
      <TextField
        label={`New ${adding} rule (saved to project settings)`}
        placeholder={adding === 'allow' ? 'Bash(git status:*)' : 'Bash(rm -rf:*)'}
        width={width}
        onCancel={() => setAdding(null)}
        onSubmit={(rule) => {
          if (rule) {
            try {
              deps.permissions.addRule(adding, rule, 'project');
              setMsg(`added ${adding} rule ${rule}`);
            } catch (e) {
              setMsg(`could not add rule: ${(e as Error).message}`);
            }
          }
          setAdding(null);
          setVersion((v) => v + 1);
        }}
      />
    );
  }
  return (
    <SelectList
      key={version}
      title="Permission rules"
      subtitle={msg ?? `mode: ${deps.permissions.mode}`}
      items={items}
      width={width}
      maxVisible={12}
      footer="↑/↓ select · enter add · d delete rule · esc close"
      onCancel={() => onClose()}
      onKey={(k, it) => {
        if (k.name === 'char' && (k.text === 'd' || k.text === 'x') && it && !it.value.startsWith('add:')) {
          remove(it.value);
          return true;
        }
        return false;
      }}
      onSelect={(it) => {
        if (it.value === 'add:allow') setAdding('allow');
        else if (it.value === 'add:deny') setAdding('deny');
      }}
    />
  );
}

function InfoPicker({ kind, deps, agent, width, onClose }: PickerProps) {
  const t = theme();
  const [msg, setMsg] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const { title, items, selectable } = useMemo(() => buildInfo(kind, deps, agent), [kind, deps, agent, version]);
  return (
    <SelectList
      title={title}
      subtitle={msg ?? `${items.length} item${items.length === 1 ? '' : 's'}`}
      items={items}
      width={width}
      maxVisible={14}
      filterable={items.length > 14}
      readOnly={!selectable}
      footer={selectable ? '↑/↓ select · enter reconnect · esc close' : undefined}
      onCancel={() => onClose()}
      onSelect={(it) => {
        if (kind === 'mcp') {
          setMsg(t.muted(`reconnecting ${it.value}…`));
          deps.mcp
            .reconnect(it.value)
            .then(() => setMsg(`reconnected ${it.value}`))
            .catch((e) => setMsg(t.err(`reconnect failed: ${(e as Error).message}`)))
            .finally(() => setVersion((v) => v + 1));
        }
      }}
    />
  );
}

export function buildInfo(kind: PickerKind, deps: AppDeps, agent: AgentApi = deps.agent): { title: string; items: SelectItem[]; selectable: boolean } {
  const t = theme();
  try {
    switch (kind) {
      case 'subagents': {
        const subs = agent.listSubagents?.() ?? [];
        const paint = (s: string) => (s === 'running' ? t.warn : s === 'completed' ? t.ok : s === 'failed' ? t.err : t.faint);
        if (!subs.length) {
          return {
            title: 'Subagents · none started in this session yet; available types:',
            selectable: false,
            items: deps.extensions.agents.map((a) => ({
              value: a.name,
              label: a.name,
              hint: [a.source, a.readOnly ? t.warn('read-only') : ''].filter(Boolean).join(' · '),
              detail: a.description,
            })),
          };
        }
        return {
          title: 'Subagents in this session',
          selectable: false,
          items: [...subs].reverse().map((s) => ({
            value: s.id,
            label: `${s.agentType}: ${s.description}`,
            hint: [paint(s.status)(s.status), s.background ? 'background' : '', relativeTime(new Date(s.endedAt ?? s.startedAt).toISOString()), s.id]
              .filter(Boolean)
              .join(' · '),
            detail: s.result ? s.result.replace(/\s+/g, ' ').slice(0, 300) : undefined,
          })),
        };
      }
      case 'agents':
        return {
          title: 'Agents',
          selectable: false,
          items: deps.extensions.agents.map((a) => ({
            value: a.name,
            label: a.name,
            hint: [a.source, a.model, a.color ? agentColor(a.color)('●') + ' ' + a.color : '', a.readOnly ? t.warn('read-only') : '']
              .filter(Boolean)
              .join(' · '),
            detail: a.description,
          })),
        };
      case 'skills':
        return {
          title: 'Skills',
          selectable: false,
          items: deps.extensions.skills.map((s) => ({ value: s.name, label: s.name, hint: s.source, detail: s.description })),
        };
      case 'plugins':
        return {
          title: 'Plugins',
          selectable: false,
          items: deps.extensions.plugins.map((pl) => ({
            value: pl.name,
            label: pl.name + (pl.marketplace ? '@' + pl.marketplace : ''),
            hint: (pl.enabled ? t.ok('enabled') : t.faint('disabled')) + (pl.version ? ` · v${pl.version}` : ''),
            detail: pl.description,
          })),
        };
      case 'mcp': {
        const st = deps.mcp.status();
        return {
          title: 'MCP servers',
          selectable: st.length > 0,
          items: st.map((s) => {
            const paint = s.status === 'connected' ? t.ok : s.status === 'failed' ? t.err : s.status === 'connecting' ? t.warn : t.faint;
            return {
              value: s.name,
              label: s.name,
              hint: paint(s.status) + ` · ${s.toolCount} tools · ${s.source}`,
              detail: s.error ? t.err(s.error) : undefined,
            };
          }),
        };
      }
      case 'hooks': {
        const items: SelectItem[] = [];
        const hooks = deps.config.settings.hooks ?? {};
        for (const [event, matchers] of Object.entries(hooks)) {
          for (const m of matchers ?? []) {
            for (const h of m.hooks ?? []) {
              items.push({ value: `${event}:${h.command}`, label: event, hint: m.matcher ? `matcher ${m.matcher}` : 'all', detail: h.command });
            }
          }
        }
        for (const pl of deps.extensions.plugins) {
          if (!pl.enabled || !pl.hooks) continue;
          for (const [event, matchers] of Object.entries(pl.hooks)) {
            for (const m of matchers ?? []) {
              for (const h of m.hooks ?? []) {
                items.push({ value: `${pl.name}:${event}:${h.command}`, label: event, hint: `plugin ${pl.name}` + (m.matcher ? ` · ${m.matcher}` : ''), detail: h.command });
              }
            }
          }
        }
        return { title: 'Hooks', selectable: false, items };
      }
      case 'config': {
        const s = deps.config.settings;
        const items: SelectItem[] = Object.entries(s)
          .filter(([k]) => k !== 'hooks' && k !== 'mcpServers' && k !== 'env')
          .map(([k, v]) => ({ value: k, label: k, detail: truncateEnd(JSON.stringify(v), 80) }));
        items.unshift(
          { value: '_model', label: 'model (live)', detail: deps.config.model },
          { value: '_mode', label: 'permission mode', detail: deps.permissions.mode },
          { value: '_state', label: 'state dir', detail: deps.config.stateDir },
        );
        return { title: 'Settings', selectable: false, items };
      }
      case 'help':
      default:
        return {
          title: 'Commands',
          selectable: false,
          items: deps.commands
            .filter((c) => !c.hidden)
            .map((c) => ({
              value: c.name,
              label: '/' + c.name + (c.argumentHint ? ' ' + c.argumentHint : ''),
              hint: c.aliases?.length ? `(${c.aliases.map((a) => '/' + a).join(', ')})` : undefined,
              detail: c.description,
            })),
        };
    }
  } catch (e) {
    return { title: kind, selectable: false, items: [{ value: 'err', label: 'error', detail: (e as Error).message }] };
  }
}

/** Paint with an agent file's `color` (a chalk colour name, a few extra names, or #hex). */
export function agentColor(name: string): (s: string) => string {
  const n = name.trim().toLowerCase();
  const extra: Record<string, string> = { purple: '#a855f7', orange: '#f97316', pink: '#ec4899' };
  const hex = /^#[0-9a-f]{6}$/i.test(n) ? n : extra[n];
  if (hex) return chalk.hex(hex);
  const fn = (chalk as unknown as Record<string, unknown>)[n];
  return typeof fn === 'function' && /^[a-z]+$/.test(n) ? (fn as (s: string) => string) : (s: string) => s;
}

/** Esc Esc on an empty prompt: pick a prompt to go back to (runs /rewind <n>). */
function RewindPicker({ agent, width, onClose, onCommand }: PickerProps) {
  const t = theme();
  const items: SelectItem[] = useMemo(() => {
    const prompts = userPrompts(agent.messages ?? []);
    const cps = runtime.getCheckpoints?.();
    return prompts.map((pr, i) => {
      const changed = cps?.changedSince(pr.index, prompts).length ?? 0;
      return {
        value: String(i + 1),
        label: truncateEnd(pr.text, 60),
        hint: `#${i + 1}`,
        detail: changed ? `${plural(changed, 'file')} changed since` : undefined,
      };
    });
  }, [agent]);
  const run = (n: string, mode: string) => {
    onClose();
    onCommand?.(`/rewind ${n} ${mode}`);
  };
  return (
    <SelectList
      title="Rewind to before a prompt"
      subtitle={items.length ? t.faint('files and conversation go back; the prompt returns to the input') : undefined}
      items={items}
      width={width}
      initialIndex={items.length - 1}
      footer="↑/↓ select · enter both · c code only · v conversation only · esc cancel"
      onCancel={() => onClose()}
      onKey={(k, it) => {
        if (!it || k.name !== 'char' || (k.text !== 'c' && k.text !== 'v')) return false;
        run(it.value, k.text === 'c' ? 'code' : 'conversation');
        return true;
      }}
      onSelect={(it) => run(it.value, 'both')}
    />
  );
}

const MEMORY_TARGETS: Array<{ target: MemoryTarget; label: string; hint: string }> = [
  { target: 'project', label: 'project', hint: 'shared with the team' },
  { target: 'local', label: 'local', hint: 'only you, this project' },
  { target: 'user', label: 'user', hint: 'only you, every project' },
  { target: 'auto', label: 'auto', hint: 'auto memory, this project' },
];

/** `#note`: choose which memory file the note goes to. */
export function MemoryTargetPicker({ deps, note, width, onDone }: { deps: AppDeps; note: string; width: number; onDone(target: MemoryTarget | null): void }) {
  const items: SelectItem[] = MEMORY_TARGETS.map((m) => {
    let file = '';
    try {
      const abs = memoryTargetPath(deps.config, m.target, memoryFilePath(deps.config));
      const rel = path.relative(deps.config.cwd, abs);
      file = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : tildify(abs);
    } catch {
      /* path unknown */
    }
    return { value: m.target, label: m.label, hint: m.hint, detail: file };
  });
  return (
    <SelectList
      title="Save note to memory"
      subtitle={truncateEnd(note, Math.max(10, width - 30))}
      items={items}
      width={width}
      onCancel={() => onDone(null)}
      onSelect={(it) => onDone(it.value as MemoryTarget)}
    />
  );
}
