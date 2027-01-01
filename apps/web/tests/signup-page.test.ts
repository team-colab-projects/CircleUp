import assert from 'node:assert/strict';
import { createRequire, register } from 'node:module';
import { test } from 'node:test';
import React from 'react';

(globalThis as { React?: typeof React }).React = React;

// Stub CSS module imports across both CJS (apps/web without "type":"module") and ESM loaders.
const req = createRequire(import.meta.url);
req.extensions['.css'] = module => {
  module.exports = {};
};
const cssStubLoader = `export function load(url, context, nextLoad) {
  if (url.endsWith('.css')) {
    return { format: 'module', shortCircuit: true, source: 'export default {};' };
  }
  return nextLoad(url, context);
}`;
register(`data:text/javascript,${encodeURIComponent(cssStubLoader)}`, import.meta.url);

test('SignupPage forces dynamic rendering and reads REGISTRATION_REGION_ID at request time', async () => {
  const prev = process.env.REGISTRATION_REGION_ID;
  try {
    const mod = await import('../src/app/sign-up/page');
    assert.equal(mod.dynamic, 'force-dynamic');

    process.env.REGISTRATION_REGION_ID = '00000000-0000-4000-8000-000000000001';
    const first = mod.default() as { props: { regionId: string } };
    assert.equal(first.props.regionId, '00000000-0000-4000-8000-000000000001');

    process.env.REGISTRATION_REGION_ID = '11111111-1111-4111-8111-111111111111';
    const second = mod.default() as { props: { regionId: string } };
    assert.equal(second.props.regionId, '11111111-1111-4111-8111-111111111111');

    delete process.env.REGISTRATION_REGION_ID;
    const missing = mod.default() as { props: { regionId: string } };
    assert.equal(missing.props.regionId, '');
  } finally {
    if (prev === undefined) delete process.env.REGISTRATION_REGION_ID;
    else process.env.REGISTRATION_REGION_ID = prev;
  }
});
