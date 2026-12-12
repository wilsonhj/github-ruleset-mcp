import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const preload = fileURLToPath(new URL('./fixtures/github-fetch.cjs', import.meta.url));
const entryPoint = fileURLToPath(new URL('../dist/index.js', import.meta.url));

function toolTest(name, run, extraEnv = {}) {
  test(name, async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ruleset-mcp-test-'));
    const requestLog = join(tempDir, 'requests.txt');
    const bodyLog = join(tempDir, 'bodies.txt');
    writeFileSync(requestLog, '');
    writeFileSync(bodyLog, '');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--require', preload, entryPoint],
      env: { GITHUB_TOKEN: 'test-token', TEST_REQUEST_LOG: requestLog, TEST_BODY_LOG: bodyLog, ...extraEnv },
    });
    const client = new Client({ name: 'ruleset-tool-tests', version: '1.0.0' });
    try {
      await client.connect(transport);
      await run(client, requestLog, bodyLog);
    } finally {
      try {
        await client.close();
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });
}

const owner = 'example';
const repo = 'project';
const deleteArgs = { owner, repo, ruleset_id: 42 };
const typedConfirm = 'example/project#42';
const allowProject = { GITHUB_RULESET_ALLOWED_REPOS: 'example/project' };

for (const [label, args] of [
  ['omitted confirmation', deleteArgs],
  ['false confirmation', { ...deleteArgs, confirm: false }],
  ['boolean true confirmation', { ...deleteArgs, confirm: true }],
  ['string "true" confirmation', { ...deleteArgs, confirm: 'true' }],
  ['wrong repo in confirmation', { ...deleteArgs, confirm: 'example/other#42' }],
  ['wrong id in confirmation', { ...deleteArgs, confirm: 'example/project#43' }],
]) {
  toolTest(`delete_ruleset makes no API request with ${label}`, async (client, requestLog) => {
    const result = await client.callTool({ name: 'delete_ruleset', arguments: args });
    assert.equal(readFileSync(requestLog, 'utf8'), '');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /confirm/i);
  }, allowProject);
}

toolTest('delete_ruleset sends one DELETE when the typed confirmation matches', async (client, requestLog) => {
  const result = await client.callTool({
    name: 'delete_ruleset',
    arguments: { ...deleteArgs, confirm: typedConfirm },
  });

  assert.equal(readFileSync(requestLog, 'utf8'), 'DELETE /repos/example/project/rulesets/42\n');
  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /42 deleted from example\/project/i);
}, allowProject);

toolTest('delete_ruleset is refused when the allowlist env var is unset', async (client, requestLog) => {
  const result = await client.callTool({
    name: 'delete_ruleset',
    arguments: { ...deleteArgs, confirm: typedConfirm },
  });
  assert.equal(readFileSync(requestLog, 'utf8'), '');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /GITHUB_RULESET_ALLOWED_REPOS/);
});

toolTest('delete_ruleset is refused for a repo outside the allowlist', async (client, requestLog) => {
  const result = await client.callTool({
    name: 'delete_ruleset',
    arguments: { ...deleteArgs, confirm: typedConfirm },
  });
  assert.equal(readFileSync(requestLog, 'utf8'), '');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /allowlist/i);
}, { GITHUB_RULESET_ALLOWED_REPOS: 'example/other,someone/*' });

toolTest('delete_ruleset honours an owner wildcard allowlist entry', async (client, requestLog) => {
  const result = await client.callTool({
    name: 'delete_ruleset',
    arguments: { ...deleteArgs, confirm: typedConfirm },
  });
  assert.equal(readFileSync(requestLog, 'utf8'), 'DELETE /repos/example/project/rulesets/42\n');
  assert.notEqual(result.isError, true);
}, { GITHUB_RULESET_ALLOWED_REPOS: 'other/x, example/*' });

toolTest('delete_ruleset reports an API failure after confirmation', async (client) => {
  const result = await client.callTool({
    name: 'delete_ruleset',
    arguments: { ...deleteArgs, repo: 'private', confirm: 'example/private#42' },
  });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /fixture access denied/i);
}, { GITHUB_RULESET_ALLOWED_REPOS: 'example/private' });

toolTest('list_rulesets displays rules returned by a successful request', async (client) => {
  const result = await client.callTool({ name: 'list_rulesets', arguments: { owner, repo } });

  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /main protection \(ID: 42\)/);
});

