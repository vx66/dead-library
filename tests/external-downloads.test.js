const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { tempRoot, start, stop, login, readDatabase } = require('./helpers');
const { externalLinks } = require('../lib/validation');

function form(links, files = []) {
  const data = new FormData();
  data.set('title', 'Obra con descargas externas');
  data.set('author', 'Autora');
  data.set('year', '2026');
  data.set('category', 'software');
  data.set('description', 'Una obra con varias opciones de descarga.');
  if (links !== undefined) data.set('external_links', JSON.stringify(links));
  for (const [name, content] of files) data.append('files', new Blob([content]), name);
  return data;
}

test('Valida protocolos, etiquetas, cantidades e identificadores de enlaces', () => {
  assert.deepEqual(externalLinks(JSON.stringify([{ label: ' Descargar aquí ', url: 'https://drive.google.com/file/d/example/view?usp=sharing' }])),
    [{ label: 'Descargar aquí', url: 'https://drive.google.com/file/d/example/view?usp=sharing' }]);
  for (const url of ['javascript:alert(1)', 'data:text/html,test', 'file:///etc/passwd', 'ftp://example.com/file', '//example.com/file',
    'https://user:password@example.com/file', 'https://example.com/file\nnext', 'https:\\example.com', 'https://']) {
    assert.throws(() => externalLinks([{ label: 'Descargar', url }]), /enlace|URL|HTTP|credenciales/i, url);
  }
  assert.throws(() => externalLinks([{ label: '', url: 'https://example.com' }]), /título/);
  assert.throws(() => externalLinks([{ label: 'a'.repeat(101), url: 'https://example.com' }]), /título/);
  assert.throws(() => externalLinks([{ label: 'Dos\nlíneas', url: 'https://example.com' }]), /línea/);
  assert.throws(() => externalLinks('{}'), /50 enlaces/);
  assert.throws(() => externalLinks('invalid JSON'), /formato/);
  assert.throws(() => externalLinks(Array(51).fill({ label: 'Descargar', url: 'https://example.com' })), /50 enlaces/);
  assert.throws(() => externalLinks([{ id: 1, label: 'Descargar', url: 'https://example.com' }]), /Identificador/);
  assert.throws(() => externalLinks([{ id: 1, label: 'A', url: 'https://example.com' }, { id: 1, label: 'B', url: 'https://example.com' }], { allowIds: true }), /Identificador/);
});

