import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';

const workflow = readFileSync('.github/workflows/publish.yml', 'utf8');
const { on, permissions, jobs } = parse(workflow);
const { plan, validate, publish, 'github-release': release } = jobs;

describe('release boundaries', () => {
  it('plans only from the protected branch with read-only access', () => {
    expect(on).toEqual({ push: { branches: ['main'] }, workflow_dispatch: null });
    expect(permissions).toEqual({});
    expect(plan.if).toBe("github.ref == 'refs/heads/main'");
    expect(plan.permissions).toEqual({ contents: 'read' });
    expect(plan.environment).toBeUndefined();
    expect(plan.steps[1].run).toContain('mode=version');
    expect(plan.steps[1].run).toContain("404) echo 'mode=publish'");
    expect(plan.steps[1].run).toContain("200) echo 'mode=skip'");
    expect(workflow).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|create-github-app-token/);
    for (const [, action] of workflow.matchAll(/uses: (\S+)/g)) {
      expect(action).toMatch(
        /^(actions\/(checkout|setup-node|upload-artifact)|changesets\/action)@[a-f0-9]{40}$/
      );
    }
  });

  it('keeps dependency and project execution on a separate runner without OIDC', () => {
    expect(validate.needs).toBe('plan');
    expect(validate.permissions).toEqual({ contents: 'read' });
    expect(validate.environment).toBeUndefined();
    expect(JSON.stringify(validate)).not.toMatch(/secrets\.|OPENAI_SDKS_APP/);
    expect(validate.steps.map((step: { run?: string }) => step.run).filter(Boolean)).toEqual([
      'npm ci',
      'npm run build',
      'npm run test -- --run',
      'npm run lint',
      expect.stringContaining('npm pack --ignore-scripts'),
    ]);
    expect(validate.steps.at(-1).with).toMatchObject({
      path: 'package.tgz',
      'if-no-files-found': 'error',
    });
  });

  it('publishes only the verified tarball without checkout, dependencies or scripts', () => {
    expect(publish.needs).toEqual(['plan', 'validate']);
    expect(publish.if).toBe(
      "github.ref == 'refs/heads/main' && needs.plan.outputs.mode == 'publish'"
    );
    expect(publish.environment).toBe('publish');
    expect(publish.permissions).toEqual({ actions: 'read', 'id-token': 'write' });
    expect(publish.steps).toHaveLength(3);
    const [node, verify, upload] = publish.steps;
    expect(node.uses).toMatch(/^actions\/setup-node@/);
    expect(node.with).toEqual({ 'node-version': '24', 'package-manager-cache': false });
    expect(verify.env).toMatchObject({
      ARTIFACT: `\${{ needs.validate.outputs.artifact }}`,
      DIGEST: `\${{ needs.validate.outputs.digest }}`,
      VERSION: `\${{ needs.plan.outputs.version }}`,
    });
    for (const check of [
      'GITHUB_RUN_ID',
      'GITHUB_SHA',
      'sha256sum --check',
      '@openai/guardrails',
      'manifest.version, process.env.VERSION',
      '.publishConfig',
    ])
      expect(verify.run).toContain(check);
    expect(upload.run).toBe(
      'npm publish ./package.tgz --ignore-scripts --provenance --access public --registry=https://registry.npmjs.org'
    );
    expect(JSON.stringify(publish)).not.toMatch(
      /secrets\.|checkout|npm ci|npm run|npx|release-token/
    );
  });

  it('uses a short-lived App token only for the GitHub side and always attempts revocation', () => {
    expect(release.needs).toEqual(['plan', 'validate', 'publish']);
    expect(release.if).toContain("needs.validate.result == 'success'");
    expect(release.if).toContain(
      "needs.plan.outputs.mode == 'version' || needs.publish.result == 'success'"
    );
    expect(release.permissions).toEqual({ contents: 'read' });
    expect(release.environment).toBe('publish');
    expect(workflow.match(/secrets\./g)).toHaveLength(1);
    const [checkout, , install, mint, version, tag, revoke] = release.steps;
    expect(checkout.with['persist-credentials']).toBe(false);
    expect(install.run).toBe('npm ci --ignore-scripts');
    expect(mint.env).toMatchObject({
      CLIENT_ID: `\${{ vars.OPENAI_SDKS_APP_CLIENT_ID }}`,
      PRIVATE_KEY: `\${{ secrets.OPENAI_SDKS_APP_PRIVATE_KEY }}`,
    });
    expect(mint.run).toBe('node scripts/release-token.mjs');
    expect(version.if).toBe("needs.plan.outputs.mode == 'version'");
    expect(version.with['github-token']).toBe(`\${{ steps.release-token.outputs.token }}`);
    expect(version.with['version-script']).toBe('npm run version-packages');
    expect(version.with['publish-script']).toBeUndefined();
    expect(tag.if).toBe("needs.publish.result == 'success'");
    expect(tag.run).toContain('gh release create "v$VERSION" --target "$GITHUB_SHA"');
    expect(revoke.if).toContain('always()');
    expect(revoke.run).toBe('gh api --method DELETE /installation/token');
  });
});

it('rejects a second manifest even when npm would strip its directory prefix', () => {
  const directory = mkdtempSync(join(tmpdir(), 'publish-verify-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ['package', 'other']) {
    mkdirSync(join(directory, name));
    writeFileSync(
      join(directory, name, 'package.json'),
      JSON.stringify({
        name: '@openai/guardrails',
        version: '0.3.0',
        publishConfig:
          name === 'package'
            ? { access: 'public' }
            : { '@openai:registry': 'https://example.invalid' },
      })
    );
  }
  const verify = publish.steps[1].run.split("<<'NODE'\n")[1].split('\nNODE')[0];
  function check(paths: string[]) {
    const pack = spawnSync('tar', ['-czf', 'package.tgz', ...paths], { cwd: directory });
    expect(pack.status).toBe(0);
    return spawnSync(
      process.execPath,
      ['--input-type=module', '-', process.env.npm_execpath ?? ''],
      {
        cwd: directory,
        input: verify,
        encoding: 'utf8',
        env: { ...process.env, VERSION: '0.3.0' },
      }
    );
  }
  const valid = check(['package/package.json']);
  expect(valid.status, valid.stderr).toBe(0);
  const duplicate = check(['package/package.json', 'other/package.json']);
  expect(duplicate.status).not.toBe(0);
  expect(duplicate.stderr).toContain('Unexpected package archive entry');
});