toolTest('list_rulesets reports a successful empty response', async (client) => {
  const result = await client.callTool({
    name: 'list_rulesets',
    arguments: { owner, repo: 'empty' },
  });

  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /no rulesets found/i);
});

toolTest('list_rulesets reports a GitHub failure as an MCP tool error', async (client) => {
  const result = await client.callTool({
    name: 'list_rulesets',
    arguments: { owner, repo: 'private' },
  });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /fixture access denied/i);
});

// ---- Input validation -------------------------------------------------------

for (const [label, args] of [
  ['path traversal repo', { owner, repo: '..' }],
  ['dot repo', { owner, repo: '.' }],
  ['slash in owner', { owner: 'a/b', repo }],
  ['encoded traversal', { owner, repo: '..%2f..' }],
  ['non-string owner', { owner: 5, repo }],
  ['missing repo', { owner }],
  ['unknown field', { owner, repo, extra: 1 }],
]) {
  toolTest(`list_rulesets rejects ${label} without any API request`, async (client, requestLog) => {
    const result = await client.callTool({ name: 'list_rulesets', arguments: args });
    assert.equal(readFileSync(requestLog, 'utf8'), '');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /invalid|unknown|required/i);
  });
}

toolTest('check_protection rejects invalid repo and unknown fields', async (client, requestLog) => {
  for (const args of [{ owner, repo: '..' }, { owner, repo, branch: 5 }, { owner, repo, bogus: true }]) {
    const result = await client.callTool({ name: 'check_protection', arguments: args });
    assert.equal(result.isError, true);
  }
  assert.equal(readFileSync(requestLog, 'utf8'), '');
});

for (const id of [0, -1, 1.5, '42', null]) {
  toolTest(`delete_ruleset rejects ruleset_id ${JSON.stringify(id)}`, async (client, requestLog) => {
    const result = await client.callTool({
      name: 'delete_ruleset',
      arguments: { owner, repo, ruleset_id: id, confirm: `example/project#${id}` },
    });
    assert.equal(readFileSync(requestLog, 'utf8'), '');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /ruleset_id/);
  }, allowProject);
}

toolTest('list_templates rejects unexpected arguments', async (client) => {
  const result = await client.callTool({ name: 'list_templates', arguments: { x: 1 } });
  assert.equal(result.isError, true);
});

// ---- apply_ruleset: write gating ---------------------------------------------

toolTest('apply_ruleset dry run stays unrestricted and makes no request', async (client, requestLog) => {
  const result = await client.callTool({
    name: 'apply_ruleset',
    arguments: { owner: 'anyone', repo: 'anything', template: 'standard' },
  });
  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /dry run successful/i);
  assert.equal(readFileSync(requestLog, 'utf8'), '');
});

toolTest('apply_ruleset dry_run:false is refused when the allowlist env var is unset', async (client, requestLog) => {
  const result = await client.callTool({
    name: 'apply_ruleset',
    arguments: { owner, repo, template: 'standard', dry_run: false },
  });
  assert.equal(readFileSync(requestLog, 'utf8'), '');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /GITHUB_RULESET_ALLOWED_REPOS/);
});

toolTest('apply_ruleset dry_run:false is refused outside the allowlist', async (client, requestLog) => {
  const result = await client.callTool({
    name: 'apply_ruleset',
    arguments: { owner, repo, template: 'standard', dry_run: false },
  });
  assert.equal(readFileSync(requestLog, 'utf8'), '');
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /allowlist/i);
}, { GITHUB_RULESET_ALLOWED_REPOS: 'example/other' });

toolTest('apply_ruleset dry_run:false posts once for an allowlisted repo', async (client, requestLog) => {
  const result = await client.callTool({
    name: 'apply_ruleset',
    arguments: { owner, repo, template: 'standard', dry_run: false },
  });
  assert.equal(readFileSync(requestLog, 'utf8'), 'POST /repos/example/project/rulesets\n');
  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /ID: 7/);
}, allowProject);

toolTest('apply_ruleset rejects a non-boolean dry_run', async (client, requestLog) => {
  const result = await client.callTool({
    name: 'apply_ruleset',
    arguments: { owner, repo, template: 'standard', dry_run: 'false' },
  });
  assert.equal(result.isError, true);
  assert.equal(readFileSync(requestLog, 'utf8'), '');
}, allowProject);

