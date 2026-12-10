// Run with: node --test "tools/**/*.test.mjs"
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failingTests } from './smoke-failures.mjs';

const xml = `<?xml version="1.0"?>
<testsuites><testsuite name="health.spec.ts" tests="3" failures="1">
<testcase name="api health is ok" classname="health.spec.ts" time="0.2"></testcase>
<testcase name="web &quot;welcome&quot; &amp; buttons" classname="web.spec.ts" time="3">
  <failure message="boom" type="FAILURE">stack</failure>
</testcase>
<testcase name="ops health" classname="ops-health.spec.ts" time="0.1"><error message="x"></error></testcase>
<testcase name="skipped one" classname="authenticated.spec.ts"><skipped/></testcase>
</testsuite></testsuites>`;

test('lists only failing/erroring testcases, decoding entities', () => {
  assert.deepEqual(failingTests(xml), [
    '- web.spec.ts > web "welcome" & buttons',
    '- ops-health.spec.ts > ops health',
  ]);
});

test('empty for a green or empty report', () => {
  assert.deepEqual(failingTests(''), []);
  assert.deepEqual(failingTests('<testsuites><testcase name="a" classname="b"></testcase></testsuites>'), []);
});
