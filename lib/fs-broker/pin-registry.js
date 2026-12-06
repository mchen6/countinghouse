'use strict';
// The names held at spawn (namespace prepare: the way to a read-only root
// inside a writable one, and to a writable declared folder found through a
// link in one), shared by every broker in the process: a worker whose own
// spawn held nothing -- its root not there then, or not readable -- still
// finds a name another live worker holds busy, as that worker does. A
// broker's names are added when it is made and dropped when it closes
// (its bridge's close: every worker's end, a stuck call's included). One
// made and never closed keeps them busy until the process ends (failing
// closed).
// Across runtime processes nothing is shared: there the broker's look at
// a root's held way at each call (heldWayMoved) is what answers.

class PinRegistry {
  constructor() {
    this.byOwner = new Map();
  }

  add(owner, pins) {
    if (Array.isArray(pins) && pins.length > 0) this.byOwner.set(owner, pins);
  }

  remove(owner) {
    this.byOwner.delete(owner);
  }

  // every held name of the live brokers but owner's own
  others(owner) {
    const out = [];
    for (const [o, pins] of this.byOwner) if (o !== owner) out.push(...pins);
    return out;
  }
}

let shared = null;
function sharedPinRegistry() {
  if (shared == null) shared = new PinRegistry();
  return shared;
}

module.exports = {PinRegistry, sharedPinRegistry};
