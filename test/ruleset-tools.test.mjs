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

function toolTest(name, run) {
  test(name, async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'ruleset-mcp-test-'));
    const requestLog = join(tempDir, 'requests.txt');
    writeFileSync(requestLog, '');
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--require', preload, entryPoint],
      env: { GITHUB_TOKEN: 'test-token', TEST_REQUEST_LOG: requestLog },
    });
    const client = new Client({ name: 'ruleset-tool-tests', version: '1.0.0' });
    try {
      await client.connect(transport);
      await run(client, requestLog);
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

for (const [label, args] of [
  ['omitted confirmation', deleteArgs],
  ['false confirmation', { ...deleteArgs, confirm: false }],
  ['string confirmation', { ...deleteArgs, confirm: 'true' }],
]) {
  toolTest(`delete_ruleset makes no API request with ${label}`, async (client, requestLog) => {
    const result = await client.callTool({ name: 'delete_ruleset', arguments: args });
    assert.equal(readFileSync(requestLog, 'utf8'), '');
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /confirm.*true/i);
  });
}

toolTest('delete_ruleset sends one DELETE when confirmation is true', async (client, requestLog) => {
  const result = await client.callTool({
    name: 'delete_ruleset',
    arguments: { ...deleteArgs, confirm: true },
  });

  assert.equal(readFileSync(requestLog, 'utf8'), 'DELETE /repos/example/project/rulesets/42\n');
  assert.notEqual(result.isError, true);
  assert.match(result.content[0].text, /42 deleted from example\/project/i);
});

toolTest('delete_ruleset reports an API failure after confirmation', async (client) => {
  const result = await client.callTool({
    name: 'delete_ruleset',
    arguments: { ...deleteArgs, repo: 'private', confirm: true },
  });

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /fixture access denied/i);
});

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
