import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const stableAssets = [
  '/', '/index.html', '/offline.html', '/manifest.webmanifest', '/favicon.svg',
  '/theme-bootstrap.js', '/icons/droplink-192.png', '/icons/droplink-512.png',
  '/icons/droplink-maskable-512.png',
];
const allowlistPattern = /^\/(?:index\.html|offline\.html|manifest\.webmanifest|favicon\.svg|theme-bootstrap\.js|icons\/droplink-(?:192|512|maskable-512)\.png|assets\/[A-Za-z0-9_-]+\.(?:js|css))$/;
const assetPattern = /^\/assets\/[A-Za-z0-9_-]+\.(?:js|css)$/;
const prohibitedPattern = /(^|\/)(?:\.env(?:\..*)?|launchSettings\.json|appsettings\.Development\.json|node_modules|\.git)(\/|$)|\.(?:map|cs)$|(^|\/)(?:Droppy|droppy-preview)(?:\/|\.|$)|(^|\/)(?:DropLink\.(?:UnitTests|IntegrationTests)|.*\.Tests)\.(?:dll|deps\.json)$/i;

function fail(message) {
  throw new Error(message);
}

async function assertNoLinkPath(target) {
  const absolute = path.resolve(target);
  const parsed = path.parse(absolute);
  let current = parsed.root;
  const segments = absolute.slice(parsed.root.length).split(path.sep).filter(Boolean);
  for (const segment of segments) {
    current = path.join(current, segment);
    try {
      const entry = await lstat(current);
      if (entry.isSymbolicLink()) fail(`Symbolic link or reparse point is not permitted: ${current}`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

async function listTree(root, relative = '') {
  const entries = await readdir(path.join(root, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name;
    const full = path.join(root, ...rel.split('/'));
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) fail(`Symbolic link or reparse point is not permitted: ${rel}`);
    if (stat.isDirectory()) files.push(...await listTree(root, rel));
    else if (stat.isFile()) files.push(rel);
    else fail(`Unsupported filesystem entry in artifact: ${rel}`);
  }
  return files;
}

async function readRequired(file, description) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) fail(`${description} is missing or unsafe.`);
    return await readFile(file);
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`${description} is missing.`);
    throw error;
  }
}

function parseJson(buffer, description) {
  try { return JSON.parse(buffer.toString('utf8')); }
  catch { fail(`${description} is not valid JSON.`); }
}

function mapAsset(webRoot, asset) {
  return path.join(webRoot, ...(asset === '/' ? ['index.html'] : asset.slice(1).split('/')));
}

export async function calculateWorkerVersion(webRoot, assets) {
  const hash = createHash('sha256');
  for (const asset of assets) {
    hash.update(Buffer.from(asset, 'utf8'));
    hash.update(await readFile(mapAsset(webRoot, asset)));
  }
  return hash.digest('hex').slice(0, 20);
}

