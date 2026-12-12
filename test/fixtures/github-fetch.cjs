const { appendFileSync } = require('node:fs');

const leakyToken = 'ghp_' + 'A1b2C3d4E5'.repeat(4);

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

globalThis.fetch = async (url, { method = 'GET', body } = {}) => {
  const target = new URL(url);
  if (target.origin !== 'https://api.github.com') {
    throw new Error('Unexpected API origin in test');
  }

  const request = `${method} ${target.pathname}`;
  appendFileSync(process.env.TEST_REQUEST_LOG, `${request}\n`);
  if (body && process.env.TEST_BODY_LOG) {
    appendFileSync(process.env.TEST_BODY_LOG, `${body}\n`);
  }

  switch (request) {
    case 'DELETE /repos/example/project/rulesets/42':
      return new Response(null, { status: 204 });
    case 'GET /repos/example/project/rulesets':
      return json([{
        id: 42,
        name: 'main protection',
        enforcement: 'active',
        conditions: { ref_name: { include: ['refs/heads/main'], exclude: [] } },
      }]);
    case 'POST /repos/example/project/rulesets':
      return json({ id: 7 }, 201);
    case 'GET /repos/example/leaky/rulesets':
      return json({ message: `bad credentials ${leakyToken} ` + 'x'.repeat(1000) }, 401);
    case 'GET /repos/example/empty/rulesets':
      return json([]);
    case 'GET /repos/example/private/rulesets':
    case 'DELETE /repos/example/private/rulesets/42':
      return json({ message: 'Fixture access denied' }, 403);
    default:
      throw new Error(`Unexpected API request in test: ${request}`);
  }
};
