/**
 * A small, conservative shell command analyser used for permission decisions:
 * splitting compound commands, detecting substitutions/redirections, read-only
 * detection and suggesting prefix rules. It never executes anything.
 */

export interface CommandSegment {
  /** the raw text of the simple command (trimmed) */
  text: string;
  /** contains $( ), backticks, <( ) or >( ) outside single quotes */
  hasSubstitution: boolean;
  /** contains an output redirection that may write a file */
  hasWriteRedirect: boolean;
}

export interface ParsedCommand {
  segments: CommandSegment[];
  /** false when quotes or substitutions are unbalanced; callers should treat it as unsafe */
  balanced: boolean;
}

/**
 * Split a command line on unquoted `;`, `&&`, `||`, `|`, `&` and newlines.
 * Quoted text, escapes and $( ... ) / backtick bodies are kept intact.
 */
export function parseCommand(command: string): ParsedCommand {
  const segments: CommandSegment[] = [];
  let cur = '';
  let hasSub = false;
  let hasRedir = false;
  let inSingle = false;
  let inDouble = false;
  let parenDepth = 0; // $( ... ) nesting
  let inBacktick = false;
  const s = String(command ?? '');

  const push = () => {
    const text = cur.trim();
    if (text) segments.push({ text, hasSubstitution: hasSub, hasWriteRedirect: hasRedir });
    cur = '';
    hasSub = false;
    hasRedir = false;
  };

  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const next = s[i + 1];

    if (inSingle) {
      cur += c;
      if (c === "'") inSingle = false;
      continue;
    }
    if (c === '\\') {
      cur += c;
      if (next !== undefined) {
        cur += next;
        i++;
      }
      continue;
    }
    if (inBacktick) {
      cur += c;
      if (c === '`') inBacktick = false;
      continue;
    }
    if (c === '`') {
      hasSub = true;
      inBacktick = true;
      cur += c;
      continue;
    }
    if (c === '$' && next === '(') {
      hasSub = true;
      parenDepth++;
      cur += '$(';
      i++;
      continue;
    }
    if (parenDepth > 0) {
      cur += c;
      if (c === '(') parenDepth++;
      else if (c === ')') parenDepth--;
      continue;
    }
    if (inDouble) {
      cur += c;
      if (c === '"') inDouble = false;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      cur += c;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      cur += c;
      continue;
    }
    if ((c === '<' || c === '>') && next === '(') {
      hasSub = true; // process substitution
      parenDepth++;
      cur += c + '(';
      i++;
      continue;
    }
    if (c === '>') {
      // Classify the redirection: fd duplication (2>&1, >&2) and /dev/null are harmless.
      const rest = s.slice(i + 1);
      const dup = /^>?&\s*[0-9-]/.test(rest);
      const devnull = /^>?\s*\/dev\/null(?![^\s;&|)])/.test(rest);
      if (!dup && !devnull) hasRedir = true;
      cur += c;
      continue;
    }
    if (c === ';' || c === '\n') {
      push();
      continue;
    }
    if (c === '&') {
      // `&>` / `&>>` is a redirection, not a separator
      if (next === '>') {
        cur += c;
        continue;
      }
      // `>&` handled above via the '>' branch; a preceding '>' or digit-'>' means fd dup
      if (cur.endsWith('>')) {
        cur += c;
        continue;
      }
      if (next === '&') i++;
      push();
      continue;
    }
    if (c === '|') {
      if (next === '|') i++;
      else if (next === '&') i++; // |& pipes stderr too
      push();
      continue;
    }
    cur += c;
  }
  const balanced = !inSingle && !inDouble && !inBacktick && parenDepth === 0;
  push();
  return { segments, balanced };
}

/** Split a simple command into words, removing quotes. Good enough for prefix analysis. */
export function tokenize(segment: string): string[] {
  const words: string[] = [];
  let cur = '';
  let has = false;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i]!;
    if (inSingle) {
      if (c === "'") inSingle = false;
      else cur += c;
      continue;
    }
    if (inDouble) {
      if (c === '"') inDouble = false;
      else if (c === '\\' && i + 1 < segment.length && '"\\$`'.includes(segment[i + 1]!)) cur += segment[++i];
      else cur += c;
      continue;
    }
    if (c === "'") {
      inSingle = true;
      has = true;
      continue;
    }
    if (c === '"') {
      inDouble = true;
      has = true;
      continue;
    }
    if (c === '\\' && i + 1 < segment.length) {
      cur += segment[++i];
      has = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (has || cur) words.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += c;
    has = true;
  }
  if (has || cur) words.push(cur);
  return words;
}

