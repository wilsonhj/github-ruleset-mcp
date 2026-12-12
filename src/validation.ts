/**
 * Runtime input validation and write-policy checks.
 *
 * Tool arguments come from a (possibly prompt-injected) model, so nothing in
 * here trusts the static MCP schema: every argument is checked at runtime and
 * unknown fields are rejected. Policy is read from the environment:
 *
 *   GITHUB_RULESET_ALLOWED_REPOS  comma-separated "owner/repo" or "owner/*";
 *                                 write operations are refused when unset.
 *   GITHUB_RULESET_ALLOW_DISABLE  "1" permits enforcement: "disabled".
 *   GITHUB_RULESET_ALLOW_BYPASS   "1" permits bypass_actors.
 */

import { TEMPLATES } from './templates.js';
import type { Ruleset } from './templates.js';

export class ValidationError extends Error {}

type Env = Record<string, string | undefined>;
type Obj = Record<string, unknown>;

const NAME_RE = /^[A-Za-z0-9._-]+$/;
const ENFORCEMENTS = ['active', 'evaluate'] as const;
const ACTOR_TYPES = ['RepositoryRole', 'Team', 'Integration', 'OrganizationAdmin', 'DeployKey'];
const BYPASS_MODES = ['always', 'pull_request'];

/** Rule types already used by the built-in templates. */
export const ALLOWED_RULE_TYPES: ReadonlySet<string> = new Set(
  Object.values(TEMPLATES).flatMap(t => t.ruleset.rules.map(r => r.type))
);

function isPlainObject(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function asObject(v: unknown, label: string): Obj {
  if (!isPlainObject(v)) {
    throw new ValidationError(`Invalid ${label}: expected an object`);
  }
  return v;
}

function rejectUnknown(obj: Obj, allowed: string[], label: string): void {
  const extra = Object.keys(obj).filter(k => !allowed.includes(k));
  if (extra.length > 0) {
    throw new ValidationError(`Unknown field(s) in ${label}: ${extra.join(', ')}`);
  }
}

function parseName(v: unknown, field: 'owner' | 'repo'): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 100 || !NAME_RE.test(v) || v === '.' || v === '..') {
    throw new ValidationError(`Invalid ${field}: must match ${NAME_RE} and not be "." or ".."`);
  }
  return v;
}

function parsePositiveInt(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
    throw new ValidationError(`Invalid ${field}: must be a positive integer`);
  }
  return v;
}

export function parseRepoArgs(args: unknown): { owner: string; repo: string } {
  const a = asObject(args ?? {}, 'arguments');
  rejectUnknown(a, ['owner', 'repo'], 'arguments');
  return { owner: parseName(a.owner, 'owner'), repo: parseName(a.repo, 'repo') };
}

export function parseCheckArgs(args: unknown): { owner: string; repo: string; branch: string } {
  const a = asObject(args ?? {}, 'arguments');
  rejectUnknown(a, ['owner', 'repo', 'branch'], 'arguments');
  const branch = a.branch ?? 'main';
  // eslint-disable-next-line no-control-regex
  if (typeof branch !== 'string' || branch.length === 0 || branch.length > 255 || /[\x00-\x1f\x7f]/.test(branch)) {
    throw new ValidationError('Invalid branch: must be a non-empty string without control characters');
  }
  return { owner: parseName(a.owner, 'owner'), repo: parseName(a.repo, 'repo'), branch };
}

export function parseNoArgs(args: unknown): void {
  rejectUnknown(asObject(args ?? {}, 'arguments'), [], 'arguments');
}

export function parseDeleteArgs(args: unknown): {
  owner: string;
  repo: string;
  ruleset_id: number;
  confirm: unknown;
} {
  const a = asObject(args ?? {}, 'arguments');
  rejectUnknown(a, ['owner', 'repo', 'ruleset_id', 'confirm'], 'arguments');
  return {
    owner: parseName(a.owner, 'owner'),
    repo: parseName(a.repo, 'repo'),
    ruleset_id: parsePositiveInt(a.ruleset_id, 'ruleset_id'),
    confirm: a.confirm
  };
}

export function parseApplyArgs(args: unknown, env: Env = process.env): {
  owner: string;
  repo: string;
  template?: string;
  dry_run: boolean;
  custom_ruleset?: Ruleset;
} {
  const a = asObject(args ?? {}, 'arguments');
  rejectUnknown(a, ['owner', 'repo', 'template', 'dry_run', 'custom_ruleset'], 'arguments');

  if (a.dry_run !== undefined && typeof a.dry_run !== 'boolean') {
    throw new ValidationError('Invalid dry_run: must be a boolean');
  }
  if (a.template !== undefined && typeof a.template !== 'string') {
    throw new ValidationError('Invalid template: must be a string');
  }

  return {
    owner: parseName(a.owner, 'owner'),
    repo: parseName(a.repo, 'repo'),
    template: a.template as string | undefined,
    dry_run: (a.dry_run as boolean | undefined) ?? true,
    custom_ruleset: a.custom_ruleset === undefined ? undefined : parseCustomRuleset(a.custom_ruleset, env)
  };
}

