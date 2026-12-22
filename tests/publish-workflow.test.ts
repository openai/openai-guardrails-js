import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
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
      '.version == $version',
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
