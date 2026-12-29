import assert from 'node:assert/strict';
import test from 'node:test';
import { approvedPlan, packagesOnly, releaseData, summarizeReleaseCoverage } from '../skills/stack-audit/scripts/releases.mjs';

const react = {name:'react',version:'19.1.0'};
const redis = {name:'redis',version:'5.0.0'};
const jsonStream = {name:'JSONStream',version:'1.3.5'};

test('strips local fields, rejects nonexact versions and requires reviewed core pairs', () => {
  assert.deepEqual(approvedPlan({packages:[{...react,path:'private.ts'},react],core:[react],secret:'ignore'}),
    {packages:[react],core:[react]});
  assert.throws(() => approvedPlan({packages:[react],core:[redis]}));
  assert.throws(() => approvedPlan({packages:[{...react,version:'^19.1.0'}],core:[]}));
  assert.throws(() => approvedPlan({packages:[{...react,version:'19.1.0-01'}],core:[]}));
});

test('accepts legacy mixed-case npm names and rejects other invalid names', () => {
  assert.deepEqual(approvedPlan({packages:[jsonStream], core:[jsonStream]}),
    {packages:[jsonStream], core:[jsonStream]});
  assert.deepEqual(packagesOnly([{name:'@Scope/Package', version:'1.0.0'}]), [{name:'@Scope/Package', version:'1.0.0'}]);
  for (const name of ['bad name', 'scope/package', 'https://example.com/pkg', '.hidden', '_hidden', 'a'.repeat(215)]) {
    assert.throws(() => packagesOnly([{name, version:'1.0.0'}]), new RegExp(name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.throws(() => packagesOnly([{name:'react', version:'^19.1.0'}]), /react@\^19\.1\.0/);
});

test('never sends mixed-case npm names to the service', async () => {
  const calls = [];
  const result = await releaseData({packages:[jsonStream, react], core:[jsonStream, react]}, {
    base:'http://127.0.0.1:1234', pause:async () => {},
    fetcher:async (url, options) => {
      const path = new URL(url).pathname;
      const body = JSON.parse(options.body);
      calls.push({path, packages:body.packages});
      if (path === '/api/check') {
        return Response.json({stack:{trackedDependencies:1, untrackedDependencies:0, releasesByMonth:[]}});
      }
      return Response.json({packages:body.packages.map(({name, version}) => ({
        name, installedVersion:version, entryIndex:[{firstLine:'Fix a quirk'}], coverageComplete:true
      }))});
    }
  });
  assert.deepEqual(calls, [
    {path:'/api/release-range', packages:[react]},
    {path:'/api/check', packages:[react]}
  ]);
  assert.deepEqual(result.uncovered, ['JSONStream']);
});

test('makes no request and spends no pause when only mixed-case packages are planned', async () => {
  const calls = [];
  const waits = [];
  const options = {
    base:'http://127.0.0.1:1234',
    pause:async (delay) => waits.push(delay),
    fetcher:async (url) => {
      calls.push(new URL(url).pathname);
      return Response.json({packages:[{name:react.name, installedVersion:react.version}]});
    }
  };
  const plan = {packages:[jsonStream], core:[jsonStream]};
  const full = await releaseData(plan, options);
  assert.deepEqual(calls, []);
  assert.deepEqual(waits, []);
  assert.deepEqual(full.requests, []);
  assert.equal(full.state, 'unavailable');
  const compact = await releaseData(plan, {...options, compact:true});
  assert.deepEqual(calls, []);
  assert.deepEqual(waits, []);
  assert.deepEqual(compact.requests, []);
  assert.deepEqual(compact.coverage,
    [{name:'JSONStream', version:'1.3.5', status:'unavailable', pending:false, partial:false}]);
});

test('keeps mixed-case core coverage unavailable without retrying', async () => {
  const calls = [];
  const waits = [];
  const result = await releaseData({packages:[jsonStream, react], core:[jsonStream, react]}, {
    compact:true, base:'http://127.0.0.1:1234',
    pause:async (delay) => waits.push(delay),
    fetcher:async (_url, {body}) => {
      const {packages} = JSON.parse(body);
      calls.push(packages);
      return Response.json({packages:packages.map(({name, version}) => ({
        name, installedVersion:version, entryIndex:[{firstLine:'Fix a quirk'}], coverageComplete:true
      }))});
    }
  });
  assert.deepEqual(calls, [[react]]);
  assert.deepEqual(waits, []);
  assert.deepEqual(result.coverage, [
    {name:'JSONStream', version:'1.3.5', status:'unavailable', pending:false, partial:false},
    {name:'react', version:'19.1.0', status:'available', pending:false, partial:false}
  ]);
});

test('rejects full-text and entry requests for mixed-case names before requesting', async () => {
  const plan = {packages:[jsonStream], core:[jsonStream]};
  let requests = 0;
  const fetcher = async () => {
    requests++;
    return Response.json({packages:[]});
  };
  await assert.rejects(releaseData(plan, {fullText:{package:jsonStream}, fetcher}),
    /mixed-case package JSONStream/);
  await assert.rejects(releaseData(plan, {fullText:{package:jsonStream}, entryId:'a'.repeat(24), fetcher}),
    /mixed-case package JSONStream/);
  assert.equal(requests, 0);
});

test('sends only exact pairs, batches duplicate names and polls only pending core data before the check', async () => {
  const older = {...react,version:'18.3.0'};
  const calls = [];
  const result = await releaseData({packages:[react,older,redis],core:[react,older]}, {
    base:'http://127.0.0.1:1234', pause:async () => {},
    fetcher:async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push({path:new URL(url).pathname, body});
      assert.equal(options.redirect,'error');
      if (url.endsWith('/api/check')) {
        return Response.json({stack:{trackedDependencies:2, untrackedDependencies:1, releasesByMonth:[]},untrackedPackages:['redis']});
      }
      return Response.json({packages:body.packages.map(({name,version}) => ({
        name,installedVersion:version,pending:calls.length === 1
      }))});
    }
  });
  assert.deepEqual(calls, [
    {path:'/api/release-range',body:{packages:[react]}},
    {path:'/api/release-range',body:{packages:[older]}},
    {path:'/api/release-range',body:{packages:[react]}},
    {path:'/api/check',body:{source:'packages',packages:[react,older,redis]}}
  ]);
  assert.deepEqual(result.uncovered, ['redis']);
  assert.equal(result.state,'complete');
});

test('reports partial and unreachable service evidence without leaking failures', async () => {
  const plan = {packages:[react],core:[react]};
  assert.equal((await releaseData(plan, {fetcher:async () => {throw new Error('sensitive transport error');}})).state,'unavailable');
  const partial = await releaseData(plan,{fetcher:async (url) => url.endsWith('/api/check') ?
    new Response(null,{status:503}) : Response.json({packages:[{name:'react',installedVersion:'19.1.0'}]})});
  assert.equal(partial.state,'partial');
  assert.equal(partial.check,null);
  const credentialedOrigin = new URL('https://example.com');
  credentialedOrigin.username = 'fixture-user';
  credentialedOrigin.password = 'fixture-password';
  await assert.rejects(releaseData(plan, {base:credentialedOrigin.href, fetcher:async () => assert.fail()}),
    /Use an HTTPS service origin or a loopback HTTP origin/);
  await assert.rejects(releaseData({...plan,origin:'http://127.0.0.1:1234'},{
    base:'https://shipfoundry.ai', fetcher:async () => assert.fail()
  }), /differs from the reviewed plan/);
});

test('only reads full text for an approved pair', async () => {
  const plan = {packages:[react],core:[react]};
  await assert.rejects(releaseData(plan,{fullText:{package:redis},fetcher:async () => assert.fail()}));
  await releaseData(plan,{
    fullText:{package:react,cursor:4},
    fetcher:async (_url, options) => {
      assert.deepEqual(JSON.parse(options.body),{packages:[react],fullText:true,cursor:4});
      return Response.json({packages:[]});
    }
  });
});

test('rechecks queued stack work once with the same approved body', async () => {
  const bodies = [];
  const stack = {trackedDependencies:1, untrackedDependencies:0, releasesByMonth:[]};
  const result = await releaseData({packages:[react],core:[]}, {
    base:'http://127.0.0.1:1234', pause:async () => {},
    fetcher:async (_url, {body}) => {
      bodies.push(body);
      return Response.json({stack, coverageRefresh:{path:'/api/check'},
        pendingPackages:bodies.length === 1 ? ['react'] : []});
    }
  });
  assert.equal(bodies.length,2);
  assert.equal(bodies[0],bodies[1]);
  assert.deepEqual(result.check.pendingPackages,[]);
});

test('offline release helper makes no request and rejects a non-index entry ID online', async () => {
  const plan = {packages:[react],core:[react]};
  const fetcher = async () => assert.fail('Unexpected service request');
  assert.deepEqual((await releaseData(plan,{offline:true,fetcher})).requests, []);
  await assert.rejects(releaseData(plan,{fullText:{package:react},entryId:'private/path',fetcher}),
    /entry ID issued by the release index/);
});

test('waits once and refreshes only pending or unavailable compact ranges', async () => {
  const current = {name:'current', version:'1.0.0'};
  const missing = {name:'missing', version:'1.0.0'};
  const pairs = [react, redis, current, missing];
  const calls = [];
  const waits = [];
  const result = await releaseData({packages:pairs, core:pairs}, {
    compact:true, pause:async (delay) => waits.push(delay), fetcher:async (_url, {body}) => {
      calls.push(JSON.parse(body).packages);
      if (calls.length === 2) return Response.json({packages:[
        {name:redis.name, installedVersion:redis.version, entryIndex:[{firstLine:'Restore queued writes'}], coverageComplete:true},
        {name:missing.name, installedVersion:missing.version, pending:true}
      ]});
      return Response.json({packages:[
        {name:react.name, installedVersion:react.version, entryIndex:[{id:'note', firstLine:'Fix paused connections'}], coverageComplete:false},
        {name:redis.name, installedVersion:redis.version, pending:true},
        {name:current.name, installedVersion:current.version, discoveryOutcome:'no_crossing'},
        {name:missing.name, installedVersion:missing.version, entryIndex:[{firstLine:'v1.1.0'}]}
      ]});
    }
  });
  assert.deepEqual(calls, [pairs, [redis, missing]]);
  assert.deepEqual(waits, [60_000]);
  assert.deepEqual(result.coverage.map(({status, partial}) => [status, partial]),
    [['available',true], ['available',false], ['up_to_date',false], ['unavailable',false]]);
});

test('does not continue with release batches or the stack check after a 429', async () => {
  const older = {...react, version:'18.3.0'};
  let calls = 0;
  await assert.rejects(releaseData({packages:[react, older], core:[react, older]}, {
    fetcher:async () => {
      calls++;
      return new Response(null, {status:429});
    }
  }), /HTTP 429/);
  assert.equal(calls, 1);
});

test('reports a bare version label as unavailable and interrupted notes as partial', () => {
  const result = summarizeReleaseCoverage([react, redis], [
    {name:react.name, installedVersion:react.version, discoveryOutcome:'matched',
      entryIndex:[{firstLine:'b500a2ee95134f81d74da7911d7378dd2853d042 19.2.0'},
        {firstLine:'b500a2ee95134f81d74da7911d7378dd2853d042'}], coverageComplete:true},
    {name:redis.name, installedVersion:redis.version, discoveryOutcome:'rate_limited',
      entryIndex:[{firstLine:'Fix client reconnection'}], coverageComplete:true}
  ]);
  assert.deepEqual(result.map(({status, partial}) => [status, partial]),
    [['unavailable',false], ['available',true]]);
});
