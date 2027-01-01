/** Pure TDLib object → compact JSON for the agent. No network, no secrets. */

const MEDIA_LABELS = {
  messagePhoto: 'photo',
  messageVideo: 'video',
  messageDocument: 'document',
  messageAudio: 'audio',
  messageVoiceNote: 'voice',
  messageVideoNote: 'video_note',
  messageAnimation: 'gif',
  messageSticker: 'sticker',
  messageLocation: 'location',
  messageContact: 'contact',
  messagePoll: 'poll',
};

export function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 6) return digits ? '•••' : '';
  return `+${digits.slice(0, 1)}${'•'.repeat(digits.length - 5)}${digits.slice(-4)}`;
}

export function userDisplayName(user) {
  if (!user) return '';
  const name = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  return name || activeUsername(user) || String(user.id || '');
}

export function activeUsername(entity) {
  return entity?.usernames?.active_usernames?.[0] || '';
}

export function chatKind(chat) {
  const type = chat?.type?._;
  if (type === 'chatTypePrivate') return 'private';
  if (type === 'chatTypeSecret') return 'secret';
  if (type === 'chatTypeBasicGroup') return 'group';
  if (type === 'chatTypeSupergroup') return chat.type.is_channel ? 'channel' : 'supergroup';
  return 'unknown';
}

/** Unread incoming messages, or the user's manual "mark as unread" (unread_count stays 0 then). */
export function chatHasUnread(chat) {
  return Number(chat?.unread_count || 0) > 0 || Boolean(chat?.is_marked_as_unread);
}

export function chatListName(chat) {
  const lists = (chat?.positions || []).map((p) => p.list?._);
  if (lists.includes('chatListMain')) return 'main';
  if (lists.includes('chatListArchive')) return 'archive';
  return lists.length ? 'folder' : null;
}

export function formatChat(chat) {
  const out = {
    id: chat.id,
    title: chat.title || '',
    kind: chatKind(chat),
    unread: Number(chat.unread_count || 0),
    has_unread: chatHasUnread(chat),
  };
  if (chat.is_marked_as_unread) out.marked_unread = true;
  if (chat.unread_mention_count) out.unread_mentions = Number(chat.unread_mention_count);
  if (chat.last_read_inbox_message_id) out.last_read_inbox_message_id = chat.last_read_inbox_message_id;
  const list = chatListName(chat);
  if (list && list !== 'main') out.list = list;
  if (chat.last_message) out.last_message_date = isoDate(chat.last_message.date);
  return out;
}

export function unsentState(message) {
  if (!message.is_outgoing) return null;
  if (message.sending_state?._ === 'messageSendingStateFailed') return 'failed';
  if (message.scheduling_state) return 'scheduled';
  return message.sending_state ? 'pending' : null;
}

export function isoDate(unixSec) {
  const n = Number(unixSec || 0);
  return n > 0 ? new Date(n * 1000).toISOString() : null;
}

export function messageText(content) {
  if (!content) return '';
  if (content._ === 'messageText') return content.text?.text || '';
  const label = MEDIA_LABELS[content._];
  if (label) {
    const caption = content.caption?.text || '';
    const name = content.document?.file_name || content.audio?.title || '';
    const extra = content._ === 'messagePoll' ? content.poll?.question?.text || '' : '';
    return [`[${label}${name ? `: ${name}` : ''}]`, extra, caption].filter(Boolean).join(' ');
  }
  return `[${String(content._ || 'message').replace(/^message/, '').toLowerCase() || 'message'}]`;
}

const DEFAULT_EXT = { photo: '.jpg', video: '.mp4', video_note: '.mp4', voice: '.ogg', audio: '.mp3', gif: '.mp4', sticker: '.webp', document: '.bin' };

/**
 * The downloadable file of a message: TDLib file object plus display metadata.
 * `file` is internal (TDLib file id) and never returned to the agent.
 */