export async function validateArtifact(artifactPath, mode) {
  if (mode !== 'windows' && mode !== 'linux') fail('Validation mode must be "windows" or "linux".');
  if (typeof artifactPath !== 'string' || artifactPath.length === 0) fail('Artifact path is required.');
  const root = path.resolve(artifactPath);
  await assertNoLinkPath(root);
  const rootStat = await lstat(root).catch(() => null);
  if (!rootStat?.isDirectory() || rootStat.isSymbolicLink()) fail('Artifact directory does not exist or is unsafe.');
  const rootReal = await realpath(root);
  if (rootReal !== root) fail('Artifact root resolves through an unsafe path.');
  const files = (await listTree(root)).sort();
  for (const relative of files) {
    if (prohibitedPattern.test(relative)) fail(`Prohibited development or source artifact found: ${relative}`);
    if (relative.split('/').some((part) => part === '..' || part === '.' || part.includes('\\'))) fail(`Unsafe artifact path: ${relative}`);
  }

  const webRoot = path.join(root, 'wwwroot');
  const webStat = await lstat(webRoot).catch(() => null);
  if (!webStat?.isDirectory() || webStat.isSymbolicLink()) fail('Published wwwroot directory is missing or unsafe.');
  const webFiles = (await listTree(webRoot)).sort();
  for (const reserved of ['api', 'hubs', 'health']) {
    const candidate = path.join(webRoot, reserved);
    if (await lstat(candidate).then(() => true, (error) => error?.code === 'ENOENT' ? false : Promise.reject(error))) {
      fail(`Frontend web root collides with reserved backend route '${reserved}'.`);
    }
  }

  for (const required of ['index.html', 'sw.js', 'manifest.webmanifest', 'offline.html', 'theme-bootstrap.js', 'favicon.svg', 'icons/droplink-192.png', 'icons/droplink-512.png', 'icons/droplink-maskable-512.png']) {
    await readRequired(path.join(webRoot, ...required.split('/')), `Required frontend file ${required}`);
  }
  const worker = (await readRequired(path.join(webRoot, 'sw.js'), 'Generated service worker')).toString('utf8');
  const versionMatch = worker.match(/const VERSION = "([0-9a-f]{20})";/);
  const assetsMatch = worker.match(/const ASSETS = (\[[^;]*\]);/);
  if (!versionMatch || !assetsMatch) fail('Generated service worker does not contain expected version and allowlist declarations.');
  let assets;
  try { assets = JSON.parse(assetsMatch[1]); } catch { fail('Generated service-worker allowlist is not valid JSON.'); }
  if (!Array.isArray(assets) || assets.length < 11 || assets[0] !== '/' || assets[1] !== '/index.html') fail('Generated service-worker allowlist does not match the required stable path prefix.');
  for (let i = 0; i < stableAssets.length; i++) if (assets[i] !== stableAssets[i]) fail(`Unexpected service-worker allowlist path at position ${i}.`);
  const seen = new Set();
  for (const asset of assets) {
    if (typeof asset !== 'string' || (asset !== '/' && !allowlistPattern.test(asset))) fail(`Unsafe or unexpected service-worker allowlist path: ${String(asset)}`);
    if (seen.has(asset)) fail(`Duplicate service-worker allowlist path: ${asset}`);
    seen.add(asset);
    const mapped = mapAsset(webRoot, asset);
    const relative = path.relative(webRoot, mapped);
    if (relative.startsWith('..') || path.isAbsolute(relative)) fail(`Precache path escapes wwwroot: ${asset}`);
    await readRequired(mapped, `Precache file ${asset}`);
  }
  const assetsOnly = assets.filter((asset) => asset.startsWith('/assets/'));
  if (assetsOnly.length < 2 || assetsOnly.some((asset) => !assetPattern.test(asset)) || !assetsOnly.some((asset) => asset.endsWith('.js')) || !assetsOnly.some((asset) => asset.endsWith('.css'))) fail('Service-worker allowlist must contain generated JavaScript and CSS assets only.');
  const expectedWeb = [...stableAssets.slice(1).map((asset) => asset.slice(1)), 'sw.js', ...assetsOnly.map((asset) => asset.slice(1))].sort();
  if (webFiles.join('\n') !== expectedWeb.join('\n')) {
    const unexpected = webFiles.filter((file) => !expectedWeb.includes(file));
    const missing = expectedWeb.filter((file) => !webFiles.includes(file));
    fail(`Frontend inventory mismatch. Unexpected: [${unexpected.join(', ')}]; missing: [${missing.join(', ')}]`);
  }

  const index = (await readFile(path.join(webRoot, 'index.html'), 'utf8'));
  for (const match of index.matchAll(/(?:src|href)="(\/[^"?#]+)"/g)) {
    const reference = match[1];
    if (reference.startsWith('//') || /^\/(?:api|hubs|health)(?:\/|$)/.test(reference) || !/^\/(?:assets\/[A-Za-z0-9_-]+\.(?:js|css)|favicon\.svg|manifest\.webmanifest|theme-bootstrap\.js)$/.test(reference)) fail(`Unexpected runtime HTML reference: ${reference}`);
    await readRequired(mapAsset(webRoot, reference), `HTML asset reference ${reference}`);
  }
  if ([...index.matchAll(/(?:src|href)="https?:\/\/[^"?#]+"/g)].length) fail('External runtime references are not permitted in index.html.');
  const manifest = parseJson(await readFile(path.join(webRoot, 'manifest.webmanifest')), 'Web app manifest');
  if (!Array.isArray(manifest.icons)) fail('Web app manifest icon list is missing.');
  for (const icon of manifest.icons) {
    if (typeof icon?.src !== 'string' || !/^\/icons\/[A-Za-z0-9_-]+\.png$/.test(icon.src)) fail(`Manifest icon reference is unsafe: ${String(icon?.src)}`);
    await readRequired(mapAsset(webRoot, icon.src), `Manifest icon reference ${icon.src}`);
  }
  for (const cssAsset of assetsOnly.filter((asset) => asset.endsWith('.css'))) {
    const css = (await readFile(mapAsset(webRoot, cssAsset), 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '');
    if (/(?:@import\s+(?:url\()?\s*["']?https?:|url\(\s*["']?(?:https?:)?\/\/)/i.test(css)) fail(`Unexpected external runtime URL found in stylesheet: ${cssAsset}`);
  }
  const calculatedVersion = await calculateWorkerVersion(webRoot, assets);
  if (calculatedVersion !== versionMatch[1]) fail(`Service-worker cache version mismatch. Worker=${versionMatch[1]}, calculated=${calculatedVersion}.`);

  for (const required of ['DropLink.Api.dll', 'DropLink.Api.deps.json', 'DropLink.Api.runtimeconfig.json', 'DropLink.Core.dll', 'DropLink.Infrastructure.dll']) await readRequired(path.join(root, required), `Required backend publish file ${required}`);
  if (mode === 'windows') await readRequired(path.join(root, 'web.config'), 'Required backend publish file web.config');
  const runtime = parseJson(await readFile(path.join(root, 'DropLink.Api.runtimeconfig.json')), 'Published runtime metadata');
  const frameworks = runtime?.runtimeOptions?.frameworks;
  const core = Array.isArray(frameworks) ? frameworks.filter((f) => f?.name === 'Microsoft.NETCore.App' && /^10\.0\./.test(f.version)) : [];
  const asp = Array.isArray(frameworks) ? frameworks.filter((f) => f?.name === 'Microsoft.AspNetCore.App' && /^10\.0\./.test(f.version)) : [];
  if (core.length !== 1 || asp.length !== 1 || runtime.runtimeOptions.framework) fail('Publish output is not framework-dependent on both .NET 10 and ASP.NET Core 10 shared frameworks.');
  const deps = parseJson(await readFile(path.join(root, 'DropLink.Api.deps.json')), 'Published dependency manifest');
  if (!deps.runtimeTarget?.name || !deps.targets || typeof deps.targets !== 'object') fail('Published dependency manifest is incomplete.');

  return { root, fileCount: files.length, totalBytes: (await Promise.all(files.map(async (file) => (await lstat(path.join(root, ...file.split('/')))).size))).reduce((sum, size) => sum + size, 0), workerVersion: calculatedVersion, allowlistCount: assets.length, mode };
}

function parseArguments(args) {
  let mode;
  let artifactPath;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mode' && !mode) mode = args[++i];
    else if (args[i] === '--artifact' && !artifactPath) artifactPath = args[++i];
    else if (args[i] === '--json' && !json) json = true;
    else fail('Usage: node validate-published-artifact.mjs --mode windows|linux --artifact <path> [--json]');
  }
  if (!mode || !artifactPath || (mode !== 'windows' && mode !== 'linux')) fail('Usage: node validate-published-artifact.mjs --mode windows|linux --artifact <path> [--json]');
  return { mode, artifactPath, json };
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  try {
    const args = parseArguments(process.argv.slice(2));
    const result = await validateArtifact(args.artifactPath, args.mode);
    process.stdout.write(args.json ? `${JSON.stringify(result)}\n` : `Validated artifact: ${result.root}\nFiles: ${result.fileCount}; bytes: ${result.totalBytes}\nService worker version: ${result.workerVersion}; allowlist entries: ${result.allowlistCount}\n`);
  } catch (error) {
    process.stderr.write(`Artifact validation failed: ${error instanceof Error ? error.message : 'invalid artifact'}\n`);
    process.exitCode = 1;
  }
}
