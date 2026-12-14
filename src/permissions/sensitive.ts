/**
 * Paths that hold credentials. Reading one always needs the user's approval, even inside the
 * workspace and even when an allow rule would otherwise cover it: a prompt injection that gets the
 * agent to read a key is one network call away from leaking it. Deny rules still win, and
 * bypassPermissions (an explicit user choice) still skips the prompt.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import picomatch from 'picomatch';

/** Directories under the home directory whose whole contents are secret. */
const HOME_SECRET_DIRS = [
  '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', '.config/gcloud', '.config/gh',
  '.config/cracked/key', '.local/share/keyrings', '.mozilla', '.config/google-chrome', '.config/chromium',
  '.config/BraveSoftware', '.thunderbird', 'Library/Keychains', 'Library/Cookies',
];

/** Single files under the home directory. */
const HOME_SECRET_FILES = [
  '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.pgpass', '.my.cnf', '.bash_history', '.zsh_history',
  '.python_history', '.node_repl_history', '.psql_history', '.mysql_history', '.config/cracked/key',
];

/** Absolute system files. */
const SYSTEM_SECRET_FILES = ['/etc/shadow', '/etc/gshadow', '/etc/sudoers', '/etc/master.passwd'];

/** File names that are secret wherever they are (matched against the base name, dotfiles included). */
const SECRET_BASENAMES = [
  '.env', '.env.*', '*.env', '.envrc', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk',
  '*.pem', '*.key', '*.p12', '*.pfx', '*.jks', '*.keystore', '*.kdbx', '.netrc', '.npmrc', '.pypirc', '.pgpass',
  '.git-credentials', 'credentials', 'credentials.json', 'service-account*.json', 'secrets.json', 'secrets.y*ml',
  '*.tfstate', '*.tfvars',
];

/** Template files that only describe variables. */
const SAFE_BASENAMES = ['.env.example', '.env.sample', '.env.template', '.env.dist', '*.pub'];

const isSecretName = picomatch(SECRET_BASENAMES, { dot: true, nocase: true });
const isSafeName = picomatch(SAFE_BASENAMES, { dot: true, nocase: true });

/** Representative secret names, to tell whether a glob such as ".e*" could expand to one. */
const SAMPLE_SECRET_NAMES = [
  '.env', '.env.local', '.env.production', 'prod.env', '.envrc', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'server.pem',
  'server.key', 'cert.p12', 'store.jks', 'vault.kdbx', '.netrc', '.npmrc', '.pypirc', '.pgpass', '.git-credentials',
  'credentials', 'credentials.json', 'service-account.json', 'secrets.json', 'secrets.yaml', 'terraform.tfstate', 'prod.tfvars',
];

const GLOB_CHARS = /[*?[\]{}]/;

function inside(abs: string, dir: string): boolean {
  const rel = path.relative(dir, abs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** The part of a path before its first glob segment. */
function globBase(p: string): string {
  const parts = p.split(path.sep);
  const i = parts.findIndex((s) => GLOB_CHARS.test(s));
  return i === -1 ? p : parts.slice(0, i).join(path.sep) || path.sep;
}

/**
 * True when an absolute path is, or may expand to, a credential file or directory.
 * `home` defaults to the real home directory.
 */
export function isSensitivePath(abs: string, home: string = os.homedir()): boolean {
  if (typeof abs !== 'string' || !abs) return false;
  const p = path.normalize(abs);
  const hasGlob = GLOB_CHARS.test(p);
  const base = hasGlob ? globBase(p) : p;

  for (const d of HOME_SECRET_DIRS) {
    const dir = path.join(home, d);
    if (inside(base, dir)) return true;
    // A glob rooted above a secret directory may reach into it ("~/.ss*/id_rsa", "~/*/credentials").
    if (hasGlob && inside(dir, base) && picomatch(p, { dot: true })(dir + path.sep + 'x') ) return true;
  }
  for (const f of HOME_SECRET_FILES) if (p === path.join(home, f)) return true;
  for (const f of SYSTEM_SECRET_FILES) if (p === f) return true;

  const name = path.basename(p);
  if (GLOB_CHARS.test(name)) {
    const m = picomatch(name, { dot: true, nocase: true });
    return SAMPLE_SECRET_NAMES.some((s) => m(s) && !isSafeName(s));
  }
  return isSecretName(name) && !isSafeName(name);
}