export function parseCustomRuleset(raw: unknown, env: Env = process.env): Ruleset {
  const r = asObject(raw, 'custom_ruleset');
  rejectUnknown(r, ['name', 'target_branches', 'enforcement', 'rules', 'bypass_actors'], 'custom_ruleset');

  if (typeof r.name !== 'string' || r.name.length === 0 || r.name.length > 100) {
    throw new ValidationError('Invalid custom_ruleset.name: must be a non-empty string (max 100 chars)');
  }

  if (
    !Array.isArray(r.target_branches) ||
    r.target_branches.length === 0 ||
    r.target_branches.some(b => typeof b !== 'string' || b.length === 0 || b.length > 255)
  ) {
    throw new ValidationError('Invalid custom_ruleset.target_branches: must be a non-empty array of strings');
  }

  const enforcement = r.enforcement ?? 'active';
  if (enforcement === 'disabled') {
    if (env.GITHUB_RULESET_ALLOW_DISABLE !== '1') {
      throw new ValidationError(
        'enforcement "disabled" is not permitted (set GITHUB_RULESET_ALLOW_DISABLE=1 on the server to allow it)'
      );
    }
  } else if (!(ENFORCEMENTS as readonly unknown[]).includes(enforcement)) {
    throw new ValidationError('Invalid custom_ruleset.enforcement: must be "active" or "evaluate"');
  }

  if (!Array.isArray(r.rules) || r.rules.length === 0) {
    throw new ValidationError('Invalid custom_ruleset.rules: must be a non-empty array');
  }
  const rules = r.rules.map((rule, i) => {
    const o = asObject(rule, `custom_ruleset.rules[${i}]`);
    rejectUnknown(o, ['type', 'parameters'], `custom_ruleset.rules[${i}]`);
    if (typeof o.type !== 'string' || !ALLOWED_RULE_TYPES.has(o.type)) {
      throw new ValidationError(
        `Invalid custom_ruleset.rules[${i}].type: must be one of ${[...ALLOWED_RULE_TYPES].join(', ')}`
      );
    }
    if (o.parameters !== undefined && !isPlainObject(o.parameters)) {
      throw new ValidationError(`Invalid custom_ruleset.rules[${i}].parameters: must be an object`);
    }
    return { type: o.type, ...(o.parameters !== undefined && { parameters: o.parameters as Obj }) };
  });

  const ruleset: Ruleset = {
    name: r.name,
    target_branches: r.target_branches as string[],
    enforcement: enforcement as Ruleset['enforcement'],
    rules
  };

  if (r.bypass_actors !== undefined) {
    if (!Array.isArray(r.bypass_actors)) {
      throw new ValidationError('Invalid custom_ruleset.bypass_actors: must be an array');
    }
    if (r.bypass_actors.length > 0) {
      if (env.GITHUB_RULESET_ALLOW_BYPASS !== '1') {
        throw new ValidationError(
          'bypass_actors are not permitted (set GITHUB_RULESET_ALLOW_BYPASS=1 on the server to allow them)'
        );
      }
      ruleset.bypass_actors = r.bypass_actors.map((actor, i) => {
        const label = `custom_ruleset.bypass_actors[${i}]`;
        const o = asObject(actor, label);
        rejectUnknown(o, ['actor_id', 'actor_type', 'bypass_mode'], label);
        if (typeof o.actor_type !== 'string' || !ACTOR_TYPES.includes(o.actor_type)) {
          throw new ValidationError(`Invalid ${label}.actor_type: must be one of ${ACTOR_TYPES.join(', ')}`);
        }
        if (typeof o.bypass_mode !== 'string' || !BYPASS_MODES.includes(o.bypass_mode)) {
          throw new ValidationError(`Invalid ${label}.bypass_mode: must be one of ${BYPASS_MODES.join(', ')}`);
        }
        // OrganizationAdmin is a singleton actor and may omit its id.
        if (o.actor_id === undefined && o.actor_type === 'OrganizationAdmin') {
          return { actor_type: o.actor_type, bypass_mode: o.bypass_mode };
        }
        return {
          actor_id: parsePositiveInt(o.actor_id, `${label}.actor_id`),
          actor_type: o.actor_type,
          bypass_mode: o.bypass_mode
        };
      });
    }
  }

  return ruleset;
}

/** Parse GITHUB_RULESET_ALLOWED_REPOS. Malformed entries are ignored (fail closed). */
export function parseAllowlist(value: string | undefined): Array<{ owner: string; repo: string }> {
  if (!value) return [];
  const out: Array<{ owner: string; repo: string }> = [];
  for (const entry of value.split(',')) {
    const [owner, repo, ...rest] = entry.trim().toLowerCase().split('/');
    if (rest.length > 0 || !owner || !repo || !NAME_RE.test(owner) || !(repo === '*' || NAME_RE.test(repo))) {
      continue;
    }
    out.push({ owner, repo });
  }
  return out;
}

/** Throws unless the target repo is allowlisted. Call before any write. */
export function assertWriteAllowed(owner: string, repo: string, env: Env = process.env): void {
  const allowlist = parseAllowlist(env.GITHUB_RULESET_ALLOWED_REPOS);
  if (allowlist.length === 0) {
    throw new ValidationError(
      'Write operations are disabled: set GITHUB_RULESET_ALLOWED_REPOS (comma-separated "owner/repo" or "owner/*") on the server'
    );
  }
  const o = owner.toLowerCase();
  const r = repo.toLowerCase();
  if (!allowlist.some(e => e.owner === o && (e.repo === '*' || e.repo === r))) {
    throw new ValidationError(`${owner}/${repo} is not in the GITHUB_RULESET_ALLOWED_REPOS allowlist`);
  }
}

const MAX_ERROR_LENGTH = 300;
const TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})/g;

/** Strip token-like strings and truncate text before returning it to the model. */
export function sanitizeError(message: string, env: Env = process.env): string {
  let text = message.replace(TOKEN_RE, '[REDACTED]');
  const token = env.GITHUB_TOKEN;
  if (token && token.length >= 8) {
    text = text.split(token).join('[REDACTED]');
  }
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}...` : text;
}
