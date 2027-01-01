import { formatReactionType, formatReactions, formatSticker } from './format.js';

export function reactionType({ emoji, customEmojiId } = {}, ErrorType = Error) {
  if ((emoji !== undefined) === (customEmojiId !== undefined)) throw new ErrorType('TELEGRAM_REACTION_INVALID', 'provide exactly one emoji or custom_emoji_id', 400);
  if (emoji !== undefined) {
    if (typeof emoji !== 'string' || !emoji.trim() || emoji.length > 32) throw new ErrorType('TELEGRAM_REACTION_INVALID', 'invalid emoji', 400);
    return { _: 'reactionTypeEmoji', emoji: emoji.trim() };
  }
  if (typeof customEmojiId !== 'string' || !/^[1-9]\d{0,18}$/.test(customEmojiId) || BigInt(customEmojiId) > 9223372036854775807n) throw new ErrorType('TELEGRAM_REACTION_INVALID', 'custom_emoji_id must be an int64 decimal string', 400);
  return { _: 'reactionTypeCustomEmoji', custom_emoji_id: customEmojiId };
}

export function createInteractions({ ready, invoke, resolveChat, messageContext, topicTarget, operations, store, pinned, takeSendSlot, BridgeError }) {
  function integer(value, name, max = Number.MAX_SAFE_INTEGER) {
    const id = Number(value);
    if (!Number.isSafeInteger(id) || id <= 0 || id > max) throw new BridgeError('TELEGRAM_ARGUMENT_INVALID', `${name} must be a positive integer`, 400);
    return id;
  }
  async function reactions(owner, { chat, messageId, emoji, customEmojiId, offset = '', limit = 50, includeReactors = false } = {}) {
    if (typeof offset !== 'string' || offset.length > 2048 || typeof includeReactors !== 'boolean') throw new BridgeError('TELEGRAM_ARGUMENT_INVALID', 'invalid reaction pagination', 400);
    const size = integer(limit, 'limit', 100), entry = await ready(owner);
    const { target, message } = await messageContext(entry, chat, messageId);
    const available = await invoke(entry, { _: 'getMessageAvailableReactions', chat_id: target.id, message_id: message.id, row_size: 8 });
    const availableTypes = ['top_reactions', 'recent_reactions', 'popular_reactions'].flatMap((k) => available[k] || []);
    const result = { chat_id: target.id, message_id: message.id,
      reactions: formatReactions(message.interaction_info?.reactions),
      can_get_added_reactions: Boolean(message.interaction_info?.reactions?.can_get_added_reactions),
      available_reactions: availableTypes.map((v) => ({ ...formatReactionType(v.type), needs_premium: Boolean(v.needs_premium) })),
      allow_custom_emoji: Boolean(available.allow_custom_emoji) };
    if (includeReactors && !result.can_get_added_reactions) {
      return { ...result, reactors: [], reactors_unavailable: true, next_offset: '' };
    }
    if (includeReactors) {
      result.reactors_unavailable = false;
      const filter = emoji !== undefined || customEmojiId !== undefined ? reactionType({ emoji, customEmojiId }, BridgeError) : null;
      const added = await invoke(entry, { _: 'getMessageAddedReactions', chat_id: target.id, message_id: message.id,
        reaction_type: filter, offset, limit: size });
      result.reactors = (added.reactions || []).map((r) => ({ ...formatReactionType(r.type),
        sender: { type: r.sender_id?._ === 'messageSenderUser' ? 'user' : 'chat', id: r.sender_id?.user_id ?? r.sender_id?.chat_id }, date: r.date }));
      result.total_count = added.total_count; result.next_offset = added.next_offset || '';
    }
    return result;
  }
  async function setReaction(owner, { chat, messageId, emoji, customEmojiId, action, remove = false, big = false } = {}) {
    if (action !== undefined && !['add', 'remove'].includes(action)) throw new BridgeError('TELEGRAM_REACTION_INVALID', 'action must be add or remove', 400);
    if (action !== undefined) remove = action === 'remove';
    if (typeof remove !== 'boolean' || typeof big !== 'boolean') throw new BridgeError('TELEGRAM_REACTION_INVALID', 'remove and big must be boolean', 400);
    const type = reactionType({ emoji, customEmojiId }, BridgeError), entry = await ready(owner);
    const { target, message } = await messageContext(entry, chat, messageId);
    await invoke(entry, { _: remove ? 'removeMessageReaction' : 'addMessageReaction', chat_id: target.id, message_id: message.id,
      reaction_type: type, ...(remove ? {} : { is_big: big, update_recent_reactions: true }) });
    return { updated: true, removed: remove, chat_id: target.id, message_id: message.id, reaction: formatReactionType(type) };
  }
  async function stickers(owner, { chat, query = '', limit = 30, source = 'search' } = {}) {
    const size = integer(limit, 'limit', 100);
    if (typeof query !== 'string' || query.length > 128 || !['search', 'recent', 'favorites'].includes(source)) throw new BridgeError('TELEGRAM_STICKER_INVALID', 'invalid sticker search', 400);
    const entry = await ready(owner);
    let found;
    if (source === 'recent') found = await invoke(entry, { _: 'getRecentStickers', is_attached: false });
    else if (source === 'favorites') found = await invoke(entry, { _: 'getFavoriteStickers' });
    else {
      if (!query.trim()) throw new BridgeError('TELEGRAM_STICKER_INVALID', 'sticker query is required', 400);
      const target = chat ? await resolveChat(entry, chat) : null;
      found = await invoke(entry, { _: 'getStickers', sticker_type: { _: 'stickerTypeRegular' }, query: query.trim(), limit: size, chat_id: target?.id || 0 });
    }
    const selected = (found.stickers || []).filter((value) => value.full_type?._ === 'stickerFullTypeRegular' &&
      Number.isSafeInteger(value.sticker?.id) && value.sticker.id > 0).slice(0, size);
    const refs = await store.transaction(owner, (state) => {
      state.stickers ||= [];
      for (const sticker of selected) {
        const fileId = sticker.sticker?.id;
        if (!fileId) continue;
        if (sticker.full_type?._ !== 'stickerFullTypeRegular') continue;
        const index = state.stickers.findIndex((value) => value.file_id === fileId);
        if (index >= 0) state.stickers.splice(index, 1);
        state.stickers.push({ file_id: fileId, width: sticker.width, height: sticker.height, emoji: sticker.emoji || '' });
      }
      state.stickers = state.stickers.slice(-2000);
      return selected.filter((s) => state.stickers.some((value) => value.file_id === s.sticker?.id)).map(formatSticker);
    });
    return { stickers: refs, source };
  }
  async function sendSticker(owner, { chat, fileId, replyToMessageId, forumTopicId, idempotencyKey } = {}) {
    const id = integer(fileId, 'file_id'), entry = await ready(owner), target = await resolveChat(entry, chat);
    let sticker;
    const address = await topicTarget(entry, target, forumTopicId, replyToMessageId);
    return pinned(entry, () => operations.execute(owner, { key: idempotencyKey,
      request: { kind: 'sticker', chat_id: target.id, file_id: id, ...address },
      validate: (state) => {
        sticker = state.stickers?.find((value) => value.file_id === id);
        if (!sticker) throw new BridgeError('TELEGRAM_STICKER_NOT_SELECTED', 'choose a sticker returned by this account sticker search first', 400);
      },
      dispatch: async (sending_id) => {
        takeSendSlot(owner);
        return invoke(entry, { _: 'sendMessage', chat_id: target.id, ...address,
          options: { _: 'messageSendOptions', sending_id },
          input_message_content: { _: 'inputMessageSticker', sticker: { _: 'inputSticker', sticker: { _: 'inputFileId', id },
            thumbnail: null, width: sticker.width, height: sticker.height }, emoji: sticker.emoji || '' } });
      } }));
  }
  return { reactions, setReaction, stickers, sendSticker };
}
