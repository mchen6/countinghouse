// Runs a test script in a worker whose fs is patched against a broker over a
// fresh tree (root '/data'), or in a plain worker over the same kind of tree
// (root = the real data directory), for the patch and differential tests.
const fs = require('fs');
const path = require('path');
const {Worker} = require('worker_threads');
const {createNamespace} = require('../../lib/fs-broker/namespace');
const {FsBroker} = require('../../lib/fs-broker/broker');
const {FsScheduler} = require('../../lib/fs-broker/scheduler');
const {createBridge} = require('../../lib/fs-broker/server');
const {mkdtemp} = require('./test-tmp');

const ENTRY = path.join(__dirname, 'brokered-worker-entry.js');
const REPO = path.join(__dirname, '..', '..');

async function runBrokered(script, opts) {
  opts = opts || {};
  const usePatch = opts.patch !== false;
  const base = mkdtemp('pw-');
  const dirs = {app: path.join(base, 'app'), data: path.join(base, 'data'), tmp: path.join(base, 'tmp')};
  Object.values(dirs).forEach((d) => fs.mkdirSync(d));
  Object.entries(opts.files || {}).forEach(([name, content]) => fs.writeFileSync(path.join(dirs.data, name), content));
  let bridge = null;
  const ops = {};
  // repo: the worker entry loads the script under a boot grant over it
  // (opts.workerData: more of the worker's own data, as a module worker's -- virtualDrive)
  const data = Object.assign({}, opts.workerData || {}, {script: script, root: dirs.data, fsBridge: null, extra: Object.assign({}, opts.extra || {}, opts.declared ? {base} : {}), repo: fs.realpathSync(REPO)});
  let transferList = [];
  if (usePatch) {
    // (opts.declared(base) -> declared roots, made from the run's own base)
    const ns = createNamespace({moduleRoot: dirs.app, dataDir: dirs.data, tmpDir: dirs.tmp, declared: opts.declared ? opts.declared(base) : [], protectedPaths: []});
    await ns.prepare();
    const scheduler = new FsScheduler({globalCap: 3});
    // (opts.cwd: the module's cwd, a namespace path; else this process's)
    const broker = new FsBroker({name: 't', mode: opts.mode || 'audit', namespace: ns, cwd: opts.cwd || process.cwd(), report: () => {},
      schedule: (fn) => scheduler.submit('t', fn)});
    // countOps: how many broker operations of each kind the script caused
    if (opts.countOps) {
      const handle = broker.handle.bind(broker);
      broker.handle = (op, args) => { ops[op] = (ops[op] || 0) + 1; return handle(op, args); };
    }
    // wrapHandle(handle): the broker's answers, as a test changes them
    if (opts.wrapHandle) broker.handle = opts.wrapHandle(broker.handle.bind(broker));
    bridge = createBridge({broker, scheduler, key: 't'});
    data.fsBridge = bridge.transfer;
    data.root = '/data';
    transferList = bridge.transferList;
  }
  const worker = new Worker(ENTRY, {workerData: data, transferList: transferList});
  try {
    // within: ms the script may take before the worker is ended and the run fails
    let timer = null;
    const bound = opts.within ? new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`the script did not answer within ${opts.within} ms`)), opts.within); }) : null;
    const answer = new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
    let m;
    try { m = await (bound ? Promise.race([answer, bound]) : answer); } finally { if (timer) clearTimeout(timer); }
    return opts.countOps ? Object.assign(m, {ops: ops}) : m;
  } finally {
    await worker.terminate();
    if (bridge) await bridge.close();
    fs.rmSync(base, {recursive: true, force: true});
  }
}

module.exports = {runBrokered};
