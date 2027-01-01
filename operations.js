import { randomInt, randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { StateError } from './state.js';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => [k, canonical(value[k])]));
  return value;
}
export const fingerprint = (value) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

/** At-most-once dispatch, not a claim of exactly-once Telegram delivery. */
export function createOperations({ store, now = Date.now, waitMs = 30_000, maxOperations = 2000 }) {
  const instance = randomUUID();
  const running = new Map();
  const waiters = new Map();
  const scope = (owner, id) => `${owner}:${id}`;
  let closed = false;
  function apply(op, outcome) {
    if (op.state === 'delivered_to_server') return;
    op.state = outcome.failed ? 'failed' : outcome.scheduling_state ? 'scheduled' : 'delivered_to_server';
    op.updated_at = now();
    op.result = { ...op.result, message_id: outcome.message_id };
    if (outcome.failed) op.error = { code: 'TELEGRAM_SEND_FAILED', message: 'Telegram rejected the send', telegram_code: outcome.code };
    else delete op.error;
  }
  async function get(owner, id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9-]{1,128}$/.test(id)) throw new StateError('TELEGRAM_OPERATION_INVALID', 'invalid operation id', 400);
    return store.transaction(owner, (state) => {
      const op = Object.hasOwn(state.operations, id) ? state.operations[id] : null;
      if (!op) throw new StateError('TELEGRAM_OPERATION_NOT_FOUND', 'operation not found', 404);
      if (op.state === 'dispatching' && op.instance !== instance) op.state = 'unknown';
      return { ...op.result, operation_id: op.id, state: op.state, send_state: op.state,
        created_at: op.created_at, updated_at: op.updated_at, ...(op.error ? { error: op.error } : {}) };
    });
  }
  async function settle(owner, update) {
    const chat = update.message?.chat_id, old = update.old_message_id;
    if (!chat || !old) return;
    const outcome = { failed: update._ === 'updateMessageSendFailed', message_id: update.message.id,
      code: update.error?.code, at: now(), chat_id: chat, temporary_id: old,
      scheduling_state: update.message.scheduling_state,
      sending_id: update.message.sending_state?.sending_id };
    const id = await store.transaction(owner, (state) => {
      const op = Object.values(state.operations).find((v) => !['delivered_to_server', 'failed'].includes(v.state) && v.chat_id === chat &&
        (v.temporary_id === old || (v.state === 'scheduled' && v.result?.message_id === old) ||
          (outcome.sending_id && v.sending_id === outcome.sending_id)));
      if (op) { apply(op, outcome); return op.id; }
      state.outcomes ||= [];
      state.outcomes.push(outcome);
      state.outcomes = state.outcomes.filter((v) => now() - v.at < 7 * 86400_000).slice(-1000);
      return null;
    });
    if (id) for (const finish of [...(waiters.get(scope(owner, id)) || [])]) finish();
  }
  async function wait(owner, id) {
    if (waitMs <= 0 || closed) return;
    const key = scope(owner, id);
    let finish;
    const promise = new Promise((resolve) => {
      const listeners = waiters.get(key) || new Set();
      const timer = setTimeout(() => finish(), waitMs);
      finish = () => { clearTimeout(timer); listeners.delete(finish); if (!listeners.size) waiters.delete(key); resolve(); };
      listeners.add(finish); waiters.set(key, listeners);
    });
    // Register first, then read: no early-update or check/register race.
    try { if ((await get(owner, id)).state !== 'pending' || closed) finish(); }
    catch (error) { finish(); throw error; }
    await promise;
  }
  async function execute(owner, { key, request, dispatch, validate }) {
    if (closed) throw new StateError('TELEGRAM_STOPPING', 'adapter is stopping');
    if (key !== undefined && (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(key))) throw new StateError('TELEGRAM_IDEMPOTENCY_INVALID', 'invalid idempotency key', 400);
    const id = key === undefined ? randomUUID() : fingerprint(key);
    const lock = scope(owner, id), digest = fingerprint(request);
    const flight = running.get(lock);
    if (flight) {
      if (flight.digest !== digest) throw new StateError('TELEGRAM_IDEMPOTENCY_CONFLICT', 'key was used for a different request', 409);
      return flight.task;
    }
    const task = (async () => {
      const reserved = await store.transaction(owner, async (state) => {
        const old = Object.hasOwn(state.operations, id) ? state.operations[id] : null;
        if (old) {
          if (old.fingerprint !== digest) throw new StateError('TELEGRAM_IDEMPOTENCY_CONFLICT', 'key was used for a different request', 409);
          return null;
        }
        if (validate) await validate(state);
        if (Object.keys(state.operations).length >= maxOperations) throw new StateError('TELEGRAM_OPERATION_LIMIT', 'operation retention is full; archive state offline, do not silently reuse old keys', 409);
        const op = { id, fingerprint: digest, instance, state: 'dispatching', sending_id: randomInt(1, 0x7fffffff),
          chat_id: request.chat_id, scheduled_at: request.scheduledAt || null, created_at: now(), updated_at: now() };
        state.operations[id] = op;
        return { ...op };
      });
      if (!reserved) return get(owner, id);
      try {
        const message = await dispatch(reserved.sending_id);
        await store.transaction(owner, (state) => {
          const op = state.operations[id];
          op.chat_id = message.chat_id ?? op.chat_id; op.temporary_id = message.id;
          op.result = { ...op.result, chat_id: op.chat_id, message_id: op.result?.message_id ?? message.id };
          if (op.state === 'dispatching') op.state = op.scheduled_at ? 'scheduled' : 'pending';
          const outcome = (state.outcomes || []).find((v) => v.chat_id === op.chat_id && v.temporary_id === op.temporary_id);
          if (outcome) { apply(op, outcome); state.outcomes = state.outcomes.filter((v) => v !== outcome); }
          op.updated_at = now();
        });
        if ((await get(owner, id)).state === 'pending') await wait(owner, id);
      } catch (error) {
        if (error?.code === 'TELEGRAM_STATE_UNREADABLE' || error?.code === 'TELEGRAM_STATE_FULL') throw error;
        if (error?.code === 'TELEGRAM_SEND_LIMIT') {
          await store.transaction(owner, (state) => { const op = state.operations[id]; op.state = 'failed'; op.error = { code: error.code, message: error.message }; });
          throw error;
        }
        await store.transaction(owner, (state) => {
          const op = state.operations[id];
          if (!['delivered_to_server', 'failed'].includes(op.state)) {
            op.state = 'unknown'; op.updated_at = now();
            op.error = { code: 'TELEGRAM_SEND_UNCERTAIN', message: 'Send outcome is uncertain; do not retry with a new key' };
          }
        });
      }
      return get(owner, id);
    })();
    running.set(lock, { digest, task });
    try { return await task; } finally { running.delete(lock); }
  }
  return { execute, get, settle, close: () => {
    closed = true;
    for (const listeners of [...waiters.values()]) for (const finish of [...listeners]) finish();
  } };
}