/** Collapse runs of whitespace so rule matching is not defeated by spacing. */
export function normalizeCommand(cmd: string): string {
  return String(cmd ?? '').trim().replace(/[ \t]+/g, ' ');
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// ───────────────────────────── read-only detection ─────────────────────────────

const SIMPLE_READONLY = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'echo', 'printf', 'grep', 'egrep', 'fgrep', 'which', 'file', 'stat',
  'du', 'df', 'cd', 'tree', 'basename', 'dirname', 'realpath', 'readlink', 'true', 'false', 'uname', 'whoami',
  'id', 'nproc', 'uptime', 'diff', 'cmp', 'cut', 'tr', 'nl', 'uniq', 'type', 'ps', 'free', 'lscpu',
  'md5sum', 'sha1sum', 'sha256sum', 'cksum', 'column', 'jq', 'test', '[',
]);

const HOSTNAME_READ_FLAGS = new Set(['-s', '--short', '-f', '--fqdn', '--long', '-i', '--ip-address', '-I', '--all-ip-addresses', '-d', '--domain', '-A', '--all-fqdns', '-a', '--alias']);
const FIND_UNSAFE = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls']);
const GIT_READONLY = new Set(['status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'ls-files', 'blame', 'remote', 'tag', 'describe', 'shortlog', 'config']);
const GIT_BRANCH_SAFE_FLAGS = new Set(['-a', '-r', '-v', '-vv', '-l', '--list', '--all', '--remotes', '--show-current', '--merged', '--no-merged', '--contains', '--no-contains', '--verbose', '--no-color', '--color']);

function isReadOnlySegment(seg: CommandSegment): boolean {
  if (seg.hasSubstitution || seg.hasWriteRedirect) return false;
  const words = tokenize(seg.text);
  if (words.length === 0) return true;
  // env-less: leading VAR=value assignments (or `env`) are not treated as read-only
  if (ASSIGNMENT.test(words[0]!)) return false;
  const cmd = words[0]!;
  const args = words.slice(1);
  if (cmd === 'find') return !args.some((a) => FIND_UNSAFE.has(a));
  if (cmd === 'tree') return !args.some((a) => a === '-o' || a.startsWith('-o'));
  if (cmd === 'sort') return !args.some((a) => a === '-o' || a.startsWith('--output') || /^-[a-zA-Z]*o/.test(a));
  if (cmd === 'git') return isReadOnlyGit(args);
  if (cmd === 'command') return args[0] === '-v' || args[0] === '-V';
  if (cmd === 'uniq') return uniqPositionals(args) <= 1; // a second operand is an output file
  // `date -s` / `date --set` and `hostname NAME` change the system; only their read forms are read-only.
  if (cmd === 'date') return !args.some((a) => a === '-s' || a.startsWith('--set') || (/^-[a-zA-Z]*s/.test(a) && !a.startsWith('--')));
  if (cmd === 'hostname') return args.every((a) => HOSTNAME_READ_FLAGS.has(a));
  if (cmd === 'tail') return !args.some((a) => a === '-f' || a === '-F' || a.startsWith('--follow'));
  if (SIMPLE_READONLY.has(cmd)) return true;
  return false;
}

function uniqPositionals(args: string[]): number {
  let n = 0;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') return n + args.length - i - 1;
    if (a === '-f' || a === '-s' || a === '-w' || a === '--skip-fields' || a === '--skip-chars' || a === '--check-chars') i++;
    else if (a === '-' || !a.startsWith('-')) n++;
  }
  return n;
}

function isReadOnlyGit(args: string[]): boolean {
  // allow harmless global flags before the subcommand
  let i = 0;
  while (i < args.length && (args[i] === '--no-pager' || args[i] === '-P' || args[i] === '--no-optional-locks')) i++;
  const sub = args[i];
  if (!sub || !GIT_READONLY.has(sub)) return false;
  const rest = args.slice(i + 1);
  if (rest.some((a) => a === '--output' || a.startsWith('--output=') || a === '--ext-diff' || a.startsWith('--exec'))) return false;
  switch (sub) {
    case 'branch':
      return rest.every((a) => !a.startsWith('-') || GIT_BRANCH_SAFE_FLAGS.has(a)) && rest.filter((a) => !a.startsWith('-')).length === 0;
    case 'remote':
      return rest.length === 0 || (rest.length === 1 && rest[0] === '-v') || rest[0] === 'show' || rest[0] === 'get-url';
    case 'tag':
      return rest.length === 0 || rest[0] === '-l' || rest[0] === '--list';
    case 'config':
      return rest.some((a) => a === '--get' || a === '--get-all' || a === '--list' || a === '-l' || a === '--get-regexp');
    default:
      return true;
  }
}

/** True only when every part of the command is on the conservative read-only allowlist. */
export function isReadOnlyCommand(command: string): boolean {
  const parsed = parseCommand(command);
  if (!parsed.balanced || parsed.segments.length === 0) return false;
  return parsed.segments.every(isReadOnlySegment);
}

/** Exposed so the permission manager can treat read-only subcommands of a compound command as allowed. */
export function isReadOnlySimpleCommand(seg: CommandSegment): boolean {
  return isReadOnlySegment(seg);
}

/**
 * The words of a simple command that may name files, for path checks on read-only commands:
 * every operand, plus the value of `--flag=value`. Over-approximates on purpose (a grep pattern is
 * treated as a path too); the caller only uses it to decide whether to ask first.
 * `cd` is the command when the segment changes directory; `dynamic` is set when a word holds a
 * shell expansion (`$VAR`, `${...}`) whose value cannot be known here.
 */
export function segmentPathWords(seg: CommandSegment): { cmd: string; paths: string[]; dynamic: boolean } {
  const words = tokenize(seg.text);
  const cmd = words[0] ?? '';
  const paths: string[] = [];
  let dynamic = /\$[A-Za-z_{0-9@*#?$!-]/.test(seg.text);
  let operandsOnly = false;
  for (const w of words.slice(1)) {
    if (!operandsOnly && w === '--') { operandsOnly = true; continue; }
    // Redirections: `<file` reads a file; `>`/`2>&1`-style targets are judged by hasWriteRedirect.
    if (/^\d*<+/.test(w)) {
      const target = w.replace(/^\d*<+/, '');
      if (target) paths.push(target);
      continue;
    }
    if (/^(\d*|&)>/.test(w)) {
      const target = w.replace(/^(\d*|&)>+&?/, '');
      if (target && !/^\d+$/.test(target)) paths.push(target);
      continue;
    }
    if (!operandsOnly && w.startsWith('-')) {
      const eq = w.indexOf('=');
      if (eq > 0 && w.length > eq + 1) paths.push(w.slice(eq + 1));
      continue;
    }
    if (w) paths.push(w);
  }
  if (cmd === 'cd' && paths.length === 0) paths.push('~');
  return { cmd, paths, dynamic };
}

// ───────────────────────────── rule suggestion ─────────────────────────────

/** Tools whose first argument is a subcommand worth keeping in a prefix rule. */
const SUBCOMMAND_TOOLS = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'cargo', 'go', 'docker', 'kubectl', 'pip', 'pip3', 'uv', 'poetry',
  'make', 'gh', 'brew', 'apt', 'apt-get', 'systemctl', 'dotnet', 'mvn', 'gradle', 'terraform', 'helm', 'deno',
  'rustup', 'conda', 'composer', 'mix', 'swift', 'flutter', 'dart', 'nix', 'podman', 'vitest', 'jest', 'pytest',
  'python', 'python3', 'node', 'tsc', 'cmake', 'ninja',
]);
const RUN_SUBCOMMANDS = new Set(['run', 'exec', 'x', 'dlx']);

/** The first word(s) of a simple command, e.g. "npm test", "git push", "npm run build", "ls". */
export function commandPrefix(segmentText: string): string {
  const words = tokenize(segmentText);
  const first = words[0];
  if (!first) return '';
  if (!SUBCOMMAND_TOOLS.has(first)) return first;
  const second = words[1];
  if (!second || second.startsWith('-')) return first;
  if (RUN_SUBCOMMANDS.has(second) && words[2] && !words[2].startsWith('-') && ['npm', 'pnpm', 'yarn', 'bun'].includes(first)) {
    return `${first} ${second} ${words[2]}`;
  }
  return `${first} ${second}`;
}

/** Suggested "always allow" rule for a command: based on its first non-read-only subcommand. */
export function suggestBashRule(command: string): string | undefined {
  const parsed = parseCommand(command);
  const unsafe = parsed.segments.find((s) => !isReadOnlySegment(s));
  const target = unsafe ?? parsed.segments[0];
  if (!target) return undefined;
  // A wholly read-only command only reaches an approval prompt because it reads outside the
  // workspace (or touches a credential file). Suggest the exact command rather than a broad
  // "cat:*" prefix, so approving one outside read does not silently grant that command everywhere.
  if (!unsafe) return `Bash(${normalizeCommand(command)})`;
  const words = tokenize(target.text);
  if (words.length > 0 && ASSIGNMENT.test(words[0]!)) {
    // Commands with leading assignments match literally; suggest the exact command.
    return `Bash(${normalizeCommand(target.text)})`;
  }
  const prefix = commandPrefix(target.text);
  if (!prefix) return undefined;
  return `Bash(${prefix}:*)`;
}
