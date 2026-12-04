'use strict';
// The per-module disk quota (spec section 3): one pool for /data and /tmp.
// Reserve before growth, settle after with what actually happened. All
// bookkeeping is synchronous, so two operations racing at the edge cannot
// both pass (the main thread runs one at a time). It is approximate in the
// safe direction: two descriptors extending one file at once each measure
// growth from the same old size, a cut beside another change to its file
// gives back only what its window's end finds the file no longer holds
// (lib/fs-broker/broker.js, sizeChange), and a file no longer linked stays charged for what it
// grows, so usage drifts up, never down; the next spawn's walk measures it afresh (review
// I3), and what a host process changed meanwhile.
const {nodeError} = require('./errors');

const THRESHOLDS = [0.75, 1];

const finite4 = (a, b, c, d) => Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c) && Number.isFinite(d);

class Quota {
  constructor(o) {
    this.maxBytes = o.maxBytes;
    this.maxEntries = o.maxEntries;
    this.enforce = o.enforce === true;
    this.reportFn = o.report || (() => {});
    this.bytes = o.bytes || 0;
    this.entries = o.entries || 0;
    this.armed = {diskMb: THRESHOLDS.map(() => true), diskEntries: THRESHOLDS.map(() => true)};
  }

  reserve(bytes, entries, syscall, virtual) {
    // (an amount that isn't a number is refused, never counted: NaN would
    // stop every later refusal)
    if (!Number.isFinite(bytes) || !Number.isFinite(entries)) throw nodeError('EINVAL', syscall, virtual);
    if ((bytes > 0 && this.bytes + bytes > this.maxBytes) || (entries > 0 && this.entries + entries > this.maxEntries)) {
      if (this.enforce) throw nodeError('ENOSPC', syscall, virtual);
    }
    this.bytes += bytes;
    this.entries += entries;
    this.crossings();
  }

  settle(reservedBytes, reservedEntries, actualBytes, actualEntries) {
    // (one that isn't a number keeps what was reserved counted)
    if (!finite4(reservedBytes, reservedEntries, actualBytes, actualEntries)) return;
    this.bytes = Math.max(0, this.bytes - reservedBytes + actualBytes);
    this.entries = Math.max(0, this.entries - reservedEntries + actualEntries);
    this.crossings();
  }

  // R1 Task 6 (the reviewer's redesign of 11-17): a module's quota shared by
  // its session workers keeps each session's share beside the total, so a
  // session's end gives back exactly what that session was charged. Each
  // session worker's broker charges through its session's view. A share
  // that isn't known (its partition's first walk failed or stopped past the
  // limits) gives nothing back.
  shareOf(sid) {
    if (this.shares == null) this.shares = new Map();
    let share = this.shares.get(sid);
    if (share == null) {
      // (unknown when the build walk failed part-way: a partition it never
      // reached isn't counted)
      // inflight: what its ops have reserved and not yet settled (a decrease
      // never takes those: another op's reservation stays counted)
      share = {bytes: 0, entries: 0, inflightBytes: 0, inflightEntries: 0, known: this.buildFailed !== true};
      this.shares.set(sid, share);
    }
    return share;
  }

