import test from 'node:test';
import assert from 'node:assert/strict';
import { formatMessage, maskPhone, reactionType } from '../index.js';

test('formats unread text without an account or provider client', () => {
  const message = formatMessage({ id: 2, chat_id: 42, date: 10,
    content: { _: 'messageText', text: { text: 'Example' } } }, new Map(), 1);
  assert.equal(message.text, 'Example');
  assert.equal(message.unread, true);
  assert.equal(maskPhone('123456789'), '+1••••6789');
});

test('reaction type requires exactly one supported representation', () => {
  assert.throws(() => reactionType({ emoji: '👍', customEmojiId: '1' }));
  assert.deepEqual(reactionType({ emoji: '👍' }), { _: 'reactionTypeEmoji', emoji: '👍' });
});
