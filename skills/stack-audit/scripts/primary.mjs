import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SERVICE_BASE, serviceOrigin } from './releases.mjs';

function publicUrl(input) {
  const url = new URL(input);
  const host = url.hostname.replace(/\.$/, '');
  if (url.protocol !== 'https:' || url.username || url.password ||
      !host.includes('.') ||
      /^(?:\[|\d+[.]|.*[.](?:localhost|local|internal)$)/i.test(host)) {
    throw new Error('Only public HTTPS source URLs are supported.');
  }
  return url;
}

export async function fetchPrimary(input, {fetcher = fetch, record = () => {},
  maxBytes = 32 * 1024 * 1024, jsonBody, offline = false, serviceBase = SERVICE_BASE} = {}) {
  let url = publicUrl(input);
  if (jsonBody && url.href !== 'https://api.osv.dev/v1/querybatch') {
    throw new Error('Only the OSV batch endpoint accepts a public-source payload.');
  }
  const signal = AbortSignal.timeout(20_000);
  for (let hop = 0; hop <= 5; hop++) {
    if (offline && (/(^|\.)shipfoundry\.ai\.?$/.test(url.hostname) ||
        url.origin === serviceOrigin(serviceBase))) {
      throw new Error('Offline mode skips ShipFoundry requests.');
    }
    record(url.origin);
    const response = await fetcher(url, {signal, credentials:'omit', redirect:'manual',
      method: jsonBody ? 'POST' : 'GET',
      headers:{'User-Agent':'shipfoundry-stack-audit/0.1', Accept:'*/*',
        ...(jsonBody ? {'content-type':'application/json'} : {})},
      body: jsonBody ? JSON.stringify(jsonBody) : undefined});
    const destination = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && destination) {
      await response.body?.cancel();
      if (jsonBody) throw new Error('The advisory endpoint redirected.');
      url = publicUrl(new URL(destination, url));
      continue;
    }
    if (!response.ok) throw new Error('Primary source returned HTTP ' + response.status);
    if (!response.body) return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks = [];
    let length = 0;
    try {
      for (;;) {
        const {done, value} = await reader.read();
        if (done) return Buffer.concat(chunks, length);
        length += value.byteLength;
        if (length > maxBytes) {
          await reader.cancel();
          throw new Error('Primary source exceeded the response size limit.');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  throw new Error('Primary source exceeded the redirect limit.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const args = process.argv.slice(2);
    const [url] = args.filter((arg) => arg !== '--offline');
    const bytes = await fetchPrimary(url, {offline:args.includes('--offline'), record(origin) {
      if (process.env.STACK_AUDIT_FETCH_LOG) {
        appendFileSync(process.env.STACK_AUDIT_FETCH_LOG, origin + '\n');
      }
    }});
    process.stdout.write(bytes);
  } catch (error) {
    console.error(/^Primary source returned HTTP \d+$/.test(error.message) ? error.message : 'Primary source fetch failed.');
    process.exitCode = 1;
  }
}
