import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { calculateWorkerVersion, validateArtifact } from './validate-published-artifact.mjs';

const stable = ['/', '/index.html', '/offline.html', '/manifest.webmanifest', '/favicon.svg', '/theme-bootstrap.js', '/icons/droplink-192.png', '/icons/droplink-512.png', '/icons/droplink-maskable-512.png'];
const powershellValidator = path.join(path.dirname(fileURLToPath(import.meta.url)), 'Validate-PublishedArtifact.ps1');
let temp;
let root;
let web;
let assets;

async function put(relative, content = 'fixture') {
  const target = path.join(root, ...relative.split('/'));
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
}

async function makeFixture() {
  root = path.join(temp, 'artifact');
  web = path.join(root, 'wwwroot');
  assets = [...stable, '/assets/app.js', '/assets/app.css'];
  await mkdir(path.join(web, 'icons'), { recursive: true });
  await mkdir(path.join(web, 'assets'), { recursive: true });
  await writeFile(path.join(web, 'index.html'), '<html><head><link rel="stylesheet" href="/assets/app.css"><link rel="manifest" href="/manifest.webmanifest"></head><body><script src="/assets/app.js"></script></body></html>');
  await writeFile(path.join(web, 'offline.html'), '<html>offline</html>');
  await writeFile(path.join(web, 'manifest.webmanifest'), JSON.stringify({ icons: [{ src: '/icons/droplink-192.png' }, { src: '/icons/droplink-512.png' }, { src: '/icons/droplink-maskable-512.png' }] }));
  await writeFile(path.join(web, 'favicon.svg'), '<svg/>');
  await writeFile(path.join(web, 'theme-bootstrap.js'), '');
  for (const icon of ['droplink-192.png', 'droplink-512.png', 'droplink-maskable-512.png']) await writeFile(path.join(web, 'icons', icon), 'png-fixture');
  await writeFile(path.join(web, 'assets/app.js'), 'console.log("fixture")');
  await writeFile(path.join(web, 'assets/app.css'), 'body { color: black; }');
  await writeFile(path.join(root, 'DropLink.Api.dll'), 'assembly');
  await writeFile(path.join(root, 'DropLink.Core.dll'), 'assembly');
  await writeFile(path.join(root, 'DropLink.Infrastructure.dll'), 'assembly');
  await writeFile(path.join(root, 'DropLink.Api.runtimeconfig.json'), JSON.stringify({ runtimeOptions: { frameworks: [{ name: 'Microsoft.NETCore.App', version: '10.0.0' }, { name: 'Microsoft.AspNetCore.App', version: '10.0.0' }] } }));
  await writeFile(path.join(root, 'DropLink.Api.deps.json'), JSON.stringify({ runtimeTarget: { name: '.NETCoreApp,Version=v10.0' }, targets: {} }));
  if (process.platform === 'win32') await writeFile(path.join(root, 'web.config'), '<configuration><system.webServer><aspNetCore processPath="dotnet" arguments=".\\DropLink.Api.dll" /></system.webServer></configuration>');
  const version = await calculateWorkerVersion(web, assets);
  await writeFile(path.join(web, 'sw.js'), `const VERSION = "${version}";\nconst ASSETS = ${JSON.stringify(assets)};\n`);
}

async function refreshVersion() {
  const workerPath = path.join(web, 'sw.js');
  const worker = await readFile(workerPath, 'utf8');
  const version = await calculateWorkerVersion(web, assets);
  await writeFile(workerPath, worker.replace(/const VERSION = "[0-9a-f]{20}";/, `const VERSION = "${version}";`));
}

test.beforeEach(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), 'droplink-validator-'));
  await makeFixture();
});
test.afterEach(async () => { await rm(temp, { recursive: true, force: true }); });

test('accepts a valid Linux framework-dependent artifact', async () => {
  const result = await validateArtifact(root, process.platform === 'win32' ? 'windows' : 'linux');
  assert.equal(result.allowlistCount, 11);
  assert.equal(result.workerVersion.length, 20);
});

const rejectionCases = [
  ['missing index.html', async () => rm(path.join(web, 'index.html'))],
  ['missing referenced asset', async () => rm(path.join(web, 'assets/app.js'))],
  ['missing required icon', async () => rm(path.join(web, 'icons/droplink-192.png'))],
  ['incorrect worker version', async () => { const p = path.join(web, 'sw.js'); const s = await readFile(p, 'utf8'); await writeFile(p, s.replace(/const VERSION = "[0-9a-f]{20}";/, 'const VERSION = "00000000000000000000";')); }],
  ['unexpected worker allowlist entry', async () => { assets.splice(9, 0, '/extra.txt'); const p = path.join(web, 'sw.js'); const s = await readFile(p, 'utf8'); await writeFile(p, s.replace(/const ASSETS = .*;/, `const ASSETS = ${JSON.stringify(assets)};`)); }],
  ['unexpected frontend asset', async () => put('wwwroot/extra.txt')],
  ['source map', async () => put('wwwroot/assets/app.js.map', '{}')],
  ['reserved-route collision', async () => mkdir(path.join(web, 'api'))],
  ['missing backend assembly', async () => rm(path.join(root, 'DropLink.Core.dll'))],
  ['invalid runtime metadata', async () => writeFile(path.join(root, 'DropLink.Api.runtimeconfig.json'), '{"runtimeOptions":{"framework":{"name":"Microsoft.NETCore.App","version":"10.0.0"}}}')],
  ['unsafe path traversal', async () => { assets[9] = '/../outside.js'; const p = path.join(web, 'sw.js'); const s = await readFile(p, 'utf8'); await writeFile(p, s.replace(/const ASSETS = .*;/, `const ASSETS = ${JSON.stringify(assets)};`)); }],
];

