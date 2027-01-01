import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { StateError } from './state.js';
import { formatMessage, formatReactions } from './format.js';

function configure(state, enabled, chats, types, delivery, rule = null, since = 0) {
  const previous = state.subscription;
  const same = (before, after) => before.length === after.length && before.every(value => after.includes(value));
  if (enabled && previous?.enabled === enabled && previous.delivery === delivery && same(previous.chats, chats) && same(previous.types, types)
      && JSON.stringify(previous.rule || null) === JSON.stringify(rule)) {
    return structuredClone(previous);
  }
  state.epoch = randomUUID();
  state.next_event = 1;
  state.events = [];
  state.seen = [];
  state.subscription = { enabled, chats, types, delivery, rule, since, epoch: state.epoch, cursor: 0,
    revision: (previous?.revision || 0) + 1, failures: 0, retry_at: 0 };
  return structuredClone(state.subscription);
}

export function revokeSubscription(state) {
  configure(state, false, [], [], 'poll');
  delete state.wakeups;
}

export function webhookSignature(secret, timestamp, body) {
  return `v1=${createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')}`;
}
export function verifyWebhook({ secret, timestamp, body, signature, now = Date.now(), toleranceMs = 300_000 }) {
  if (typeof timestamp !== 'string' || !/^\d{10,13}$/.test(timestamp) || Math.abs(now - Number(timestamp) * 1000) > toleranceMs) return false;
  const expected = Buffer.from(webhookSignature(secret, timestamp, body));
  const actual = Buffer.from(String(signature || ''));
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
export function createEvents({ store, root, now = Date.now, webhook = null, policy = null, deliver = globalThis.fetch, maxEvents = 2000, retentionMs = 7 * 86400_000 }) {
  const delivering = new Set();
  const kinds = new Set(['message.new', 'message.content', 'message.edited', 'message.deleted', 'message.reactions']);
  const seenLimit = maxEvents * 4;
  const internal = policy?.internal === true;
  if (webhook) {
    const url = new URL(webhook.url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || !webhook.secret || webhook.secret.length < 32) throw new Error('invalid fixed webhook configuration');
    if (!internal && url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('webhook requires HTTPS except loopback');
  }
  function prune(state) {
    state.events = state.events.filter((e) => now() - e.created_at < retentionMs).slice(-maxEvents);
    state.seen ||= [];
    state.seen = state.seen.filter((v) => now() - v.at < retentionMs).slice(-seenLimit);
  }
  function matches(sub, type, chat) {
    return sub?.enabled && sub.types.includes(type) && (!sub.chats.length || sub.chats.includes(chat));
  }
  async function subscription(owner, options, checkScope) {
    if (options === undefined) return (await store.read(owner)).subscription;
    const { enabled, chats = [], types = [...kinds], delivery = 'poll' } = options;
    if (typeof enabled !== 'boolean' || !Array.isArray(chats) || chats.length > 100 || chats.some((v) => !Number.isSafeInteger(v) || !v) ||
      !Array.isArray(types) || !types.length || types.some((v) => !kinds.has(v)) || !['poll', 'webhook'].includes(delivery)) throw new StateError('TELEGRAM_SUBSCRIPTION_INVALID', 'invalid subscription', 400);
    if (delivery === 'webhook' && !webhook) throw new StateError('TELEGRAM_WEBHOOK_UNAVAILABLE', 'fixed webhook is not configured', 409);
    if (!policy && options.rule !== undefined) throw new StateError('TELEGRAM_SUBSCRIPTION_INVALID', 'unsupported rule', 400);
    const rule = policy?.incomingRule({ ...options, types, chats, delivery }, internal) ?? null;
    if (internal && enabled && delivery === 'webhook' && !rule) throw new StateError('TELEGRAM_SUBSCRIPTION_INVALID', 'incoming rule required', 400);
    if (enabled && checkScope) await checkScope(rule, chats);
    return store.transaction(owner, (state) => {
      if (options.expected_revision !== undefined && options.expected_revision !== (state.subscription?.revision ?? 0)) {
        throw new StateError('TELEGRAM_SUBSCRIPTION_CHANGED', 'subscription changed; refresh settings', 409);
      }
      prune(state);
      return configure(state, enabled, [...new Set(chats)], [...new Set(types)], delivery, rule, now());
    });
  }
  async function ingest(owner, update, isPrivate) {
    let type, payload, chat, identity;
    if (update._ === 'updateNewMessage') {
      if (!update.message || update.message.is_outgoing) return; // Avoid agent self-trigger loops.
      type = 'message.new'; chat = update.message.chat_id; payload = { message: formatMessage(update.message) };
      identity = `${type}:${chat}:${update.message.id}`;
    } else if (update._ === 'updateMessageContent') {
      type = 'message.content'; chat = update.chat_id;
      payload = { message: formatMessage({ id: update.message_id, chat_id: chat, content: update.new_content }) };
    } else if (update._ === 'updateMessageEdited') {
      type = 'message.edited'; chat = update.chat_id; payload = { message_id: update.message_id, edit_date: update.edit_date };
    } else if (update._ === 'updateDeleteMessages') {
      if (!update.is_permanent || update.from_cache) return;
      type = 'message.deleted'; chat = update.chat_id; payload = { message_ids: update.message_ids };
    } else if (update._ === 'updateMessageInteractionInfo' || update._ === 'updateMessageReactions') {
      type = 'message.reactions'; chat = update.chat_id;
      payload = { message_id: update.message_id, reactions: formatReactions(update.interaction_info?.reactions || { reactions: update.reactions || [] }) };
    } else return;
    const digest = identity || createHash('sha256').update(JSON.stringify({ type, chat, payload })).digest('hex');
    return store.transaction(owner, async (state) => {
      prune(state);
      if (!matches(state.subscription, type, chat)) return null;
      if (state.subscription.rule && !await policy?.matchesRule({ state, update, chat, payload, isPrivate })) return null;
      // New messages dedupe by Telegram id. Other updates may legitimately return to an older value.
      const last = state.seen.findLast((v) => v.stream === `${type}:${chat}:${update.message_id || ''}`);
      if ((identity && state.seen.some((v) => v.key === digest)) || (!identity && last?.key === digest)) return null;
      const sequence = state.next_event++;
      const event = { id: `${owner}:${state.epoch}:${sequence}`, sequence, owner, type, chat_id: chat, created_at: now(), ...payload };
      state.events.push(event);
      state.seen.push({ key: digest, stream: `${type}:${chat}:${update.message_id || ''}`, at: now() });
      prune(state);
      return event;
    });
  }
  function page(state, { after = 0, limit = 100, epoch } = {}) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new StateError('TELEGRAM_CURSOR_INVALID', 'invalid event cursor or limit', 400);
    if (epoch !== undefined && epoch !== state.epoch) throw new StateError('TELEGRAM_CURSOR_EXPIRED', 'subscription changed; restart without a cursor', 409);
    prune(state);
    const oldest = state.events[0]?.sequence ?? state.next_event;
    if (after > state.next_event - 1) throw new StateError('TELEGRAM_CURSOR_INVALID', 'cursor is ahead of journal', 400);
    const events = state.events.filter((e) => e.sequence > after).slice(0, limit);
    return { events, epoch: state.epoch, next_cursor: events.at(-1)?.sequence ?? Math.max(after, oldest - 1), oldest_cursor: oldest - 1,
      replay_gap: after < oldest - 1, has_more: state.events.some((e) => e.sequence > (events.at(-1)?.sequence ?? after)) };
  }
  async function list(owner, options) {
    return page(await store.read(owner), options);
  }
  async function owners() {
    try {
      const dirs = await readdir(join(root, 'users'), { withFileTypes: true });
      return dirs.filter((v) => v.isDirectory() && /^[A-Za-z0-9_-]{1,128}$/.test(v.name)).map((v) => v.name);
    } catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  }
  async function deliverOne(owner) {
    if (!webhook || delivering.has(owner)) return;
    delivering.add(owner);
    try {
      const state = await store.read(owner), sub = state.subscription;
      if (!sub?.enabled || sub.delivery !== 'webhook' || sub.retry_at > now()) return;
      if (Boolean(sub.rule) !== internal) return;
      const batch = page(state, { after: sub.cursor, limit: internal ? 1 : 100 });
      if (!batch.events.length && !batch.replay_gap) return;
      let ok = false, outcome;
      if (policy) {
        ({ ok, outcome } = await policy.sendBatch({ owner, batch, state, now, webhook, deliver, internal }));
      } else {
        const body = JSON.stringify({ version: 1, owner, ...batch });
        const timestamp = String(Math.floor(now() / 1000));
        try {
          const response = await deliver(webhook.url, { method: 'POST', redirect: 'error', body,
            headers: { 'content-type': 'application/json', 'x-bridge-timestamp': timestamp,
              'x-bridge-signature': webhookSignature(webhook.secret, timestamp, body) }, signal: AbortSignal.timeout(10_000) });
          ok = response.ok;
          await response.body?.cancel();
        } catch {}
      }
      return await store.transaction(owner, (current) => {
        const active = current.subscription;
        if (!active?.enabled || current.epoch !== batch.epoch || active.revision !== sub.revision) return;
        if (batch.replay_gap) active.replay_gap = true;
        if (ok && internal) active.last_result = { status: outcome, at: now() };
        if (ok) { active.cursor = Math.max(active.cursor, batch.next_cursor, batch.oldest_cursor); active.failures = 0; active.retry_at = 0; }
        else { active.failures = Math.min(active.failures + 1, 20); active.retry_at = now() + Math.min(3600_000, 1000 * 2 ** active.failures); }
        return internal && ok && active.cursor < current.next_event - 1;
      });
    } finally { delivering.delete(owner); }
  }
  return { ingest, list, subscription, owners, deliverOne };
}
