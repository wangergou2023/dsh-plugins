import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const plugins = new URL('../plugins/', import.meta.url);
const scratch = join(tmpdir(), `dsh-comfy-lifecycle-${randomUUID()}`);
for (const key of ['FIRSTLAST', 'IMAGE_EDIT', 'REF2V', 'T2I', 'TXT2MUSIC', 'UPSCALE']) {
  process.env[`DSH_${key}_DATA`] = scratch;
}

function routeFixture() {
  const routes = new Map();
  const webServer = {
    register(route) {
      const key = `${route.kind}:${route.path}`;
      if (routes.has(key)) throw new Error(`duplicate route: ${route.path}`);
      routes.set(key, route);
      return () => routes.delete(key);
    },
  };
  return { routes, webServer };
}

function scope() {
  const cleanups = [];
  return {
    effect(setup) { cleanups.push(setup()); },
    dispose() { for (const release of cleanups.splice(0).reverse()) release(); },
  };
}

function mount(apply, tools) {
  const parent = scope();
  let activate;
  let child;
  apply({
    ...parent,
    tools: { register(definition) {
      if (tools.has(definition.name)) throw new Error(`duplicate tool: ${definition.name}`);
      tools.set(definition.name, definition);
      const release = () => tools.delete(definition.name);
      parent.effect(() => release); // ToolsService owns registrations on the calling context.
      return release;
    } },
    inject(dependencies, callback) {
      assert.deepEqual(dependencies, ['webServer']);
      activate = callback;
    },
  });
  return {
    attach(webServer) {
      assert.equal(child, undefined);
      const resources = scope();
      try { activate({ ...resources, webServer, get: () => webServer }); }
      catch (err) { resources.dispose(); throw err; }
      child = resources;
    },
    detach() { child?.dispose(); child = undefined; },
    dispose() { this.detach(); parent.dispose(); },
  };
}

const entries = readdirSync(plugins, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && entry.name.startsWith('dsh-comfyui-'));
assert.ok(entries.length > 0, 'no ComfyUI plugins discovered');

for (const { name } of entries) {
  const root = new URL(`${name}/`, plugins);
  const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const { apply, inject } = await import(new URL(manifest.exports['.'], root));
  const base = `/api/${name.slice('dsh-'.length)}`;

  test(`${name}: unload, service replacement, and remount`, () => {
    assert.deepEqual(inject, ['tools']);
    const tools = new Map();
    const initial = routeFixture();
    const replacement = routeFixture();
    const plugin = mount(apply, tools);
    const names = [...tools.keys()];
    assert.ok(names.length > 0);
    plugin.attach(initial.webServer);
    assert.ok(initial.routes.has(`exact:${base}/open`));
    assert.ok(initial.routes.has(`exact:${base}/studio`));
    const paths = [...initial.routes.keys()];

    plugin.detach();
    assert.equal(initial.routes.size, 0);
    assert.deepEqual([...tools.keys()], names);
    plugin.attach(replacement.webServer);
    assert.deepEqual([...replacement.routes.keys()], paths);
    plugin.dispose();
    assert.equal(replacement.routes.size, 0);
    assert.equal(tools.size, 0);

    const reloaded = mount(apply, tools);
    reloaded.attach(replacement.webServer);
    assert.deepEqual([...replacement.routes.keys()], paths);
    assert.deepEqual([...tools.keys()], names);
    reloaded.dispose();
    assert.equal(replacement.routes.size, 0);
    assert.equal(tools.size, 0);
  });

  test(`${name}: partial registration rolls back without removing other routes`, () => {
    const fixture = routeFixture();
    const existing = { kind: 'exact', path: `${base}/studio` };
    fixture.webServer.register(existing);
    const plugin = mount(apply, new Map());
    assert.throws(() => plugin.attach(fixture.webServer), /duplicate route/);
    assert.deepEqual([...fixture.routes.values()], [existing]);
    plugin.dispose();
  });
}
