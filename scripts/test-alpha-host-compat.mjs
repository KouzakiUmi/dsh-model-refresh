import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { configuredRoutes, loadMirrorContracts } from '../lib/mirror-host.mjs';

const root = await mkdtemp(path.join(tmpdir(), 'model-refresh-host-'));
async function write(name, relative, data) {
  const file = path.join(root, 'node_modules', name, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, data);
}
async function hostPackage(name, source) {
  await write(name, 'package.json', JSON.stringify({ name, type: 'module', exports: { '.': { default: './index.js' } } }));
  await write(name, 'index.js', source);
}
const llm = `
export class LlmError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}
export const INVALID_CREDENTIAL_CODE = 'INVALID_CREDENTIAL';
export const resolveImageAttachmentAccess = () => undefined;
export const resolveRetryPolicy = () => ({});
`;
try {
  await hostPackage('@deepseek-ai/dsh-llm-pi-ai', 'export class PiAiAdapter {}');
  await hostPackage('@deepseek-ai/dsh-llm', llm);
  await hostPackage('@deepseek-ai/dsh-launch-environment', 'export const launchEnvironmentOf = () => ({})');
  await hostPackage('@deepseek-ai/dsh-credentials', `
    export const credentialRef = value => value;
    export function normalizeApiKey(raw) {
      const value = raw.trim();
      if (!value) return { ok: false, reason: 'empty' };
      if (value.includes(' ')) return { ok: false, reason: 'illegalCharacters' };
      return { ok: true, value };
    }
  `);
  const pi = '@earendil-works/pi-ai';
  await write(pi, 'package.json', JSON.stringify({ name: pi, type: 'module', exports: {
    './providers/*': { import: './providers/*.js' }, './models': { import: './models.js' },
  } }));
  await write(pi, 'providers/all.js', 'export const builtinProviders = () => [{ id: "test" }]; export const getBuiltinModels = () => []');
  await write(pi, 'models.js', 'export const getSupportedThinkingLevels = () => []');

  const entry = path.join(root, 'host.js');
  const alpha = await loadMirrorContracts({ entry });
  assert.equal(alpha.assertUsableApiKey(' padded-on-purpose ', 'test', 'FIXTURE_KEY'), 'padded-on-purpose');
  for (const raw of ['  ', 'fixture ascii with spaces']) {
    assert.throws(() => alpha.assertUsableApiKey(raw, 'test', 'FIXTURE_KEY'), error =>
      error.code === 'INVALID_CREDENTIAL' && error.message.includes('FIXTURE_KEY') && !error.message.includes(raw));
  }
  // A distinct fixture installation has its own old dsh-llm export.
  const legacyAdapter = '@deepseek-ai/dsh-llm-pi-ai-legacy';
  await write(legacyAdapter, 'probe.js', '');
  const legacyBase = path.join(root, 'node_modules', legacyAdapter, 'node_modules');
  for (const [name, source] of [
    ['@deepseek-ai/dsh-llm-pi-ai', 'export class PiAiAdapter {}'],
    ['@deepseek-ai/dsh-llm', llm + 'export const assertUsableApiKey = raw => "legacy:" + raw.trim()'],
    ['@deepseek-ai/dsh-credentials', 'export const credentialRef = value => value'],
  ]) {
    await mkdir(path.join(legacyBase, name), { recursive: true });
    await writeFile(path.join(legacyBase, name, 'package.json'), JSON.stringify({ name, type: 'module', main: 'index.js' }));
    await writeFile(path.join(legacyBase, name, 'index.js'), source);
  }
  const legacy = await loadMirrorContracts({ entry: path.join(legacyBase, '..', 'probe.js') });
  assert.equal(legacy.assertUsableApiKey(' old ', 'test', 'FIXTURE_KEY'), 'legacy:old');
} finally { await rm(root, { recursive: true, force: true }); }

const dict = (providers, disabled) => ({ options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers }, disabled } });
const row = (provider, profile, disabled) => ({ options: { name: '@deepseek-ai/dsh-llm-pi-ai/provider',
  config: { provider, ...profile }, disabled } });
const read = entries => configuredRoutes({ get: () => ({ entries: () => entries }) });
const profile = { baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'FIXTURE_KEY', compat: { supportsStore: false } };
const result = read([dict({ legacy: profile }), row('flat', profile), row('disabled', profile, true), dict({ oldDisabled: profile }, true)]);
assert.deepEqual([...result], [['legacy', profile], ['flat', profile]]);
assert.notEqual(result.get('flat').compat, profile.compat);
assert.throws(() => read([dict({ same: profile }), row('same', profile)]), /Ambiguous/);

const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8');
let client;
vm.runInNewContext(source, { window: { __ModuleLoader__: { load({ factory }) { client = factory(() => ({})); } } } });
for (const [entries, expected] of [[[], 1], [[{ id: 'model-refresh' }], 0], [[{ options: { id: 'model-refresh' } }], 0]]) {
  let n = 0;
  client.apply({ slots: {
    inject(name, setup) { assert.equal(name, 'settings.section'); setup(); },
    entries: () => entries,
    register(spec) { assert.equal(spec.id, 'model-refresh'); n++; return () => undefined; },
  } });
  assert.equal(n, expected);
}
console.log('ALPHA HOST COMPAT PASSED: old and new key-validator exports, flat and dictionary routes, packed client slot shape');
