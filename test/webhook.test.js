import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createEvents, verifyWebhook } from '../events.js';

test('standalone webhook signs full batches and advances after acceptance', async () => {
  const secret = randomBytes(32).toString('hex');
  const state = { events: [], seen: [], next_event: 1 };
  const store = { read: async () => state, transaction: async (owner, change) => change(state) };
  const calls = [];
  const events = createEvents({ store, webhook: { url: 'https://receiver.invalid', secret },
    deliver: async (url, request) => { calls.push(request); return new Response(null, { status: 204 }); } });
  const subscription = { enabled: true, chats: [42], delivery: 'webhook' };
  await assert.rejects(events.subscription('example', { ...subscription, rule: {} }), { code: 'TELEGRAM_SUBSCRIPTION_INVALID' });
  await events.subscription('example', subscription);
  await events.ingest('example', { _: 'updateNewMessage', message: { id: 1, chat_id: 42, date: 10,
    content: { _: 'messageText', text: { text: 'Example' } } } });
  await events.deliverOne('example');
  await events.deliverOne('example');
  assert.equal(calls.length, 1);
  const { body, headers } = calls[0];
  assert.equal(JSON.parse(body).events[0].message.text, 'Example');
  assert.ok(verifyWebhook({ secret, body, timestamp: headers['x-bridge-timestamp'], signature: headers['x-bridge-signature'] }));
});
