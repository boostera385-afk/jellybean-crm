/** How many profiles may be open at once: starts low, and follows how the PC copes. */

const STEP_MS = 10 * 60_000;
const DROP_MS = 60_000;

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

  /** `load`: { memory, cpu }, the free memory and the busy processor share, 0 to 1. */
  update({ start, max, full, load }) {
    const time = this.clock.now();
    if (!this.now) {
      this.now = Math.min(start, max);
      this.changedAt = time;
    }
    const bad = load.memory < 0.15 || load.cpu > 0.92;
    this.badSince = bad ? this.badSince || time : 0;
    if (bad && time - this.badSince >= DROP_MS && time - this.changedAt >= DROP_MS) {
      this.now -= 1;
      this.changedAt = time;
    } else if (full && load.memory > 0.3 && load.cpu < 0.7 && time - this.changedAt >= STEP_MS) {
      this.now += 1;
      this.changedAt = time;
    }
    this.now = Math.max(1, Math.min(this.now, max));
    return this.now;
  }
}

module.exports = { Capacity };