test('Obras solo con enlaces, edición combinada, persistencia y eliminación sin archivos ficticios', async () => {
  const directory = fs.mkdtempSync(path.join(tempRoot, 'library-external-'));
  let server;
  try {
    server = await start(directory);
    let headers = await login(server.base);
    const links = [
      { label: 'Descargar desde Drive', url: 'https://drive.google.com/file/d/example/view?usp=sharing' },
      { label: 'Descargar aquí', url: 'https://www.mediafire.com/file/example/archive.zip/file' }
    ];
    const created = await fetch(server.base + '/admin/upload', { method: 'POST', headers, body: form(links) });
    assert.equal(created.status, 200, await created.clone().text());
    const { workId } = await created.json();
    let work = await (await fetch(`${server.base}/api/works/${workId}`)).json();
    assert.deepEqual(work.files, []);
    assert.equal(work.external_links.length, 2);
    assert.deepEqual(work.external_links[0], { ...links[0], host: 'drive.google.com' });
    assert.equal(work.external_links[0].id, undefined);
    assert.deepEqual(fs.readdirSync(path.join(directory, 'uploads')), []);
    assert.equal((await readDatabase(directory, 'SELECT COUNT(*) AS count FROM files'))[0].count, 0);

    const metadataOnly = form(undefined);
    metadataOnly.set('description', 'Descripción editada sin reemplazar enlaces');
    assert.equal((await fetch(`${server.base}/admin/works/${workId}`, { method: 'PUT', headers, body: metadataOnly })).status, 200);
    assert.equal((await (await fetch(`${server.base}/api/works/${workId}`)).json()).external_links.length, 2);
    const adminWork = (await (await fetch(server.base + '/admin/works', { headers })).json())[0];
    const changed = [{ id: adminWork.external_links[0].id, label: 'Descargar EPUB en Drive', url: 'https://drive.google.com/file/d/updated/view' }];
    assert.equal((await fetch(`${server.base}/admin/works/${workId}`, { method: 'PUT', headers, body: form(changed, [['local.txt', 'copy']]) })).status, 200);
    work = await (await fetch(`${server.base}/api/works/${workId}`)).json();
    assert.equal(work.external_links.length, 1);
    assert.equal(work.external_links[0].label, 'Descargar EPUB en Drive');
    assert.equal(work.files.length, 1);
    assert.equal(await (await fetch(server.base + work.files[0].download_url)).text(), 'copy');
    await stop(server);
    server = await start(directory);
    headers = await login(server.base);
    assert.deepEqual((await (await fetch(`${server.base}/api/works/${workId}`)).json()).external_links, work.external_links);
    const persistedAdmin = (await (await fetch(server.base + '/admin/works', { headers })).json())[0];
    assert.equal((await fetch(`${server.base}/admin/links/${persistedAdmin.external_links[0].id}`, { method: 'DELETE', headers })).status, 200);
    assert.equal((await (await fetch(`${server.base}/api/works/${workId}`)).json()).external_links.length, 0);
    assert.equal((await fetch(`${server.base}/admin/works/${workId}`, { method: 'PUT', headers, body: form(links) })).status, 200);
    assert.equal((await fetch(`${server.base}/admin/works/${workId}`, { method: 'DELETE', headers })).status, 200);
    assert.equal((await readDatabase(directory, 'SELECT COUNT(*) AS count FROM external_downloads'))[0].count, 0);
    assert.deepEqual(fs.readdirSync(path.join(directory, 'uploads')), []);
  } finally {
    if (server) await stop(server);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Los enlaces son solo metadatos: el servidor no visita ni descarga las URLs', async () => {
  const directory = fs.mkdtempSync(path.join(tempRoot, 'library-link-no-fetch-'));
  const target = http.createServer((req, res) => { contacts++; res.end('not requested'); });
  let contacts = 0;
  let server;
  target.listen(0, '127.0.0.1');
  await once(target, 'listening');
  try {
    server = await start(directory);
    const headers = await login(server.base);
    const url = `http://127.0.0.1:${target.address().port}/large-file`;
    const created = await fetch(server.base + '/admin/upload', { method: 'POST', headers, body: form([{ label: 'Descargar archivo grande', url }]) });
    assert.equal(created.status, 200);
    const { workId } = await created.json();
    assert.equal((await (await fetch(`${server.base}/api/works/${workId}`)).json()).external_links[0].url, url);
    await fetch(server.base + '/admin/works', { headers });
    assert.equal(contacts, 0);
    assert.deepEqual(fs.readdirSync(path.join(directory, 'uploads')), []);
  } finally {
    if (server) await stop(server);
    await new Promise(resolve => target.close(resolve));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('Enlaces inválidos no dejan subidas huérfanas y los IDs no pueden modificar otra obra', async () => {
  const directory = fs.mkdtempSync(path.join(tempRoot, 'library-link-validation-'));
  let server;
  try {
    server = await start(directory);
    const headers = await login(server.base);
    const unauthorized = await fetch(server.base + '/admin/upload', { method: 'POST', body: form([{ label: 'Link', url: 'https://example.com' }]) });
    assert.equal(unauthorized.status, 401);
    const noCsrf = await fetch(server.base + '/admin/upload', { method: 'POST', headers: { cookie: headers.cookie }, body: form([{ label: 'Link', url: 'https://example.com' }]) });
    assert.equal(noCsrf.status, 403);
    const invalid = await fetch(server.base + '/admin/upload', { method: 'POST', headers, body: form([{ label: 'Unsafe', url: 'javascript:alert(1)' }], [['must-not-stay.txt', 'temporary']]) });
    assert.equal(invalid.status, 400);
    assert.deepEqual(fs.readdirSync(path.join(directory, 'uploads')), []);
    assert.equal((await fetch(server.base + '/admin/upload', { method: 'POST', headers, body: form([]) })).status, 400);
    for (let index = 0; index < 2; index++) {
      assert.equal((await fetch(server.base + '/admin/upload', { method: 'POST', headers, body: form([{ label: `Link ${index}`, url: `https://example.com/${index}` }]) })).status, 200);
    }
    const works = await (await fetch(server.base + '/admin/works', { headers })).json();
    const other = works[1].external_links[0];
    const rejected = await fetch(`${server.base}/admin/works/${works[0].id}`, {
      method: 'PUT', headers, body: form([{ id: other.id, label: 'Changed', url: 'https://example.com/changed' }], [['rollback.txt', 'temporary']])
    });
    assert.equal(rejected.status, 400);
    assert.deepEqual(fs.readdirSync(path.join(directory, 'uploads')), []);
    assert.equal((await (await fetch(`${server.base}/api/works/${works[1].id}`)).json()).external_links[0].label, other.label);
    assert.equal((await fetch(`${server.base}/admin/works/${works[0].id}`, { method: 'PUT', headers, body: form([]) })).status, 400);
    assert.equal((await fetch(`${server.base}/admin/links/99999`, { method: 'DELETE', headers })).status, 404);
  } finally {
    if (server) await stop(server);
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
