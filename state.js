import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

export class StateError extends Error {
  constructor(code, message, status = 503) { super(message); this.code = code; this.status = status; }
}

/** One adapter process per data volume. Never silently reset corrupt state. */
export function createStateStore({ root, secret, maxBytes = 8 * 1024 * 1024 }) {
  const queues = new Map();
  function check(owner) {
    if (typeof owner !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(owner)) {
      throw new StateError('TELEGRAM_ACCOUNT_INVALID', 'invalid account id', 400);
    }
  }
  const path = (owner) => join(root, 'users', owner, 'bridge-state.enc');
  const key = (owner) => createHmac('sha256', secret).update(`bridge-state:v1:${owner}`).digest();
  async function load(owner) {
    check(owner);
    let bytes;
    try { bytes = await readFile(path(owner)); }
    catch (error) {
      if (error.code === 'ENOENT') return { version: 1, epoch: randomUUID(), next_event: 1, events: [], seen: [], operations: {}, subscription: null };
      throw error;
    }
    try {
      if (bytes.length > maxBytes + 32 || bytes[0] !== 1) throw new Error('invalid envelope');
      const decipher = createDecipheriv('aes-256-gcm', key(owner), bytes.subarray(1, 13));
      decipher.setAAD(Buffer.from(owner));
      decipher.setAuthTag(bytes.subarray(13, 29));
      const value = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(29)), decipher.final()]).toString('utf8'));
      if (value.next_event === undefined && Number.isSafeInteger(value.sequence) && value.sequence >= 0) value.next_event = value.sequence + 1;
      if (value.version !== 1 || !value.epoch || !Number.isSafeInteger(value.next_event) || value.next_event < 1 ||
        !Array.isArray(value.events) || !Array.isArray(value.seen) || !value.operations || typeof value.operations !== 'object' || Array.isArray(value.operations) ||
        value.events.some((event) => !Number.isSafeInteger(event.sequence) || event.sequence < 1 || event.sequence >= value.next_event) ||
        (value.subscription && (!Number.isSafeInteger(value.subscription.cursor) || value.subscription.cursor < 0 || value.subscription.cursor >= value.next_event))) throw new Error('invalid state');
      const subscription = value.subscription;
      if (subscription && !subscription.epoch) {
        if (!subscription.enabled || subscription.revision !== 1) {
          subscription.cursor = value.next_event - 1;
          value.events = [];
          value.seen = [];
        }
        subscription.epoch = value.epoch;
      }
      return value;
    } catch {
      throw new StateError('TELEGRAM_STATE_UNREADABLE', 'encrypted bridge state cannot be opened; restore its matching key and backup');
    }
  }
  async function save(owner, value) {
    let plaintext = Buffer.from(JSON.stringify(value));
    if (plaintext.length > maxBytes && value.events.length) {
      let excess = plaintext.length - maxBytes;
      let count = 0;
      while (excess > 0 && count < value.events.length) {
        excess -= Buffer.byteLength(JSON.stringify(value.events[count])) + 1;
        count++;
      }
      value.events.splice(0, count);
      plaintext = Buffer.from(JSON.stringify(value));
    }
    if (plaintext.length > maxBytes) throw new StateError('TELEGRAM_STATE_FULL', 'bridge state limit reached');
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key(owner), iv);
    cipher.setAAD(Buffer.from(owner));
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const dir = join(root, 'users', owner);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temporary = `${path(owner)}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), encrypted])); await file.sync(); }
      finally { await file.close(); }
      await rename(temporary, path(owner));
      const directory = await open(dir, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } finally { await rm(temporary, { force: true }); }
  }
  function enqueue(owner, run) {
    check(owner);
    const previous = queues.get(owner) || Promise.resolve();
    const next = previous.catch(() => {}).then(run);
    queues.set(owner, next);
    next.finally(() => { if (queues.get(owner) === next) queues.delete(owner); }).catch(() => {});
    return next;
  }
  function transaction(owner, change) {
    return enqueue(owner, async () => {
      const value = await load(owner);
      const result = await change(value);
      await save(owner, value);
      return result;
    });
  }
  return {
    transaction,
    read: (owner) => enqueue(owner, () => load(owner)),
    drain: async () => { await Promise.all([...queues.values()]); },
  };
}