  // what a session's broker is given in place of the quota: the same reserve
  // and settle, charged to the total and to the session's share. A decrease
  // takes the total down by at most what the share holds: past it, the
  // session is freeing bytes the total never counted (a share whose first
  // walk failed), and the other sessions' counted bytes stay counted.
  viewFor(sid) {
    const quota = this;
    const share = this.shareOf(sid);
    return {
      // (a share given back at its session's end: an operation still in
      // flight then settles into nothing, never twice)
      // (only growth is reserved: a negative reservation, a copy over a
      // bigger file, is applied at its settle, capped at the share as every
      // decrease is, so a share never goes below 0)
      // (a share given back refuses any new charge under enforce, as the
      // quota refuses: nothing is written uncounted for a session that has
      // ended; under report, nothing is refused, as nothing else is)
      reserve(bytes, entries, syscall, virtual) {
        if (!Number.isFinite(bytes) || !Number.isFinite(entries)) throw nodeError('EINVAL', syscall, virtual);
        if (share.released === true) {
          if (quota.enforce) throw nodeError('ENOSPC', syscall, virtual);
          return;
        }
        const b = Math.max(0, bytes);
        const e = Math.max(0, entries);
        quota.reserve(b, e, syscall, virtual);
        share.bytes += b;
        share.entries += e;
        share.inflightBytes += b;
        share.inflightEntries += e;
      },
      // the quota it charges (a respawn's /tmp gives back to it)
      base: quota,
      settle(reservedBytes, reservedEntries, actualBytes, actualEntries) {
        if (share.released === true || !finite4(reservedBytes, reservedEntries, actualBytes, actualEntries)) return;
        const rb = Math.max(0, reservedBytes);
        const re = Math.max(0, reservedEntries);
        share.inflightBytes = Math.max(0, share.inflightBytes - rb);
        share.inflightEntries = Math.max(0, share.inflightEntries - re);
        // at most what the share holds settled: other ops' reservations stay
        const bytes = Math.max(actualBytes - rb, -(share.bytes - share.inflightBytes));
        const entries = Math.max(actualEntries - re, -(share.entries - share.inflightEntries));
        share.bytes += bytes;
        share.entries += entries;
        quota.settle(0, 0, bytes, entries);
      }
    };
  }

  // a partition counted when the quota was first built (one walk per
  // session): usage null (the walk failed) or truncated leaves the share
  // unknown (what is on disk isn't all counted). A truncated walk's count
  // goes into the total and the share; a failed walk counts 0 (the
  // reviewer's ruling, round 5: failing closed at the limit + 1 on a shared
  // quota refused every session's writes; the under-count is at most that
  // one partition's size, itself written under the quota). A share gives
  // back exactly what it added, whatever it is.
  addMeasured(sid, usage) {
    const share = this.shareOf(sid);
    if (usage == null || usage.truncated === true) share.known = false;
    if (usage == null) return;
    this.settle(0, 0, usage.bytes, usage.entries);
    share.bytes += usage.bytes;
    share.entries += usage.entries;
  }

  // part of a session's share gone (its /tmp emptied at a respawn): at most
  // what the share holds, and nothing from a share that isn't known
  releasePart(sid, bytes, entries) {
    const share = (this.shares != null) ? this.shares.get(sid) : null;
    if (share == null || !share.known) return false;
    const b = Math.min(bytes, share.bytes);
    const e = Math.min(entries, share.entries);
    share.bytes -= b;
    share.entries -= e;
    this.settle(0, 0, -b, -e);
    return true;
  }

  // a session's partition removed: its whole share leaves the total, known
  // or not (the share is exactly what this session added to the total: what
  // its walk counted, and its charges since; an unknown part was never
  // added), and the share is forgotten
  releaseSession(sid) {
    const share = (this.shares != null) ? this.shares.get(sid) : null;
    if (share == null) return false;
    this.shares.delete(sid);
    this.settle(0, 0, -share.bytes, -share.entries);
    share.bytes = 0;
    share.entries = 0;
    share.released = true;
    return true;
  }

  // whether a session's share is known (its /tmp's measure can be given back)
  knows(sid) {
    const share = (this.shares != null) ? this.shares.get(sid) : null;
    return share != null && share.known;
  }

  crossings() {
    [['diskMb', this.bytes, this.maxBytes, 'bytes'], ['diskEntries', this.entries, this.maxEntries, 'entries']].forEach(([key, used, max, unit]) => {
      THRESHOLDS.forEach((t, i) => {
        if (this.armed[key][i] && used >= max * t) {
          this.armed[key][i] = false;
          this.reportFn('quota', `${Math.round(t * 100)}% of ${key} (${used} of ${max} ${unit})`);
        } else if (!this.armed[key][i] && used < max * t) {
          this.armed[key][i] = true;
        }
      });
    });
  }
}

module.exports = {Quota};
