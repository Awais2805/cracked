import { execFileSync } from 'node:child_process';

const MAX_DIFF_CHARS = 80_000;

function git(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
  } catch {
    return undefined;
  }
}

function capped(diff: string): string {
  if (diff.length <= MAX_DIFF_CHARS) return diff;
  return `${diff.slice(0, MAX_DIFF_CHARS)}\n\n[diff truncated at ${MAX_DIFF_CHARS} characters; use git to read the rest]`;
}

export function initPrompt(existing: boolean, root?: string): string {
  const where = root ? ` (${root.replace(/\/+$/, '')}/CRACKED.md)` : '';
  return `Study this repository and ${existing ? 'improve the existing' : 'write a'} CRACKED.md file at its root${where}. CRACKED.md is loaded into the system prompt of every future cracked session started in this project, so it should hold what a capable engineer new to the codebase would need to be productive straight away.

Investigate first:
- the build, lint, format and test commands (package manifests, Makefiles, CI configuration, scripts), including how to run a single test;
- the high-level architecture: the main modules, how data and control flow between them, and the entry points;
- conventions that are not obvious from any single file: code style rules, naming, error handling, where new code of each kind belongs;
- any existing guidance (README, CONTRIBUTING, docs folders, editor or assistant rule files) worth folding in.

Then write the file:
- Keep it short and specific to this project; leave out generic advice and anything a quick directory listing would reveal.
- Use clear headings and bullet points, and give exact commands in code blocks.
- Do not invent facts: include only what you verified in the repository.
${existing ? '- Keep what is still accurate in the current file, fix what is outdated, and fill gaps; tell me what you changed.\n' : ''}- Begin the file with the line "# CRACKED.md" followed by one sentence saying the file guides cracked when working in this repository.`;
}

export function reviewPrompt(cwd: string, target: string): string {
  const t = target.trim();
  const common = `Review it as a careful senior engineer would. Look for, in order of importance:
1. Correctness bugs: logic errors, unhandled edge cases, broken error handling, race conditions, resource leaks.
2. Security problems and unsafe handling of input.
3. Behaviour changes that break callers, tests or documented contracts.
4. Readability and maintainability problems that will cause real trouble (skip pure style nits).

Read surrounding code where you need context before judging a change. For each finding give the file and line, what is wrong, why it matters, and a concrete fix. Group findings by severity (critical, important, minor), and finish with a short overall verdict. If the change looks good, say so plainly rather than inventing problems. Do not edit any files.`;

  if (/^#?\d+$/.test(t)) {
    const n = t.replace('#', '');
    return `Review pull request #${n} of this repository. Fetch it with the GitHub CLI (\`gh pr view ${n}\` for the description and \`gh pr diff ${n}\` for the changes); if gh is not available, tell me and stop.\n\n${common}`;
  }

  let range: string;
  let diff: string | undefined;
  if (t) {
    range = `the changes on the current branch relative to \`${t}\``;
    // a target starting with '-' would be read by git as an option (e.g. --output=<file>)
    diff = t.startsWith('-') ? undefined : git(cwd, ['diff', '--stat', '--patch', `${t}...HEAD`]);
    if (diff === undefined) range = `the changes relative to \`${t}\` (run \`git diff ${t}...HEAD\` yourself; it failed to run here)`;
  } else {
    range = 'the pending changes in the working tree (staged and unstaged, against HEAD)';
    diff = git(cwd, ['diff', '--stat', '--patch', 'HEAD']) ?? git(cwd, ['diff', '--stat', '--patch']);
    const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard'])?.trim();
    if (untracked) diff = `${diff ?? ''}\n\nUntracked files (read them to review them):\n${untracked}`;
  }
  if (diff === undefined && !t) return `Review ${range}. I could not run git here, so collect the diff yourself with \`git status\` and \`git diff\`.\n\n${common}`;
  if (diff !== undefined && !diff.trim()) return `There is nothing to review: ${range} are empty. Say so briefly.`;
  return `Review ${range}.\n\n${common}${diff ? `\n\nHere is the diff:\n\n\`\`\`diff\n${capped(diff)}\n\`\`\`` : ''}`;
}

export function securityReviewPrompt(cwd: string): string {
  let scope = 'the pending changes in the working tree';
  let diff = git(cwd, ['diff', '--patch', 'HEAD']);
  const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard'])?.trim();
  if (diff !== undefined && !diff.trim() && !untracked) {
    // nothing pending: fall back to the branch against its upstream default
    const base =
      git(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'])?.trim() ||
      (git(cwd, ['rev-parse', '--verify', '--quiet', 'main']) !== undefined ? 'main' : undefined) ||
      (git(cwd, ['rev-parse', '--verify', '--quiet', 'master']) !== undefined ? 'master' : undefined);
    if (base) {
      diff = git(cwd, ['diff', '--patch', `${base}...HEAD`]);
      scope = `the commits on this branch that are not on \`${base}\``;
    }
  }
  const body =
    diff === undefined
      ? 'Git could not be run here; collect the changes yourself with `git status` and `git diff`.'
      : !diff.trim() && !untracked
        ? 'There are no changes to review; say so briefly and stop.'
        : `${diff.trim() ? `\`\`\`diff\n${capped(diff)}\n\`\`\`` : ''}${untracked ? `\n\nNew untracked files (read them too):\n${untracked}` : ''}`;

  return `Do a security review of ${scope}. Focus only on vulnerabilities introduced or exposed by these changes, and read the surrounding code to confirm how data actually reaches each point before reporting it.

Check in particular:
- injection of any kind: shell commands, SQL or other queries, path traversal, template or code evaluation, unsafe deserialisation;
- authentication and authorisation gaps, missing ownership checks, privilege escalation;
- secrets, keys or tokens committed to code or written to logs;
- unsafe handling of untrusted input: missing validation, SSRF, open redirects, XSS, unsafe file uploads;
- weak or misused cryptography, predictable randomness for security purposes;
- dependency or configuration changes that loosen security (disabled TLS checks, permissive CORS, debug modes).

Report only issues you are confident are real and exploitable; leave out theoretical concerns and general hardening advice. For each one give the severity (high, medium, low), the file and line, how an attacker would exploit it, and a concrete fix. If you find nothing, say that clearly. Do not edit any files.

${body}`;
}
