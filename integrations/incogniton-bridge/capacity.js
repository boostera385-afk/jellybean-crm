/** How many profiles may be open at once: starts low, and follows how the PC copes. */

const STEP_MS = 10 * 60_000;
const DROP_MS = 60_000;
/** What an open profile takes until this PC's own profiles were measured, in GB. */
const PROFILE_GB = 1;

/**
 * Memory in GB: free now, what Windows and other programs keep, and what one
 * more profile takes. A share would keep 5 GB unused on a big PC, and leave too
 * little on a small one.
 */
function memoryNeeds({ memory, totalGb = 16, profileGb }) {
  return {
    free: memory * totalGb,
    reserve: Math.max(0.75, totalGb * 0.05),
    each: Math.min(3, Math.max(0.5, profileGb || PROFILE_GB)),
  };
}

/** How many profiles fit beside each other, with `open` of them open already. */
function memoryRoom(load, open) {
  const { free, reserve, each } = memoryNeeds(load);
  return Math.max(1, open + Math.max(0, Math.floor((free - reserve) / each)));
}

class Capacity {
  constructor(clock) {
    this.clock = clock;
    this.now = 0;
    this.changedAt = 0;
    this.badSince = 0;
  }

  /** A new run starts from the PC's own starting number again. */
  reset() {
    this.now = 0;
  }

  /** A profile failed to open: don't add more for a while. */
  trouble() {
    this.changedAt = this.clock.now();
  }

  /**
   * `load`: { memory, cpu }, the free memory and the busy processor share, 0 to 1,
   * with totalGb and profileGb for memoryNeeds.
   */
  update({ start, max, full, load }) {
    const time = this.clock.now();
    if (!this.now) {
      this.now = Math.min(start, max);
      this.changedAt = time;
    }
    const { free, reserve, each } = memoryNeeds(load);
    const bad = free < reserve || load.cpu > 0.92;
    this.badSince = bad ? this.badSince || time : 0;
    if (bad && time - this.badSince >= DROP_MS && time - this.changedAt >= DROP_MS) {
      this.now -= 1;
      this.changedAt = time;
    } else if (
      full &&
      free > reserve + 2 * each &&
      load.cpu < 0.7 &&
      time - this.changedAt >= STEP_MS
    ) {
      this.now += 1;
      this.changedAt = time;
    }
    this.now = Math.max(1, Math.min(this.now, max));
    return this.now;
  }
}

module.exports = { Capacity, memoryNeeds, memoryRoom };