export function messageAttachment(message) {
  const c = message?.content || {};
  let type = '';
  let file = null;
  let extra = {};
  if (c._ === 'messagePhoto') {
    const sizes = c.photo?.sizes || [];
    const best = sizes[sizes.length - 1];
    type = 'photo';
    file = best?.photo;
    extra = { width: best?.width, height: best?.height };
  } else if (c._ === 'messageVideo') {
    type = 'video';
    file = c.video?.video;
    extra = { name: c.video?.file_name, mime: c.video?.mime_type, duration: c.video?.duration, width: c.video?.width, height: c.video?.height };
  } else if (c._ === 'messageDocument') {
    type = 'document';
    file = c.document?.document;
    extra = { name: c.document?.file_name, mime: c.document?.mime_type };
  } else if (c._ === 'messageAudio') {
    type = 'audio';
    file = c.audio?.audio;
    extra = { name: c.audio?.file_name, mime: c.audio?.mime_type, duration: c.audio?.duration };
  } else if (c._ === 'messageVoiceNote') {
    type = 'voice';
    file = c.voice_note?.voice;
    extra = { mime: c.voice_note?.mime_type, duration: c.voice_note?.duration };
  } else if (c._ === 'messageVideoNote') {
    type = 'video_note';
    file = c.video_note?.video;
    extra = { duration: c.video_note?.duration };
  } else if (c._ === 'messageAnimation') {
    type = 'gif';
    file = c.animation?.animation;
    extra = { name: c.animation?.file_name, mime: c.animation?.mime_type, duration: c.animation?.duration };
  } else if (c._ === 'messageSticker') {
    type = 'sticker';
    file = c.sticker?.sticker;
  }
  if (!file) return null;
  const size = Number(file.size || file.expected_size || 0);
  const name = safeFileName(extra.name) || `${type}_${message.id}${DEFAULT_EXT[type] || '.bin'}`;
  const meta = { type, name, size };
  for (const key of ['mime', 'duration', 'width', 'height']) if (extra[key]) meta[key] = extra[key];
  return { file, meta };
}

export function safeFileName(name) {
  const base = String(name || '').split(/[/\\]/).pop().replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim();
  return base.slice(0, 120);
}

export function senderKey(sender) {
  if (sender?._ === 'messageSenderUser') return `u${sender.user_id}`;
  if (sender?._ === 'messageSenderChat') return `c${sender.chat_id}`;
  return '';
}

/** names: Map senderKey → display name, filled by the caller. lastReadInboxId marks unread incoming. */
export function formatReactionType(type) {
  if (type?._ === 'reactionTypeEmoji') return { type: 'emoji', emoji: type.emoji };
  if (type?._ === 'reactionTypeCustomEmoji') return { type: 'custom_emoji', custom_emoji_id: String(type.custom_emoji_id) };
  if (type?._ === 'reactionTypePaid') return { type: 'paid' };
  return { type: 'unknown' };
}

export function formatReactions(value) {
  return (value?.reactions || []).map((r) => ({ ...formatReactionType(r.type),
    count: r.total_count, is_chosen: Boolean(r.is_chosen),
    recent_senders: (r.recent_sender_ids || []).map((s) => ({ type: s._ === 'messageSenderUser' ? 'user' : 'chat', id: s.user_id ?? s.chat_id })),
  }));
}

export function formatSticker(sticker) {
  return { file_id: sticker.sticker?.id, set_id: String(sticker.set_id || '0'), emoji: sticker.emoji || '',
    width: sticker.width, height: sticker.height,
    format: ({ stickerFormatWebp: 'webp', stickerFormatTgs: 'tgs', stickerFormatWebm: 'webm' })[sticker.format?._] || 'unknown',
    type: sticker.full_type?._ || 'stickerFullTypeRegular', size: sticker.sticker?.size || 0 };
}

export function formatMessage(message, names = new Map(), lastReadInboxId = null) {
  const out = {
    id: message.id,
    chat_id: message.chat_id,
    date: isoDate(message.date),
    from: names.get(senderKey(message.sender_id)) || '',
    outgoing: Boolean(message.is_outgoing),
    text: messageText(message.content),
  };
  const sendState = unsentState(message);
  if (sendState) out.send_state = sendState;
  if (lastReadInboxId != null && !message.is_outgoing && message.id > lastReadInboxId) out.unread = true;
  const replyTo = message.reply_to?._ === 'messageReplyToMessage' ? message.reply_to.message_id : 0;
  if (replyTo) out.reply_to_message_id = replyTo;
  const attachment = messageAttachment(message);
  if (attachment) out.attachment = attachment.meta;
  if (message.media_album_id && String(message.media_album_id) !== '0') out.album_id = String(message.media_album_id);
  const topicId = message.topic_id?._ === 'messageTopicForum' ? message.topic_id.forum_topic_id : message.message_thread_id;
  if (topicId) out.forum_topic_id = topicId;
  const reactions = formatReactions(message.interaction_info?.reactions);
  if (reactions.length) out.reactions = reactions;
  if (message.content?._ === 'messageSticker' && message.content.sticker) out.sticker = formatSticker(message.content.sticker);
  return out;
}

/** "@name", "https://t.me/name", "t.me/name/123" → "name"; numeric ids stay numbers. */
export function parseChatRef(ref) {
  const raw = String(ref ?? '').trim();
  if (/^-?\d+$/.test(raw)) return { id: Number(raw) };
  const link = raw.match(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/([A-Za-z0-9_]{4,64})/i);
  const name = link ? link[1] : raw.replace(/^@/, '');
  if (/^[A-Za-z][A-Za-z0-9_]{3,63}$/.test(name)) return { username: name };
  return null;
}