for (const [name, mutate] of rejectionCases) {
  test(`rejects ${name}`, async () => {
    await mutate();
    await assert.rejects(validateArtifact(root, process.platform === 'win32' ? 'windows' : 'linux'));
  });
}

test('rejects a symbolic link filesystem entry when link creation is available', async (t) => {
  try { await symlink(path.join(web, 'index.html'), path.join(web, 'linked-index')); }
  catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') return t.skip('Symbolic-link creation is restricted by this environment.');
    throw error;
  }
  await assert.rejects(validateArtifact(root, process.platform === 'win32' ? 'windows' : 'linux'), /Symbolic link or reparse point/);
});

test('rejects malformed command-line invocation', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./validate-published-artifact.mjs', import.meta.url)), '--mode', 'other', '--artifact', root], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Usage:/);
});

test('rejects invalid IIS XML in Windows validation mode', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows-only IIS integration case.');
  await writeFile(path.join(root, 'web.config'), '<configuration>');
  // The shared validator checks the artifact inventory; the PowerShell wrapper owns IIS XML validation.
  const result = spawnSync('powershell.exe', ['-NoProfile', '-File', path.join(path.dirname(fileURLToPath(import.meta.url)), 'Validate-PublishedArtifact.ps1'), '-ArtifactPath', root], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
});

function runPowerShellValidator(artifactPath, options = {}) {
  const args = ['-NoProfile', '-File', powershellValidator, '-ArtifactPath', artifactPath];
  if (options.runNegativeTests) args.push('-RunNegativeTests');
  return spawnSync('powershell.exe', args, { encoding: 'utf8', cwd: options.cwd });
}

function quotePowerShell(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

test('accepts a relative artifact path from the FileSystem provider location', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell provider-path integration case.');
  const result = runPowerShellValidator('artifact', { cwd: temp });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Validated artifact:/);
});

test('resolves a relative path against a provider location different from the process directory', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell provider-path integration case.');
  const providerLocation = path.join(temp, 'provider location');
  const spacedArtifact = path.join(providerLocation, 'artifact with spaces');
  await mkdir(providerLocation);
  await cp(root, spacedArtifact, { recursive: true });
  const command = [
    `Set-Location -LiteralPath ${quotePowerShell(providerLocation)}`,
    'if ([System.IO.Path]::GetFullPath([Environment]::CurrentDirectory) -eq [System.IO.Path]::GetFullPath((Get-Location).ProviderPath)) { throw "Test precondition failed: provider and process directories match." }',
    `& ${quotePowerShell(powershellValidator)} -ArtifactPath '.\\artifact with spaces'`,
  ].join('; ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-Command', command], { encoding: 'utf8', cwd: temp });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Validated artifact:/);
});

test('continues to accept absolute and previously resolved absolute artifact paths', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell provider-path integration case.');
  const absolute = runPowerShellValidator(root);
  assert.equal(absolute.status, 0, absolute.stderr || absolute.stdout);
  const resolved = spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Resolve-Path -LiteralPath ${quotePowerShell(root)}).Path`], { encoding: 'utf8' });
  assert.equal(resolved.status, 0, resolved.stderr || resolved.stdout);
  const resolvedPath = resolved.stdout.trim();
  assert.ok(path.isAbsolute(resolvedPath), `Expected an absolute resolved path, received: ${resolvedPath}`);
  const previouslyResolved = runPowerShellValidator(resolvedPath);
  assert.equal(previouslyResolved.status, 0, previouslyResolved.stderr || previouslyResolved.stdout);
});

test('rejects missing and non-FileSystem artifact paths', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell provider-path integration case.');
  const missing = runPowerShellValidator(path.join(temp, 'missing artifact'));
  assert.notEqual(missing.status, 0);
  const nonFileSystem = runPowerShellValidator('Registry::HKEY_CURRENT_USER');
  assert.notEqual(nonFileSystem.status, 0);
  assert.match(nonFileSystem.stderr + nonFileSystem.stdout, /FileSystem path/);
});

test('runs negative artifact checks for a relative artifact path', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows PowerShell provider-path integration case.');
  const result = runPowerShellValidator('artifact', { cwd: temp, runNegativeTests: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /PASS negative case: missing index/);
  assert.match(result.stdout, /PASS negative case: invalid web\.config/);
});

test('rejects a Windows junction through the PowerShell wrapper', async (t) => {
  if (process.platform !== 'win32') return t.skip('Windows-only junction integration case.');
  const junction = path.join(web, 'junction');
  const target = path.join(temp, 'outside');
  await mkdir(target);
  const created = spawnSync('cmd.exe', ['/d', '/c', 'mklink', '/J', junction, target], { encoding: 'utf8' });
  if (created.status !== 0) return t.skip('Junction creation is restricted by this environment.');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-File', path.join(path.dirname(fileURLToPath(import.meta.url)), 'Validate-PublishedArtifact.ps1'), '-ArtifactPath', root], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
});