// ---- apply_ruleset: custom_ruleset validation --------------------------------

const customBase = {
  name: 'custom',
  target_branches: ['main'],
  enforcement: 'active',
  rules: [{ type: 'restrict_deletions' }],
};

async function dryRun(client, custom) {
  return client.callTool({
    name: 'apply_ruleset',
    arguments: { owner, repo, custom_ruleset: custom },
  });
}

toolTest('custom_ruleset accepts a valid active ruleset', async (client) => {
  const result = await dryRun(client, customBase);
  assert.notEqual(result.isError, true);
});

toolTest('custom_ruleset accepts evaluate enforcement', async (client) => {
  const result = await dryRun(client, { ...customBase, enforcement: 'evaluate' });
  assert.notEqual(result.isError, true);
});

toolTest('custom_ruleset rejects disabled enforcement by default', async (client) => {
  const result = await dryRun(client, { ...customBase, enforcement: 'disabled' });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /GITHUB_RULESET_ALLOW_DISABLE/);
});

toolTest('custom_ruleset allows disabled enforcement with GITHUB_RULESET_ALLOW_DISABLE=1', async (client) => {
  const result = await dryRun(client, { ...customBase, enforcement: 'disabled' });
  assert.notEqual(result.isError, true);
}, { GITHUB_RULESET_ALLOW_DISABLE: '1' });

toolTest('custom_ruleset rejects an unknown enforcement value', async (client) => {
  const result = await dryRun(client, { ...customBase, enforcement: 'off' });
  assert.equal(result.isError, true);
});

toolTest('custom_ruleset rejects empty rules', async (client) => {
  const result = await dryRun(client, { ...customBase, rules: [] });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /rules/i);
});

toolTest('custom_ruleset rejects unknown rule types and malformed rules', async (client) => {
  for (const rules of [[{ type: 'nuke_everything' }], [{ type: 5 }], ['restrict_deletions'], [{ type: 'restrict_deletions', extra: 1 }]]) {
    const result = await dryRun(client, { ...customBase, rules });
    assert.equal(result.isError, true, JSON.stringify(rules));
  }
});

toolTest('custom_ruleset rejects unknown top-level fields', async (client) => {
  const result = await dryRun(client, { ...customBase, conditions: {} });
  assert.equal(result.isError, true);
});

toolTest('custom_ruleset rejects bypass_actors by default', async (client) => {
  const result = await dryRun(client, {
    ...customBase,
    bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'always' }],
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /GITHUB_RULESET_ALLOW_BYPASS/);
});

toolTest('custom_ruleset validates bypass actor enums when bypass is allowed', async (client) => {
  for (const actor of [
    { actor_id: 5, actor_type: 'Everyone', bypass_mode: 'always' },
    { actor_id: 5, actor_type: 'Team', bypass_mode: 'sometimes' },
    { actor_id: -3, actor_type: 'Team', bypass_mode: 'always' },
    { actor_type: 'Team', bypass_mode: 'always' },
  ]) {
    const result = await dryRun(client, { ...customBase, bypass_actors: [actor] });
    assert.equal(result.isError, true, JSON.stringify(actor));
  }
}, { GITHUB_RULESET_ALLOW_BYPASS: '1' });

toolTest('custom_ruleset forwards actor_id for allowed bypass actors', async (client, requestLog, bodyLog) => {
  const result = await client.callTool({
    name: 'apply_ruleset',
    arguments: {
      owner,
      repo,
      dry_run: false,
      custom_ruleset: {
        ...customBase,
        bypass_actors: [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'pull_request' }],
      },
    },
  });
  assert.notEqual(result.isError, true);
  const body = JSON.parse(readFileSync(bodyLog, 'utf8').trim());
  assert.deepEqual(body.bypass_actors, [{ actor_id: 5, actor_type: 'RepositoryRole', bypass_mode: 'pull_request' }]);
}, { ...allowProject, GITHUB_RULESET_ALLOW_BYPASS: '1' });

// ---- Error text sanitisation -------------------------------------------------

toolTest('error text is truncated and token-like strings are redacted', async (client) => {
  const result = await client.callTool({
    name: 'list_rulesets',
    arguments: { owner, repo: 'leaky' },
  });
  const text = result.content[0].text;
  assert.equal(result.isError, true);
  assert.doesNotMatch(text, /ghp_/);
  assert.ok(text.length <= 340, `error text too long: ${text.length}`);
});
