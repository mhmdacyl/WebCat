import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { crc32 } from 'node:zlib';
import express from 'express';
import { createDeployments } from '../dist/deployments.js';

const owner = { id: 1, username: 'owner', role: 'owner' };
const publisher = { id: 2, username: 'publisher', role: 'member' };
const viewer = { id: 3, username: 'viewer', role: 'member' };

// Write a stored ZIP using only built-ins so tests can include paths rejected by ordinary ZIP tools.
function archive(files) {
  const localEntries = [];
  const directory = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const filename = Buffer.from(name);
    const data = Buffer.from(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    localEntries.push(local, filename, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    local.copy(central, 6, 4, 30);
    central.writeUInt32LE(offset, 42);
    directory.push(central, filename);
    offset += local.length + filename.length + data.length;
  }
  const centralBytes = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(centralBytes.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localEntries, centralBytes, end]);
}

async function fixture(t) {
  const dataDir = await mkdtemp(join(tmpdir(), 'webcat-deployments-'));
  const db = new DatabaseSync(join(dataDir, 'webcat.sqlite'));
  const active = new Set([owner.id, publisher.id, viewer.id]);
  const deploy = createDeployments(db, {
    dataDir, appsDomain: 'apps.localhost', appScheme: 'http', isActiveUser: id => active.has(id),
  });
  const app = express();
  app.post('/stage', async (req, res) => res.json(await deploy.stage(req, publisher)));
  app.use(deploy.apps);
  app.use((error, _req, res, _next) => res.status(error.status ?? 500).json({ error: error.message }));
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    deploy.close();
    db.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  function asset(slug, path, headers) {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, headers: { Host: `${slug}.apps.localhost`, ...headers } }, res => {
        res.setEncoding('utf8');
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end();
    });
  }
  async function stage(kind, files, status = 200) {
    const form = new FormData();
    form.append('kind', kind);
    for (const [name, content] of Object.entries(files)) form.append('file', new Blob([content]), name);
    const res = await fetch(`http://127.0.0.1:${port}/stage`, { method: 'POST', body: form });
    const payload = await res.json();
    assert.equal(res.status, status, JSON.stringify(payload));
    return payload;
  }
  return { asset, deploy, stage, active };
}

test('publishes a built ZIP from its output root with web asset types and navigation fallback', async t => {
  const { asset, deploy, stage } = await fixture(t);
  const bundle = archive({
    'Project/package.json': '{"scripts":{"build":"example"}}',
    'Project/index.html': 'Unbuilt project',
    'Project/src/main.ts': 'const unbuilt = true;',
    'Project/dist/index.html': '<title>ZIP fallback</title><link rel="manifest" href="/app.webmanifest">',
    'Project/dist/app.webmanifest': '{"name":"Archive manifest","start_url":"/"}',
    'Project/dist/assets/app.js': 'export default true;',
  });
  const imported = await stage('zip', { 'project.zip': bundle });
  assert.deepEqual(imported.entries, ['Project/dist/index.html']);
  assert.equal(imported.name, 'Archive manifest');
  deploy.publish(publisher, { uploadId: imported.uploadId, slug: 'archive', spa: true });
  assert.match((await asset('archive', '/')).body, /ZIP fallback/);
  assert.match((await asset('archive', '/app.webmanifest')).headers['content-type'], /^application\/manifest\+json(?:;|$)/);
  assert.match((await asset('archive', '/assets/app.js')).headers['content-type'], /^text\/javascript/);
  assert.match((await asset('archive', '/settings', { Accept: 'text/html' })).body, /ZIP fallback/);
  assert.equal((await asset('archive', '/settings', { Accept: 'text/html', 'Sec-Fetch-Mode': 'cors' })).status, 404);
  assert.equal((await asset('archive', '/missing.js', { Accept: 'text/html' })).status, 404);
  assert.equal((await asset('outside', '/')).status, 404);
});

