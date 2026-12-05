import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ComfyClient } from '../shared/comfy.mjs';

const host = 'http://127.0.0.1:8188';
const json = value => Response.json(value);

test('ComfyUI submits a workflow, polls its history, and downloads the output', async t => {
  t.mock.method(globalThis, 'setTimeout', callback => queueMicrotask(callback));
  const graph = { 1: { class_type: 'SaveVideo', inputs: {} } };
  const output = { filename: 'demo #1.mp4', subfolder: 'sample clips', type: 'output', metadata: { frames: 12 } };
  const entry = { status: { status_str: 'success' }, outputs: { 1: { videos: [output] } } };
  const calls = [];
  let polls = 0;
  t.mock.method(globalThis, 'fetch', async (address, options) => {
    const url = new URL(address);
    calls.push(url.pathname);
    assert.equal(url.origin, host);
    switch (url.pathname) {
      case '/prompt':
        assert.equal(options.method, 'POST');
        assert.deepEqual(JSON.parse(options.body), { prompt: graph });
        return json({ prompt_id: 'job-1' });
      case '/history/job-1': return json(++polls === 1 ? {} : { 'job-1': entry });
      case '/view':
        assert.equal(url.searchParams.get('filename'), output.filename);
        assert.equal(url.searchParams.get('subfolder'), output.subfolder);
        assert.equal(url.searchParams.get('type'), output.type);
        return new Response(Uint8Array.of(1, 2, 3));
      default: assert.fail(`unexpected request: ${address}`);
    }
  });

  const client = new ComfyClient(host + '/');
  const id = await client.submit(graph);
  let ticks = 0;
  const result = await client.wait(id, 60_000, () => ticks++);
  assert.deepEqual(await client.fetchOutput(result), { buffer: Buffer.from([1, 2, 3]), meta: output.metadata });
  assert.equal(ticks, 1);
  assert.deepEqual(calls, ['/prompt', '/history/job-1', '/history/job-1', '/view']);
});
