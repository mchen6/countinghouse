'use strict';
// One module's read/write lock: path-resolving operations share it,
// path mutations take it alone, in arrival order, so a module cannot race
// itself between the broker's check and the operation.
//
// A request still waiting can be given up (its signal aborted: a call past
// its deadline): it leaves the queue, rejected ECANCELED, and what queued
// behind it is let in as if it had never asked -- readers behind a writer
// that gave up included. One asked for with its signal aborted already is
// granted if the lock is free for it now, and otherwise refused at once,
// never queued: a wait past its bound still takes what needs no wait.
class RwLock {
  // onQueue(): called when a request is left waiting
  constructor(onQueue) {
    this.readers = 0;
    this.writer = false;
    this.queue = [];
    this.onQueue = onQueue || null;
  }

  // -> Promise, resolved once held; rejected ECANCELED when signal (an
  // AbortSignal, or none) aborts first
  acquire(exclusive, signal) {
    return new Promise((resolve, reject) => {
      const entry = {exclusive, resolve, granted: false, signal: signal || null, onAbort: null};
      this.queue.push(entry);
      this.pump();
      if (entry.granted) return;
      if (entry.signal != null && entry.signal.aborted) {
        this.queue.splice(this.queue.indexOf(entry), 1);
        reject(cancelled());
        this.pump();
        return;
      }
      if (entry.signal != null) {
        entry.onAbort = () => {
          const i = this.queue.indexOf(entry);
          if (i < 0) return;
          this.queue.splice(i, 1);
          reject(cancelled());
          this.pump();
        };
        entry.signal.addEventListener('abort', entry.onAbort, {once: true});
      }
      if (this.onQueue != null) this.onQueue();
    });
  }

  release(exclusive) {
    if (exclusive) this.writer = false; else this.readers--;
    this.pump();
  }

  pump() {
    while (this.queue.length > 0 && !this.writer) {
      const next = this.queue[0];
      if (next.exclusive && this.readers > 0) return;
      this.queue.shift();
      if (next.exclusive) this.writer = true; else this.readers++;
      next.granted = true;
      if (next.onAbort != null) next.signal.removeEventListener('abort', next.onAbort);
      next.resolve();
      if (next.exclusive) return;
    }
  }
}

function cancelled() {
  const e = new Error('the wait for a lock was given up');
  e.code = 'ECANCELED';
  return e;
}

module.exports = {RwLock};
