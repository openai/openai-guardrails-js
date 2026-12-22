// GitHub App installation authentication using Node built-ins only.
// https://docs.github.com/apps/creating-github-apps/authenticating-with-a-github-app
import { sign } from 'node:crypto';
import { appendFileSync } from 'node:fs';

const { CLIENT_ID, PRIVATE_KEY, GITHUB_REPOSITORY, GITHUB_OUTPUT, MODE } = process.env;
if (
  !CLIENT_ID ||
  !PRIVATE_KEY ||
  !GITHUB_OUTPUT ||
  GITHUB_REPOSITORY !== 'openai/openai-guardrails-js' ||
  !['publish', 'version'].includes(MODE)
) {
  throw new Error('Missing release App configuration or unexpected repository or mode');
}

function encode(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

const now = Math.floor(Date.now() / 1000);
const payload = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 300, iss: CLIENT_ID })}`;
const signature = sign('RSA-SHA256', Buffer.from(payload), PRIVATE_KEY.replaceAll('\\n', '\n'));
const jwt = `${payload}.${signature.toString('base64url')}`;

async function request(path, body) {
  const response = await fetch(`https://api.github.com${path}`, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Release App request failed (HTTP ${response.status})`);
  return response.json();
}

const { id } = await request(`/repos/${GITHUB_REPOSITORY}/installation`);
if (!Number.isSafeInteger(id)) throw new Error('Expected a GitHub App installation');
const permissions = { contents: 'write' };
if (MODE === 'version') permissions.pull_requests = 'write';
const { token } = await request(`/app/installations/${id}/access_tokens`, {
  repositories: ['openai-guardrails-js'],
  permissions,
});
if (!token || /[\r\n]/.test(token)) throw new Error('Expected a GitHub App token');
console.log(`::add-mask::${token}`);
appendFileSync(GITHUB_OUTPUT, `token=${token}\n`);