test('preserves hosted icon bytes from manifest and favicon through updates and rollback', async t => {
  const { deploy, stage } = await fixture(t);
  const artwork = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path fill="#b53694" d="M0 0h32v32H0z"/></svg>';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=', 'base64');
  const bundle = archive({
    'Site/index.html': '<title>Icon fixture</title><link rel="manifest" href="config/site.webmanifest">',
    'Site/config/site.webmanifest': JSON.stringify({ icons: [
      { src: '../images/maskable.svg', purpose: 'maskable' },
      { src: '../images/original%20colors.svg?rev=1', purpose: 'any' },
    ] }),
    'Site/images/original colors.svg': artwork,
    'Site/images/maskable.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  });
  const { uploadId } = await stage('zip', { 'icons.zip': bundle });
  deploy.publish(publisher, { uploadId, slug: 'icon-fixture', name: 'Icon fixture' });
  const original = await deploy.icon('icon-fixture');
  assert.equal(original.type, 'image/svg+xml');
  assert.equal(await readFile(original.file, 'utf8'), artwork);

  const replacement = await stage('folder', {
    'Site/index.html': '<title>Icon update</title><base href="/images/"><link rel="shortcut icon" href="new.png">',
    'Site/images/new.png': png,
  });
  deploy.publish(publisher, { uploadId: replacement.uploadId, replaceSlug: 'icon-fixture' });
  const updated = await deploy.icon('icon-fixture');
  assert.equal(updated.type, 'image/png');
  assert.deepEqual(await readFile(updated.file), png);
  deploy.rollback(publisher, 'icon-fixture');
  deploy.setState(publisher, 'icon-fixture', false);
  assert.deepEqual(await deploy.icon('icon-fixture'), original);
});

test('rejects external, escaping, and fake icons, with a bundled favicon fallback', async t => {
  const { deploy, stage } = await fixture(t);
  const ico = Buffer.from('000001000100010100000100200030000000160000002800000001000000020000000100200000000000040000000000000000000000000000000000000026b7eaff00000000', 'hex');
  const files = {
    'Project/package.json': '{"scripts":{"build":"example"}}',
    'Project/index.html': 'Unbuilt project',
    'Project/src/main.ts': 'const unbuilt = true;',
    'Project/outside.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'Project/dist/index.html': '<title>Safe fixture</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="https://127.0.0.1:1/remote.png">',
    'Project/dist/manifest.webmanifest': JSON.stringify({ icons: [
      { src: '//127.0.0.1:1/remote.png' },
      { src: '../outside.svg' },
      { src: 'nested%2ficon.svg' },
      { src: 'pretender.svg' },
    ] }),
    'Project/dist/nested/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'Project/dist/pretender.svg': '<!doctype html><html><script>alert(1)</script></html>',
  };
  const packageWithoutIcon = await stage('zip', { 'no-icons.zip': archive(files) });
  deploy.publish(publisher, { uploadId: packageWithoutIcon.uploadId, slug: 'no-icon' });
  assert.equal(await deploy.icon('no-icon'), null);

  const packageWithIcon = await stage('zip', { 'fallback.zip': archive({ ...files, 'Project/dist/favicon.ico': ico }) });
  deploy.publish(publisher, { uploadId: packageWithIcon.uploadId, slug: 'fallback' });
  const fallback = await deploy.icon('fallback');
  assert.equal(fallback.type, 'image/x-icon');
  assert.deepEqual(await readFile(fallback.file), ico);
  await assert.rejects(deploy.icon('missing'), { status: 404 });
});

test('enforces publisher controls, keeps public links, and supports owner removal', async t => {
  const { asset, deploy, stage, active } = await fixture(t);
  const input = { uploadId: (await deploy.stageHtml(publisher, '<title>First</title>')).uploadId, slug: 'cat' };
  const original = deploy.publish(publisher, input);
  assert.deepEqual(deploy.publish(publisher, input), original);
  assert.equal(deploy.get(viewer, 'cat').url, 'http://cat.apps.localhost/');
  assert.equal(deploy.get(viewer, 'cat').canRemove, false);
  assert.equal(deploy.get(owner, 'cat').canRemove, true);
  assert.equal(deploy.get(owner, 'cat').owned, false);
  const etag = (await asset('cat', '/')).headers.etag;
  const update = { uploadId: (await stage('html', { 'updated.html': '<title>Other</title>' })).uploadId, replaceSlug: 'cat' };
  assert.throws(() => deploy.publish(owner, update), { status: 404 });
  const ownerAttempt = await deploy.stageHtml(owner, '<title>Owner overwrite</title>');
  assert.throws(() => deploy.publish(owner, { uploadId: ownerAttempt.uploadId, replaceSlug: 'cat' }), { status: 403 });
  assert.throws(() => deploy.setState(owner, 'cat', false), { status: 403 });
  assert.throws(() => deploy.rollback(owner, 'cat'), { status: 403 });
  assert.throws(() => deploy.remove(viewer, 'cat'), { status: 403 });
  assert.throws(() => deploy.publish(publisher, { ...update, expectedRevision: 3 }), { status: 409 });
  assert.equal(deploy.publish(publisher, update).revision, 2);
  const changed = await asset('cat', '/', { 'If-None-Match': etag });
  assert.equal(changed.status, 200);
  assert.match(changed.body, /Other/);
  assert.equal(deploy.rollback(publisher, 'cat').revision, 1);
  deploy.setState(publisher, 'cat', false);
  assert.equal((await asset('cat', '/')).status, 404);
  deploy.setState(publisher, 'cat', true);
  active.delete(publisher.id);
  assert.equal((await asset('cat', '/')).status, 200);
  assert.throws(() => deploy.publish(publisher, update), { status: 401 });
  deploy.remove(owner, 'cat');
  assert.equal((await asset('cat', '/')).status, 404);
  const replacement = await deploy.stageHtml(owner, '<title>Replacement</title>');
  assert.throws(() => deploy.publish(owner, { uploadId: replacement.uploadId, slug: 'cat' }), { status: 409 });
});

test('requires a launch-page choice and rejects malformed, escaping, or unbuilt imports', async t => {
  const { asset, deploy, stage } = await fixture(t);
  const folder = await stage('folder', { 'Folder/a.html': 'A', 'Folder/b.html': 'B', 'Folder/café.js': 'export default true;' });
  assert.deepEqual(folder.entries, ['Folder/a.html', 'Folder/b.html']);
  const input = { uploadId: folder.uploadId, name: 'Folder', slug: 'folder' };
  assert.throws(() => deploy.publish(publisher, input), { status: 400 });
  deploy.publish(publisher, { ...input, entry: 'Folder/b.html' });
  assert.equal((await asset('folder', '/')).body, 'B');
  assert.match((await asset('folder', '/caf%C3%A9.js')).body, /export default/);
  const damaged = archive({ 'index.html': 'original HTML bytes' });
  damaged[damaged.indexOf('original HTML bytes')] = 0;
  await stage('zip', { 'damaged.zip': damaged }, 400);
  await stage('zip', { 'traversal.zip': archive({ '../outside.html': 'not deployed' }) }, 400);
  await stage('zip', { 'source.zip': archive({
    'Project/package.json': '{"scripts":{"build":"example"}}',
    'Project/index.html': 'Unbuilt project',
    'Project/src/main.ts': 'const unbuilt = true;',
  }) }, 400);
});
