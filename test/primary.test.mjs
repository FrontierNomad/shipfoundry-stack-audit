import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchPrimary } from '../skills/stack-audit/scripts/primary.mjs';

test('records each public hop by origin and denies redirects to local destinations', async () => {
  const attempts = [];
  await assert.rejects(fetchPrimary('https://github.com/org/repo/releases', {
    record: (origin) => attempts.push(origin),
    fetcher: async (url, options) => {
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'manual');
      if (url.hostname === 'github.com') {
        return Response.redirect('https://raw.githubusercontent.com/org/repo/ref/CHANGELOG.md');
      }
      return Response.redirect('https://127.0.0.1/private');
    }
  }), /Only public HTTPS/);
  assert.deepEqual(attempts, ['https://github.com', 'https://raw.githubusercontent.com']);
  await assert.rejects(fetchPrimary('https://localhost./private',{fetcher:async () => assert.fail()}), /Only public HTTPS/);
});

test('returns public source bytes and rejects overlong responses', async () => {
  const fetcher = async () => new Response('release notes');
  const url = 'https://example.com/releases';
  assert.equal((await fetchPrimary(url, {fetcher})).toString(), 'release notes');
  await assert.rejects(fetchPrimary(url, {fetcher,maxBytes:5}), /size limit/);
});

test('offline public source reads refuse ShipFoundry and redirects to it', async () => {
  await assert.rejects(fetchPrimary('https://shipfoundry.ai/check', {
    offline:true, fetcher:async () => assert.fail('ShipFoundry request')
  }), /Offline mode/);
  const hosts = [];
  await assert.rejects(fetchPrimary('https://registry.npmjs.org/sample', {
    offline:true,
    fetcher:async (url) => {
      hosts.push(url.hostname);
      return new Response(null, {status:302,headers:{location:'https://shipfoundry.ai/check'}});
    }
  }), /Offline mode/);
  assert.deepEqual(hosts, ['registry.npmjs.org']);
});
