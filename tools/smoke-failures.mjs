#!/usr/bin/env node
// Print the failing tests from a Playwright JUnit report, one per line
// ("- <file> > <test title>"). Used by prod-check.yml to put them in the issue.
// Usage: node tools/smoke-failures.mjs [path/to/junit.xml]
// No dependencies; prints nothing when the report is missing or all green.
import { readFileSync } from 'node:fs';

const decode = (s) =>
  s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/** @param {string} xml */
export function failingTests(xml) {
  const out = [];
  for (const block of xml.split(/<testcase\b/).slice(1)) {
    const end = block.indexOf('</testcase>');
    const body = end === -1 ? block : block.slice(0, end);
    if (!/<(failure|error)\b/.test(body)) continue;
    const name = /\bname="([^"]*)"/.exec(body)?.[1] ?? '(unnamed)';
    const file = /\bclassname="([^"]*)"/.exec(body)?.[1];
    out.push(`- ${file ? `${decode(file)} > ` : ''}${decode(name)}`);
  }
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const path = process.argv[2] ?? 'apps/smoke/test-results/junit.xml';
  let xml = '';
  try {
    xml = readFileSync(path, 'utf8');
  } catch {
    // No report (the suite died before writing one): print nothing.
  }
  const lines = failingTests(xml);
  if (lines.length) console.log(lines.join('\n'));
}
