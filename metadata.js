import { stat } from 'node:fs/promises';
import { activeUsername, formatChat, formatMessage, maskPhone, userDisplayName } from './format.js';

// Dependencies keep provider access behind the existing owner-bound session manager.
export function createMetadataReader({ ready, invoke, resolveChat, fillNames, pinned, maxDownloadBytes, BridgeError }) {
  function integer(value, field, max = Number.MAX_SAFE_INTEGER, min = 0) {
    const n = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value))
      ? Number(value) : NaN;
    if (!Number.isSafeInteger(n) || n < min || n > max) {
      throw new BridgeError('TELEGRAM_METADATA_INPUT_INVALID', `${field} must be an integer from ${min} to ${max}`, 400);
    }
    return n;
  }

  function pageLimit(value) {
    return value === undefined ? 50 : integer(value, 'limit', 100, 1);
  }

  function topicId(value) {
    return integer(value, 'forum_topic_id', 2147483647, 1);
  }

  function offsetCursor({ offsetDate, offsetMessageId, offsetForumTopicId } = {}) {
    return {
      offset_date: integer(offsetDate ?? 0, 'offset_date', 2147483647),
      offset_message_id: integer(offsetMessageId ?? 0, 'offset_message_id'),
      offset_forum_topic_id: integer(offsetForumTopicId ?? 0, 'offset_forum_topic_id', 2147483647),
    };
  }

  function phoneOption(value) {
    if (value !== undefined && typeof value !== 'boolean') {
      throw new BridgeError('TELEGRAM_METADATA_INPUT_INVALID', 'include_phone must be a boolean', 400);
    }
    return value === true;
  }

  function photoInfo(value) {
    return value ? {
      small_file_id: value.small?.id || null,
      big_file_id: value.big?.id || null,
    } : null;
  }

  async function profile(entry, id, includePhone = false) {
    const userId = integer(id, 'telegram_user_id', Number.MAX_SAFE_INTEGER, 1);
    const user = await invoke(entry, { _: 'getUser', user_id: userId });
    const full = await invoke(entry, { _: 'getUserFullInfo', user_id: userId });
    return {
      id: user.id,
      name: userDisplayName(user),
      first_name: user.first_name || '',
      last_name: user.last_name || '',
      username: activeUsername(user) || null,
      usernames: user.usernames?.active_usernames || [],
      phone: maskPhone(user.phone_number),
      ...(includePhone ? { phone_number: user.phone_number || null } : {}),
      bio: full.bio?.text || '',
      description: full.bot_info?.description || '',
      short_description: full.bot_info?.short_description || '',
      is_contact: Boolean(user.is_contact),
      is_mutual_contact: Boolean(user.is_mutual_contact),
      is_premium: Boolean(user.is_premium),
      is_bot: user.type?._ === 'userTypeBot',
      is_verified: Boolean(user.verification_status?.is_verified),
      is_scam: Boolean(user.verification_status?.is_scam),
      is_fake: Boolean(user.verification_status?.is_fake),
      birthdate: full.birthdate ? {
        day: full.birthdate.day, month: full.birthdate.month, year: full.birthdate.year,
      } : null,
      personal_chat_id: full.personal_chat_id || null,
      photo: photoInfo(user.profile_photo),
    };
  }

  async function userProfile(ownerId, { telegramUserId, chat, includePhone } = {}) {
    const withPhone = phoneOption(includePhone);
    if ((telegramUserId !== undefined) === (chat !== undefined)) {
      throw new BridgeError('TELEGRAM_PROFILE_TARGET_INVALID', 'provide either telegram_user_id or a private chat', 400);
    }
    const entry = await ready(ownerId);
    let id = telegramUserId;
    if (chat !== undefined) {
      const target = await resolveChat(entry, chat);
      if (!['chatTypePrivate', 'chatTypeSecret'].includes(target.type?._)) {
        throw new BridgeError('TELEGRAM_PROFILE_TARGET_INVALID', 'chat must refer to a user', 400);
      }
      id = target.type.user_id;
    }
    return { profile: await profile(entry, id, withPhone) };
  }

  async function chatInfo(ownerId, { chat, includePhone } = {}) {
    const withPhone = phoneOption(includePhone);
    const entry = await ready(ownerId);
    const target = await resolveChat(entry, chat);
    const result = { chat: formatChat(target), description: '', photo: photoInfo(target.photo) };
    if (['chatTypePrivate', 'chatTypeSecret'].includes(target.type?._)) {
      result.profile = await profile(entry, target.type.user_id, withPhone);
      result.photo ||= result.profile.photo;
      result.description = result.profile.bio || result.profile.description;
    } else if (target.type?._ === 'chatTypeBasicGroup') {
      const group = await invoke(entry, { _: 'getBasicGroup', basic_group_id: target.type.basic_group_id });
      const full = await invoke(entry, { _: 'getBasicGroupFullInfo', basic_group_id: target.type.basic_group_id });
      result.description = full.description || '';
      result.member_count = group.member_count;
    } else if (target.type?._ === 'chatTypeSupergroup') {
      const group = await invoke(entry, { _: 'getSupergroup', supergroup_id: target.type.supergroup_id });
      const full = await invoke(entry, { _: 'getSupergroupFullInfo', supergroup_id: target.type.supergroup_id });
      result.description = full.description || '';
      result.username = activeUsername(group) || null;
      result.is_forum = Boolean(group.is_forum);
      result.member_count = full.member_count ?? group.member_count;
      result.linked_chat_id = full.linked_chat_id || null;
    }
    return result;
  }

  async function forum(ownerId, chat) {
    const entry = await ready(ownerId);
    const target = await resolveChat(entry, chat);
    if (target.type?._ !== 'chatTypeSupergroup' || target.type.is_channel) {
      throw new BridgeError('TELEGRAM_FORUM_REQUIRED', 'chat must be a forum supergroup', 400);
    }
    const group = await invoke(entry, { _: 'getSupergroup', supergroup_id: target.type.supergroup_id });
    if (!group.is_forum) throw new BridgeError('TELEGRAM_FORUM_REQUIRED', 'chat must be a forum supergroup', 400);
    return { entry, target };
  }

  function formatTopic(topic, names) {
    const info = topic.info;
    return {
      forum_topic_id: info.forum_topic_id,
      name: info.name || '',
      icon: { color: info.icon?.color || 0, custom_emoji_id: info.icon?.custom_emoji_id || '0' },
      created_at: info.creation_date ? new Date(info.creation_date * 1000).toISOString() : null,
      creator: info.creator_id?._ === 'messageSenderUser'
        ? { user_id: info.creator_id.user_id }
        : info.creator_id?._ === 'messageSenderChat' ? { chat_id: info.creator_id.chat_id } : null,
      is_general: Boolean(info.is_general),
      is_closed: Boolean(info.is_closed),
      is_hidden: Boolean(info.is_hidden),
      is_pinned: Boolean(topic.is_pinned),
      unread_count: topic.unread_count || 0,
      unread_mention_count: topic.unread_mention_count || 0,
      last_message: topic.last_message ? formatMessage(topic.last_message, names) : null,
    };
  }

  async function listTopics(ownerId, { chat, query = '', limit, offsetDate, offsetMessageId, offsetForumTopicId } = {}) {
    const max = pageLimit(limit);
    if (typeof query !== 'string' || query.length > 1024) {
      throw new BridgeError('TELEGRAM_METADATA_INPUT_INVALID', 'query must be text no longer than 1024 characters', 400);
    }
    const cursor = offsetCursor({ offsetDate, offsetMessageId, offsetForumTopicId });
    const { entry, target } = await forum(ownerId, chat);
    const page = await invoke(entry, { _: 'getForumTopics', chat_id: target.id, query, ...cursor, limit: max });
    const topics = page.topics || [];
    const names = await fillNames(entry, topics.map((t) => t.last_message).filter(Boolean));
    const next = {
      date: page.next_offset_date || 0,
      message_id: page.next_offset_message_id || 0,
      forum_topic_id: page.next_offset_forum_topic_id || 0,
    };
    return {
      chat: formatChat(target), total_count: page.total_count,
      topics: topics.map((t) => formatTopic(t, names)),
      next_offset: Object.values(next).some(Boolean) ? next : null,
    };
  }

  async function topicInfo(ownerId, { chat, forumTopicId } = {}) {
    const id = topicId(forumTopicId);
    const { entry, target } = await forum(ownerId, chat);
    const topic = await invoke(entry, { _: 'getForumTopic', chat_id: target.id, forum_topic_id: id });
    const names = await fillNames(entry, topic.last_message ? [topic.last_message] : []);
    return { chat: formatChat(target), topic: formatTopic(topic, names) };
  }

  async function topicHistory(ownerId, { chat, forumTopicId, limit, beforeMessageId } = {}) {
    const id = topicId(forumTopicId);
    const max = pageLimit(limit);
    const before = beforeMessageId === undefined ? 0 : integer(beforeMessageId, 'before_message_id', Number.MAX_SAFE_INTEGER, 1);
    const { entry, target } = await forum(ownerId, chat);
    // from_message_id is inclusive; use the preceding id to avoid an anchor-only page.
    // 0 means latest, so never send it when the caller requests messages before id 1.
    const page = before === 1 ? { messages: [] } : await invoke(entry, {
      _: 'getForumTopicHistory', chat_id: target.id, forum_topic_id: id,
      from_message_id: before ? before - 1 : 0, offset: 0, limit: max,
    });
    const messages = [...new Map((page.messages || [])
      .filter((m) => m && (!before || m.id < before)).map((m) => [m.id, m])).values()]
      .sort((a, b) => b.id - a.id).slice(0, max);
    const names = await fillNames(entry, messages);
    return {
      chat: formatChat(target), forum_topic_id: id,
      messages: messages.slice().reverse().map((m) => formatMessage(m, names)),
      next_before_message_id: messages.at(-1)?.id || null,
    };
  }

  async function downloadPhoto(ownerId, { chat, telegramUserId, size = 'big' } = {}) {
    if ((chat !== undefined) === (telegramUserId !== undefined) || !['small', 'big'].includes(size)) {
      throw new BridgeError('TELEGRAM_METADATA_INPUT_INVALID', 'provide either chat or telegram_user_id and size small or big', 400);
    }
    const entry = await ready(ownerId);
    return pinned(entry, async () => {
      let value;
      let targetId;
      if (chat !== undefined) {
        const target = await resolveChat(entry, chat);
        targetId = target.id;
        value = target.photo;
        if (!value && ['chatTypePrivate', 'chatTypeSecret'].includes(target.type?._)) {
          const user = await invoke(entry, { _: 'getUser', user_id: target.type.user_id });
          value = user.profile_photo;
        }
      } else {
        targetId = integer(telegramUserId, 'telegram_user_id', Number.MAX_SAFE_INTEGER, 1);
        const user = await invoke(entry, { _: 'getUser', user_id: targetId });
        value = user.profile_photo;
      }
      const file = value?.[size];
      if (!file?.id) throw new BridgeError('TELEGRAM_PHOTO_NOT_FOUND', 'no visible photo is available', 404);
      if (file.size > maxDownloadBytes) throw new BridgeError('TELEGRAM_FILE_TOO_LARGE', 'photo exceeds download limit', 413);
      const downloaded = await invoke(entry, {
        _: 'downloadFile', file_id: file.id, priority: 16, offset: 0, limit: 0, synchronous: true,
      });
      if (!downloaded.local?.is_downloading_completed || !downloaded.local.path) {
        throw new BridgeError('TELEGRAM_DOWNLOAD_INCOMPLETE', 'photo download did not complete', 502);
      }
      const info = await stat(downloaded.local.path);
      if (info.size > maxDownloadBytes) throw new BridgeError('TELEGRAM_FILE_TOO_LARGE', 'photo exceeds download limit', 413);
      return {
        fileId: file.id, path: downloaded.local.path,
        meta: { type: 'photo', mime: 'image/jpeg', name: `telegram-photo-${targetId}-${size}.jpg`, size: info.size },
      };
    });
  }

  return { chatInfo, userProfile, listTopics, topicInfo, topicHistory, downloadPhoto };
}
