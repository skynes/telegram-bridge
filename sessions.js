import { createStateStore } from './state.js';
import { createOperations } from './operations.js';
import { createEvents, revokeSubscription } from './events.js';
import { createInteractions } from './interactions.js';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import QRCode from 'qrcode';
import { createMetadataReader } from './metadata.js';
import {
  activeUsername,
  chatHasUnread,
  chatKind,
  formatChat,
  formatMessage,
  formatReactions,
  formatReactionType,
  formatSticker,
  isoDate,
  maskPhone,
  messageAttachment,
  parseChatRef,
  safeFileName,
  senderKey,
  unsentState,
  userDisplayName,
} from './format.js';

/**
 * One TDLib client per host-application account, opened on demand and closed when idle.
 * Each user's TDLib database lives in <dataRoot>/users/<userId>/ and is
 * encrypted with a key derived from TG_BRIDGE_DB_SECRET. meta.json keeps the
 * public connection summary so status never has to open TDLib.
 */

export class BridgeError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

const AUTH_STATES = {
  authorizationStateWaitTdlibParameters: 'starting',
  authorizationStateWaitPhoneNumber: 'wait_phone',
  authorizationStateWaitOtherDeviceConfirmation: 'wait_qr',
  authorizationStateWaitCode: 'wait_code',
  authorizationStateWaitPassword: 'wait_password',
  authorizationStateWaitRegistration: 'wait_registration',
  authorizationStateWaitEmailAddress: 'wait_email',
  authorizationStateWaitEmailCode: 'wait_email_code',
  authorizationStateReady: 'ready',
  authorizationStateLoggingOut: 'logging_out',
  authorizationStateClosing: 'closing',
  authorizationStateClosed: 'closed',
};

const CODE_TYPES = {
  authenticationCodeTypeTelegramMessage: 'telegram_app',
  authenticationCodeTypeSms: 'sms',
  authenticationCodeTypeSmsWord: 'sms',
  authenticationCodeTypeSmsPhrase: 'sms',
  authenticationCodeTypeCall: 'call',
  authenticationCodeTypeFlashCall: 'call',
  authenticationCodeTypeMissedCall: 'call',
  authenticationCodeTypeFragment: 'fragment',
  authenticationCodeTypeFirebaseAndroid: 'sms',
  authenticationCodeTypeFirebaseIos: 'sms',
};

const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const STEP_TIMEOUT_MS = 20_000;
const SEND_TIMEOUT_MS = 15_000;
// Telegram sends photos over 10 MB as documents only.
const PHOTO_MAX_BYTES = 10 * 1024 * 1024;

const MEDIA_FILTERS = {
  photo: 'searchMessagesFilterPhoto',
  video: 'searchMessagesFilterVideo',
  photo_video: 'searchMessagesFilterPhotoAndVideo',
  document: 'searchMessagesFilterDocument',
  audio: 'searchMessagesFilterAudio',
  voice: 'searchMessagesFilterVoiceNote',
  video_note: 'searchMessagesFilterVideoNote',
  gif: 'searchMessagesFilterAnimation',
  all: [
    'searchMessagesFilterPhotoAndVideo',
    'searchMessagesFilterDocument',
    'searchMessagesFilterAudio',
    'searchMessagesFilterVoiceNote',
    'searchMessagesFilterVideoNote',
    'searchMessagesFilterAnimation',
  ],
};

const EXT_KINDS = {
  photo: ['.jpg', '.jpeg', '.png', '.webp'],
  video: ['.mp4', '.mov', '.m4v', '.webm'],
  audio: ['.mp3', '.m4a', '.flac', '.wav', '.aac'],
  voice: ['.ogg', '.oga', '.opus'],
};
const SEND_KINDS = ['photo', 'video', 'audio', 'voice', 'document'];

export function sendKind(kind, name, size) {
  if (kind && kind !== 'auto') {
    if (!SEND_KINDS.includes(kind)) throw new BridgeError('TELEGRAM_KIND_INVALID', `kind must be auto or one of ${SEND_KINDS.join(', ')}`, 400);
    return kind === 'photo' && size > PHOTO_MAX_BYTES ? 'document' : kind;
  }
  const ext = extname(String(name || '')).toLowerCase();
  const guessed = Object.keys(EXT_KINDS).find((k) => EXT_KINDS[k].includes(ext)) || 'document';
  // Voice notes are recorded speech; an arbitrary .ogg is safer as audio.
  if (guessed === 'voice') return 'audio';
  return guessed === 'photo' && size > PHOTO_MAX_BYTES ? 'document' : guessed;
}

/** TDLib 1.8.67 wraps the file: inputMessagePhoto { photo: inputPhoto { photo: InputFile } }. */
export function inputFileContent(kind, path, caption, formattedCaption = null) {
  return inputFileContentWithVoice(kind, path, caption, formattedCaption, null);
}

export function inputFileContentWithVoice(kind, path, caption, formattedCaption = null, voice = null) {
  const file = { _: 'inputFileLocal', path };
  const text = formattedCaption || { _: 'formattedText', text: caption };
  if (kind === 'photo') return { _: 'inputMessagePhoto', photo: { _: 'inputPhoto', photo: file }, caption: text };
  if (kind === 'video') {
    return { _: 'inputMessageVideo', video: { _: 'inputVideo', video: file, supports_streaming: true }, caption: text };
  }
  if (kind === 'audio') return { _: 'inputMessageAudio', audio: { _: 'inputAudio', audio: file }, caption: text };
  if (kind === 'voice') return {
    _: 'inputMessageVoiceNote',
    voice_note: {
      _: 'inputVoiceNote',
      voice_note: file,
      duration: Number(voice?.duration || 0),
      waveform: String(voice?.waveform || ''),
    },
    caption: text,
  };
  return { _: 'inputMessageDocument', document: { _: 'inputDocument', document: file }, caption: text };
}

/**
 * Reads enough of an OGG container to recover Opus duration without loading a
 * potentially large voice file into memory. A waveform may be supplied by the
 * host; TDLib accepts an empty waveform when the host has no decoder.
 */
async function voiceMetadata(filePath, { duration, waveform } = {}) {
  const explicitDuration = Math.floor(Number(duration));
  if (Number.isFinite(explicitDuration) && explicitDuration > 0) {
    return { duration: explicitDuration, waveform: String(waveform || '') };
  }

  const handle = await open(filePath, 'r');
  try {
    const size = Number((await handle.stat()).size);
    const headLength = Math.min(size, 64 * 1024);
    const head = Buffer.alloc(headLength);
    if (headLength) await handle.read(head, 0, headLength, 0);
    const opusHead = head.indexOf(Buffer.from('OpusHead'));
    const preSkip = opusHead >= 0 && opusHead + 12 <= head.length ? head.readUInt16LE(opusHead + 10) : 0;
    const tailLength = Math.min(size, 128 * 1024);
    const tail = Buffer.alloc(tailLength);
    if (tailLength) await handle.read(tail, 0, tailLength, Math.max(0, size - tailLength));
    let lastGranule = null;
    for (let offset = 0; offset + 27 <= tail.length;) {
      const page = tail.indexOf('OggS', offset, 'ascii');
      if (page < 0 || page + 27 > tail.length) break;
      const segments = tail[page + 26];
      const tableEnd = page + 27 + segments;
      if (tableEnd > tail.length) break;
      const payloadLength = tail.subarray(page + 27, tableEnd).reduce((sum, value) => sum + value, 0);
      const pageEnd = tableEnd + payloadLength;
      if (pageEnd > tail.length) break;
      const granule = tail.readBigInt64LE(page + 6);
      if (granule >= 0n) lastGranule = granule;
      offset = pageEnd;
    }
    if (lastGranule != null) {
      const seconds = Math.round(Math.max(0, Number(lastGranule) - preSkip) / 48_000);
      if (seconds > 0) return { duration: seconds, waveform: String(waveform || '') };
    }
  } finally {
    await handle.close();
  }
  throw new BridgeError(
    'TELEGRAM_VOICE_METADATA_REQUIRED',
    'Voice notes need a positive duration; use an Opus OGG voice file or provide voice_duration',
    400,
  );
}
const CHAT_LISTS = { main: ['chatListMain'], archive: ['chatListArchive'], all: ['chatListMain', 'chatListArchive'] };

export function assertUserId(userId) {
  if (!USER_ID_RE.test(String(userId || ''))) {
    throw new BridgeError('TELEGRAM_USER_INVALID', 'invalid user id', 400);
  }
}

function clamp(value, min, max, fallback) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function messageId(value, label = 'message_id') {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new BridgeError('TELEGRAM_MESSAGE_ID_INVALID', `${label} must be a positive integer`, 400);
  }
  return id;
}

function chatList(list, fallback = 'main') {
  const value = list || fallback;
  if (!['main', 'archive'].includes(value)) {
    throw new BridgeError('TELEGRAM_CHAT_LIST_INVALID', 'list must be main or archive', 400);
  }
  return { _: value === 'archive' ? 'chatListArchive' : 'chatListMain' };
}

function inviteLink(value) {
  const raw = String(value || '').trim();
  if (!/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:\+|joinchat\/)/i.test(raw)) return null;
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
}

function scheduleDate(value, now) {
  if (value == null || value === '') return null;
  const numeric = typeof value === 'number' && Number.isFinite(value)
    ? value
    : /^\d+$/.test(String(value)) ? Number(value) : null;
  const raw = numeric != null
    ? new Date(numeric < 10_000_000_000 ? numeric * 1000 : numeric)
    : new Date(String(value));
  if (Number.isNaN(raw.getTime())) {
    throw new BridgeError('TELEGRAM_SCHEDULE_INVALID', 'schedule_at must be an ISO timestamp or Unix timestamp', 400);
  }
  const seconds = Math.floor(raw.getTime() / 1000);
  const nowSeconds = Math.floor(now() / 1000);
  if (seconds <= nowSeconds + 5) throw new BridgeError('TELEGRAM_SCHEDULE_INVALID', 'schedule_at must be in the future', 400);
  if (seconds > nowSeconds + 367 * 86400) throw new BridgeError('TELEGRAM_SCHEDULE_INVALID', 'schedule_at must be within 367 days', 400);
  return seconds;
}

/** TDLib error → BridgeError. Telegram error names (PHONE_CODE_INVALID…) become codes. */
export function tdError(error) {
  if (error instanceof BridgeError) return error;
  const message = String(error?.message || error || 'Telegram error');
  const code = Number(error?.code || 0);
  if (code === 429 || /Too Many Requests|FLOOD_WAIT/i.test(message)) {
    const retry = Number(message.match(/retry after (\d+)/i)?.[1] || message.match(/FLOOD_WAIT_(\d+)/)?.[1] || 0);
    return new BridgeError('TELEGRAM_FLOOD_WAIT', `Telegram rate limit, retry after ${retry || '?'} s`, 429, { retryAfter: retry || null });
  }
  const name = message.match(/^[A-Z][A-Z0-9_]{3,}$/)?.[0];
  if (name) return new BridgeError(`TELEGRAM_${name}`, message, 400);
  if (/chat not found/i.test(message)) return new BridgeError('TELEGRAM_CHAT_NOT_FOUND', message, 404);
  return new BridgeError('TELEGRAM_ERROR', message, code >= 400 && code < 500 ? 400 : 502);
}

export function createSessionManager({
  dataRoot,
  apiId,
  apiHash,
  dbSecret,
  createTdClient,
  idleMs = 10 * 60_000,
  loginTtlMs = 10 * 60_000,
  maxClients = 100,
  sendsPerHour = 30,
  syncTimeoutMs = 15_000,
  maxDownloadBytes = 512 * 1024 * 1024,
  uploadTimeoutMs = 30 * 60_000,
  sendTimeoutMs = SEND_TIMEOUT_MS,
  webhook = null,
  deliverWebhook = fetch,
  journalFactory = createEvents,
  extend,
  now = Date.now,
  log = console,
}) {
  if (!dbSecret || dbSecret.length < 32) throw new Error('TG_BRIDGE_DB_SECRET must be at least 32 characters');
  const entries = new Map();
  const opening = new Map();
  const sendLog = new Map();
  const qrCache = new Map();
  const store = createStateStore({ root: dataRoot, secret: dbSecret });
  const operations = createOperations({ store, now, waitMs: sendTimeoutMs });
  const events = journalFactory({ store, root: dataRoot, now, webhook, deliver: deliverWebhook });

  const userDir = (userId) => join(dataRoot, 'users', userId);
  const metaPath = (userId) => join(userDir(userId), 'meta.json');
  const encryptionKey = (userId) => createHmac('sha256', dbSecret).update(`tdlib-db:${userId}`).digest('base64');

  async function readMeta(userId) {
    try {
      return JSON.parse(await readFile(metaPath(userId), 'utf8'));
    } catch {
      return null;
    }
  }

  async function writeMeta(userId, meta) {
    await mkdir(userDir(userId), { recursive: true });
    const tmp = `${metaPath(userId)}.tmp`;
    await writeFile(tmp, JSON.stringify(meta), { mode: 0o600 });
    await rename(tmp, metaPath(userId));
  }

  async function wipe(userId) {
    const revision = await store.transaction(userId, (state) => {
      revokeSubscription(state);
      delete state.stickers;
      return state.subscription.revision;
    });
    for (const file of ['db', 'files', 'uploads', 'meta.json', 'meta.json.tmp']) {
      await rm(join(userDir(userId), file), { recursive: true, force: true });
    }
    return revision;
  }

  function notify(entry) {
    for (const waiter of [...entry.waiters]) {
      if (waiter.pred(entry)) {
        entry.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(entry);
      }
    }
  }

  /** Resolves when pred(entry) holds, or with the current entry after timeoutMs. */
  function waitFor(entry, pred, timeoutMs = STEP_TIMEOUT_MS) {
    if (pred(entry)) return Promise.resolve(entry);
    return new Promise((resolve) => {
      const waiter = { pred, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        entry.waiters.delete(waiter);
        resolve(entry);
      }, timeoutMs);
      entry.waiters.add(waiter);
    });
  }

  async function invoke(entry, query) {
    try {
      return await entry.client.invoke(query);
    } catch (error) {
      throw tdError(error);
    }
  }

  async function onReady(entry) {
    entry.me = null;
    try {
      const me = await entry.client.invoke({ _: 'getMe' });
      if (!Number.isSafeInteger(me?.id) || me.id <= 0) throw new Error('Invalid Telegram identity');
      const identity = {
        id: me.id,
        name: userDisplayName(me),
        username: activeUsername(me) || null,
        phone: maskPhone(me.phone_number),
      };
      const previous = await readMeta(entry.userId);
      if (!previous?.connected || previous.me?.id !== me.id) await store.transaction(entry.userId, revokeSubscription);
      await writeMeta(entry.userId, {
        connected: true,
        me: identity,
        connectedAt: previous?.connected && previous.me?.id === me.id ? previous.connectedAt : new Date(now()).toISOString(),
      });
      entry.me = identity;
    } catch {
      log.error('[tg] cannot verify connected account');
    }
  }

  function deliverPending(entry) {
    void events.deliverOne(entry.userId).then(more => {
      if (more) scheduleDelivery(entry);
    }).catch(() => log.error('[tg] event delivery failed'));
  }

  function scheduleDelivery(entry) {
    if (!webhook || entry.deliveryTimer || entry.closedPromise || entry.closingByUs) return;
    entry.deliveryTimer = setTimeout(() => {
      entry.deliveryTimer = null;
      if (entry.state === 'ready' && entry.me?.id && !entry.revoked && !entry.closingByUs && !entry.closedPromise && synced(entry)) {
        deliverPending(entry);
      }
    }, 250);
    entry.deliveryTimer.unref();
  }

  async function onUpdate(entry, update) {
    if (update?._ === 'updateConnectionState') {
      entry.connection = update.state?._ === 'connectionStateReady' ? 'ready' : 'syncing';
      notify(entry);
      return;
    }
    if (update?._ === 'updateAuthorizationState') {
      const raw = update.authorization_state || {};
      const state = AUTH_STATES[raw._] || 'unknown';
      entry.state = state;
      entry.auth = raw;
      if (state === 'ready') {
        entry.wasReady = true;
        entry.readyPromise = onReady(entry);
      } else if (entry.wasReady && ['logging_out', 'closed'].includes(state) && !entry.closingByUs) {
        // Session terminated from another device (Settings → Devices).
        entry.revoked = true;
      }
      notify(entry);
      return;
    }
    if (update?._ === 'updateMessageSendSucceeded' || update?._ === 'updateMessageSendFailed') {
      await operations.settle(entry.userId, update);
    }
    if (['updateNewMessage', 'updateMessageContent', 'updateMessageEdited', 'updateDeleteMessages', 'updateMessageInteractionInfo', 'updateMessageReactions'].includes(update?._)) {
      await entry.readyPromise;
      if (entry.revoked || entry.state !== 'ready' || !entry.me?.id) return;
      const event = await events.ingest(entry.userId, update, async chat => {
        const target = await resolveChat(entry, chat);
        return target.id === chat && chatKind(target) === 'private' && target.type.user_id === chat && chat !== entry.me?.id;
      });
      if (event) scheduleDelivery(entry);
    }
  }

  async function onClosed(entry) {
    clearTimeout(entry.deliveryTimer);
    entry.state = 'closed';
    notify(entry);
    await entry.readyPromise;
    if (entry.revoked) {
      log.info(`[tg] ${entry.userId}: session revoked by Telegram, wiping`);
      await wipe(entry.userId).catch(() => log.error('[tg] revoked session cleanup failed'));
    }
    if (entries.get(entry.userId) === entry) entries.delete(entry.userId);
  }

  async function closeEntry(entry) {
    if (entry.closedPromise) return entry.closedPromise;
    entry.closingByUs = true;
    try {
      await entry.client.close();
    } catch { /* already closed */ }
    entry.closedPromise ||= entry.updates.then(() => onClosed(entry));
    await entry.closedPromise;
  }

  async function evictIfFull() {
    if (entries.size < maxClients) return;
    const candidates = [];
    for (const entry of entries.values()) {
      if (entry.state === 'ready' && entry.busy === 0 && !(await store.read(entry.userId)).subscription?.enabled) candidates.push(entry);
    }
    const idle = candidates.sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!idle) throw new BridgeError('TELEGRAM_BUSY', 'Too many active Telegram sessions, try again later', 503);
    await closeEntry(idle);
  }

  async function createEntry(userId) {
    await evictIfFull();
    const dir = userDir(userId);
    await mkdir(join(dir, 'db'), { recursive: true });
    await mkdir(join(dir, 'files'), { recursive: true });
    const client = createTdClient({
      apiId,
      apiHash,
      databaseDirectory: join(dir, 'db'),
      filesDirectory: join(dir, 'files'),
      databaseEncryptionKey: encryptionKey(userId),
      tdlibParameters: {
        use_message_database: true,
        use_secret_chats: false,
        system_language_code: 'ru',
        application_version: '1.0',
        device_model: 'Telegram Adapter',
        system_version: 'Provider Connector',
      },
    });
    const entry = {
      userId,
      client,
      state: 'starting',
      auth: null,
      me: null,
      openedAt: now(),
      lastUsed: now(),
      busy: 0,
      loginStartedAt: 0,
      waiters: new Set(),
      names: new Map(),
      readyPromise: null,
      wasReady: false,
      closingByUs: false,
      revoked: false,
      connection: 'unknown',
    };
    entry.updates = Promise.resolve();
    client.on('update', (update) => {
      if (entry.closedPromise) return;
      entry.updates = entry.updates.then(() => onUpdate(entry, update)).catch(() => {
        entry.journalError = true;
        log.error('[tg] update persistence failed; history reconciliation required');
      });
    });
    client.on('error', (error) => log.error(`[tg] ${userId}: ${error?.message || error}`));
    client.on('close', () => { entry.closedPromise ||= entry.updates.then(() => onClosed(entry)); });
    entries.set(userId, entry);
    await waitFor(entry, (e) => e.state !== 'starting');
    if (entry.state === 'starting') {
      await closeEntry(entry);
      throw new BridgeError('TELEGRAM_UNAVAILABLE', 'TDLib did not start', 503);
    }
    if (entry.state === 'ready') await entry.readyPromise;
    return entry;
  }

  async function openEntry(userId) {
    if (opening.has(userId)) return opening.get(userId);
    const existing = entries.get(userId);
    if (existing?.closedPromise) {
      await existing.closedPromise;
      return openEntry(userId);
    }
    if (existing) return existing;
    opening.set(userId, createEntry(userId).finally(() => opening.delete(userId)));
    return opening.get(userId);
  }

  async function qrSvg(link) {
    if (!qrCache.has(link)) {
      qrCache.clear();
      qrCache.set(link, await QRCode.toString(link, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' }));
    }
    return qrCache.get(link);
  }

  async function publicStatus(entry) {
    if (entry.state === 'ready') await verifiedIdentity(entry);
    const out = {
      connected: entry.state === 'ready',
      state: entry.state,
      me: entry.me || null,
      ...(entry.journalError ? { history_reconciliation_required: true } : {}),
    };
    if (entry.state === 'wait_qr' && entry.auth?.link) {
      out.qr = { link: entry.auth.link, svg: await qrSvg(entry.auth.link) };
    }
    if (entry.state === 'wait_code') {
      out.code = {
        type: CODE_TYPES[entry.auth?.code_info?.type?._] || 'unknown',
        length: Number(entry.auth?.code_info?.type?.length || 0) || null,
        phone: maskPhone(entry.auth?.code_info?.phone_number),
      };
    }
    if (entry.state === 'wait_password') {
      out.passwordHint = entry.auth?.password_hint || '';
    }
    return out;
  }

  async function status(userId) {
    assertUserId(userId);
    const entry = entries.get(userId);
    if (entry?.closedPromise) await entry.closedPromise;
    else if (entry) return publicStatus(entry);
    const meta = await readMeta(userId);
    if (meta?.connected) {
      return { connected: true, state: 'ready', me: meta.me || null, connectedAt: meta.connectedAt || null };
    }
    return { connected: false, state: 'disconnected', me: null };
  }

  async function restart(userId) {
    const entry = entries.get(userId);
    if (entry) await closeEntry(entry);
    await wipe(userId);
    return openEntry(userId);
  }

  async function settle(entry, fromState) {
    await waitFor(entry, (e) => e.state !== fromState);
    if (entry.state === 'ready') await entry.readyPromise;
    return publicStatus(entry);
  }

  async function startLogin(userId, { method = 'qr', phone = '' } = {}) {
    assertUserId(userId);
    let entry = await openEntry(userId);
    if (entry.state === 'ready') return publicStatus(entry);
    if (entry.state !== 'wait_phone' || (await readMeta(userId))?.connected) entry = await restart(userId);
    if (entry.state === 'ready') return publicStatus(entry);
    if (entry.state !== 'wait_phone') {
      throw new BridgeError('TELEGRAM_UNAVAILABLE', `Unexpected Telegram state ${entry.state}`, 503);
    }
    entry.loginStartedAt = now();
    entry.lastUsed = now();
    if (method === 'phone') {
      const number = String(phone || '').replace(/[\s()-]/g, '');
      if (!/^\+?\d{7,15}$/.test(number)) {
        throw new BridgeError('TELEGRAM_PHONE_NUMBER_INVALID', 'Phone number must be in international format, e.g. +79991234567', 400);
      }
      await invoke(entry, { _: 'setAuthenticationPhoneNumber', phone_number: number, settings: null });
    } else {
      await invoke(entry, { _: 'requestQrCodeAuthentication', other_user_ids: [] });
    }
    return settle(entry, 'wait_phone');
  }

  function pendingEntry(userId, state) {
    assertUserId(userId);
    const entry = entries.get(userId);
    if (!entry || entry.state !== state) {
      throw new BridgeError('TELEGRAM_LOGIN_NOT_PENDING', 'No Telegram login step is waiting for this input; start the login again', 409);
    }
    entry.lastUsed = now();
    return entry;
  }

  async function submitCode(userId, code) {
    const entry = pendingEntry(userId, 'wait_code');
    const value = String(code || '').replace(/\D/g, '');
    if (!value) throw new BridgeError('TELEGRAM_PHONE_CODE_INVALID', 'Code is required', 400);
    await invoke(entry, { _: 'checkAuthenticationCode', code: value });
    return settle(entry, 'wait_code');
  }

  async function submitPassword(userId, password) {
    const entry = pendingEntry(userId, 'wait_password');
    if (!password) throw new BridgeError('TELEGRAM_PASSWORD_HASH_INVALID', 'Password is required', 400);
    await invoke(entry, { _: 'checkAuthenticationPassword', password: String(password) });
    return settle(entry, 'wait_password');
  }

  async function logout(userId) {
    assertUserId(userId);
    await store.transaction(userId, revokeSubscription);
    let entry = await opening.get(userId) || entries.get(userId);
    const meta = await readMeta(userId);
    if (!entry && meta?.connected) entry = await openEntry(userId).catch(() => null);
    if (entry) {
      if (entry.state === 'ready') {
        entry.closingByUs = true;
        await entry.client.invoke({ _: 'logOut' }).catch(() => {});
        await waitFor(entry, (e) => e.state === 'closed', 5_000);
      }
      await closeEntry(entry);
    }
    const revokedRevision = await wipe(userId);
    return { connected: false, state: 'disconnected', me: null, revoked_revision: revokedRevision };
  }

  async function verifiedIdentity(entry) {
    const pending = entry.readyPromise;
    await pending;
    if (!entry.me && entry.state === 'ready' && !entry.revoked && !entry.closingByUs && !entry.closedPromise) {
      if (pending === entry.readyPromise) entry.readyPromise = onReady(entry);
      await entry.readyPromise;
    }
    if (!entry.me?.id || entry.revoked || entry.state !== 'ready' || entry.closingByUs || entry.closedPromise) {
      throw new BridgeError('TELEGRAM_IDENTITY_UNAVAILABLE', 'Cannot verify connected Telegram account', 503);
    }
  }

  async function ready(userId) {
    assertUserId(userId);
    if (!entries.has(userId) && !opening.has(userId)) {
      const meta = await readMeta(userId);
      if (!meta?.connected) throw new BridgeError('TELEGRAM_NOT_CONNECTED', 'Telegram is not connected', 401);
    }
    const entry = await openEntry(userId);
    if (entry.state !== 'ready') {
      if (!entry.wasReady && !(await readMeta(userId))?.connected) {
        throw new BridgeError('TELEGRAM_NOT_CONNECTED', 'Telegram is not connected', 401);
      }
      await closeEntry(entry);
      await wipe(userId);
      throw new BridgeError('TELEGRAM_REAUTH_REQUIRED', 'Telegram session expired or was terminated; reconnect Telegram in Settings', 401);
    }
    await verifiedIdentity(entry);
    entry.lastUsed = now();
    // A reopened session answers from its local database at once; messages
    // that arrived while it was closed (and their unread counters) only land
    // after TDLib's getDifference, i.e. connectionStateReady.
    await waitFor(entry, (current) => current.connection === 'ready' || current.state !== 'ready', syncTimeoutMs);
    if (entry.state !== 'ready' || entry.closingByUs || entry.closedPromise) {
      throw new BridgeError('TELEGRAM_NOT_CONNECTED', 'Telegram is not connected', 401);
    }
    return entry;
  }

  const synced = (entry) => entry.connection === 'ready';

  /** Chat ids of the given lists, in list order, loading up to `limit` per list from the server. */
  async function chatIds(entry, list, limit) {
    const ids = [];
    for (const name of CHAT_LISTS[list] || CHAT_LISTS.main) {
      const chatList = { _: name };
      for (let i = 0; i < 20; i += 1) {
        const have = (await invoke(entry, { _: 'getChats', chat_list: chatList, limit })).chat_ids || [];
        if (have.length >= limit) break;
        // loadChats answers 404 once the whole list is loaded.
        const more = await entry.client.invoke({ _: 'loadChats', chat_list: chatList, limit: 100 }).then(() => true, () => false);
        if (!more) break;
      }
      for (const id of (await invoke(entry, { _: 'getChats', chat_list: chatList, limit })).chat_ids || []) {
        if (!ids.includes(id)) ids.push(id);
      }
    }
    return ids;
  }

  async function resolveChat(entry, ref) {
    const parsed = parseChatRef(ref);
    if (!parsed) throw new BridgeError('TELEGRAM_CHAT_INVALID', 'chat must be a chat id, @username or t.me link', 400);
    if (parsed.username) return invoke(entry, { _: 'searchPublicChat', username: parsed.username });
    return invoke(entry, { _: 'getChat', chat_id: parsed.id });
  }

  async function parseFormattedText(entry, value, format = 'plain') {
    const text = String(value ?? '');
    if (!['plain', 'markdown'].includes(format)) {
      throw new BridgeError('TELEGRAM_FORMAT_INVALID', 'format must be plain or markdown', 400);
    }
    if (format === 'plain' || !text) return { _: 'formattedText', text };
    const parsed = await invoke(entry, {
      _: 'parseMarkdown',
      text: { _: 'formattedText', text, entities: [] },
    });
    return parsed?._ === 'formattedText' ? parsed : { _: 'formattedText', text };
  }

  async function messageInChat(entry, chat, id) {
    const target = await resolveChat(entry, chat);
    const messageIdValue = messageId(id);
    const message = await invoke(entry, { _: 'getMessage', chat_id: target.id, message_id: messageIdValue });
    if (Number(message?.chat_id) !== Number(target.id) || message.id !== messageIdValue) {
      throw new BridgeError('TELEGRAM_MESSAGE_NOT_FOUND', 'message does not belong to this chat', 404);
    }
    return { target, message, messageId: messageIdValue };
  }

  async function messageContext(entry, chat, id) {
    const context = await messageInChat(entry, chat, id);
    const properties = await invoke(entry, { _: 'getMessageProperties', chat_id: context.target.id, message_id: context.messageId });
    return { ...context, properties };
  }

  async function messageReadStatus(userId, { chat, messageId: requestedId } = {}) {
    const entry = await ready(userId);
    const { target, message, messageId: id } = await messageInChat(entry, chat, requestedId);
    const result = { chat_id: target.id, message_id: id, status: 'unavailable' };
    if (!message.is_outgoing) return { ...result, reason: 'not_outgoing' };
    const sendState = unsentState(message);
    if (sendState) return { ...result, reason: 'not_sent', send_state: sendState };
    if (chatKind(target) !== 'private' || !entry.me?.id || entry.me.id === target.id) {
      return { ...result, reason: 'not_private_dialog' };
    }
    const peerId = target.type.user_id;
    if (!peerId || peerId !== target.id) return { ...result, reason: 'not_private_dialog' };
    const peer = await invoke(entry, { _: 'getUser', user_id: peerId });
    if (peer.id !== peerId || peer.type?._ !== 'userTypeRegular') {
      return { ...result, reason: peer.type?._ === 'userTypeBot' ? 'bot' : 'unknown_peer' };
    }
    if (!synced(entry)) return { ...result, reason: 'sync_pending' };
    const properties = await invoke(entry, { _: 'getMessageProperties', chat_id: target.id, message_id: id });
    if (properties.can_get_read_date === true) {
      const readDate = await invoke(entry, { _: 'getMessageReadDate', chat_id: target.id, message_id: id });
      if (readDate._ === 'messageReadDateRead') {
        return { ...result, status: 'read', read_at: isoDate(readDate.read_date), source: 'read_date' };
      }
      if (readDate._ === 'messageReadDateUnread' && synced(entry)) {
        return { ...result, status: 'unread', source: 'read_date' };
      }
    }
    const current = await invoke(entry, { _: 'getChat', chat_id: target.id });
    if (!synced(entry)) return { ...result, reason: 'sync_pending' };
    const marker = current.last_read_outbox_message_id;
    if (current.id !== target.id || !Number.isSafeInteger(marker) || marker < 0) {
      return { ...result, reason: 'no_receipt' };
    }
    if (marker >= id) return { ...result, status: 'read', source: 'outbox' };
    if (properties.can_get_read_date === false) return { ...result, status: 'unread', source: 'outbox' };
    return { ...result, reason: 'no_receipt' };
  }

  function requireOutgoing(message) {
    if (!message?.is_outgoing) {
      throw new BridgeError('TELEGRAM_MESSAGE_NOT_OUTGOING', 'only messages sent by the connected account can be changed or deleted', 403);
    }
  }

  async function fillNames(entry, messages) {
    for (const message of messages) {
      const key = senderKey(message.sender_id);
      if (!key || entry.names.has(key)) continue;
      try {
        if (key.startsWith('u')) {
          entry.names.set(key, userDisplayName(await entry.client.invoke({ _: 'getUser', user_id: message.sender_id.user_id })));
        } else {
          entry.names.set(key, (await entry.client.invoke({ _: 'getChat', chat_id: message.sender_id.chat_id })).title || '');
        }
      } catch {
        entry.names.set(key, '');
      }
    }
    return entry.names;
  }

  async function listChats(userId, { limit, query, unreadOnly = false, kind = '', list = 'main' } = {}) {
    const entry = await ready(userId);
    const max = clamp(limit, 1, 100, 30);
    const filtered = Boolean(unreadOnly || kind);
    let ids = [];
    const q = String(query || '').trim();
    if (q) {
      const local = await invoke(entry, { _: 'searchChats', query: q, limit: max });
      ids = [...(local.chat_ids || [])];
      if (ids.length < max) {
        const remote = await invoke(entry, { _: 'searchChatsOnServer', query: q, limit: max }).catch(() => ({ chat_ids: [] }));
        for (const id of remote.chat_ids || []) if (!ids.includes(id)) ids.push(id);
      }
    } else {
      // Filters scan a wider window so unread chats further down the list are found.
      ids = await chatIds(entry, list, filtered ? 500 : max);
    }
    const chats = [];
    for (const id of ids) {
      if (chats.length >= max) break;
      const chat = await invoke(entry, { _: 'getChat', chat_id: id });
      if (unreadOnly && !chatHasUnread(chat)) continue;
      if (kind && chatKind(chat) !== kind) continue;
      chats.push(formatChat(chat));
    }
    return { chats, synced: synced(entry) };
  }

  /** Incoming messages after the read marker. Reading history never marks anything as read. */
  async function unreadIncoming(entry, chat, perChat) {
    const lastRead = Number(chat.last_read_inbox_message_id || 0);
    const want = Math.min(perChat, Math.max(Number(chat.unread_count || 0), 1));
    const found = [];
    let from = 0;
    for (let i = 0; i < 10 && found.length < want; i += 1) {
      const batch = await invoke(entry, {
        _: 'getChatHistory', chat_id: chat.id, from_message_id: from, offset: 0, limit: 50, only_local: false,
      });
      const messages = (batch.messages || []).filter((m) => m && m.id !== from);
      if (!messages.length) break;
      let reachedRead = false;
      for (const message of messages) {
        if (message.id <= lastRead) { reachedRead = true; break; }
        if (!message.is_outgoing && found.length < want) found.push(message);
      }
      if (reachedRead) break;
      from = messages[messages.length - 1].id;
    }
    return found.sort((a, b) => a.id - b.id);
  }

  async function unreadMessages(userId, { kind = 'private', list = 'all', limit, perChat } = {}) {
    const entry = await ready(userId);
    const maxChats = clamp(limit, 1, 50, 20);
    const maxPerChat = clamp(perChat, 1, 50, 10);
    const chats = [];
    const markedOnly = [];
    let totalUnread = 0;
    for (const id of await chatIds(entry, list, 500)) {
      const chat = await invoke(entry, { _: 'getChat', chat_id: id });
      if (!chatHasUnread(chat)) continue;
      if (kind && kind !== 'all' && chatKind(chat) !== kind) continue;
      if (!Number(chat.unread_count || 0)) {
        markedOnly.push(formatChat(chat));
        continue;
      }
      totalUnread += Number(chat.unread_count);
      if (chats.length >= maxChats) continue;
      const messages = await unreadIncoming(entry, chat, maxPerChat);
      const names = await fillNames(entry, messages);
      chats.push({
        chat: formatChat(chat),
        messages: messages.map((m) => formatMessage(m, names, chat.last_read_inbox_message_id)),
      });
    }
    return {
      chats,
      marked_unread_chats: markedOnly,
      total_unread_messages: totalUnread,
      synced: synced(entry),
    };
  }

  async function readChat(userId, { chat, limit, beforeMessageId } = {}) {
    const entry = await ready(userId);
    const target = await resolveChat(entry, chat);
    const max = clamp(limit, 1, 100, 30);
    const before = Number(beforeMessageId || 0);
    const seen = new Map();
    let from = before;
    for (let i = 0; i < 10 && seen.size < max; i += 1) {
      const batch = await invoke(entry, {
        _: 'getChatHistory',
        chat_id: target.id,
        from_message_id: from,
        offset: 0,
        limit: Math.min(100, max - seen.size + 1),
        only_local: false,
      });
      const messages = (batch.messages || []).filter((m) => m && (!before || m.id < before) && !seen.has(m.id));
      if (!messages.length) break;
      for (const message of messages) if (seen.size < max) seen.set(message.id, message);
      from = messages[messages.length - 1].id;
    }
    const messages = [...seen.values()].sort((a, b) => a.id - b.id);
    const names = await fillNames(entry, messages);
    return {
      chat: formatChat(target),
      messages: messages.map((m) => formatMessage(m, names, target.last_read_inbox_message_id)),
      next_before_message_id: messages.length === max ? messages[0].id : null,
    };
  }

  async function markRead(userId, { chat, upToMessageId } = {}) {
    const entry = await ready(userId);
    const target = await resolveChat(entry, chat);
    let id = upToMessageId == null || upToMessageId === '' ? Number(target.last_message?.id || 0) : messageId(upToMessageId, 'up_to_message_id');
    if (!id) {
      const history = await invoke(entry, {
        _: 'getChatHistory', chat_id: target.id, from_message_id: 0, offset: 0, limit: 1, only_local: false,
      });
      id = Number(history.messages?.[0]?.id || 0);
    }
    if (id) {
      await invoke(entry, { _: 'viewMessages', chat_id: target.id, message_ids: [id], source: null, force_read: true });
    }
    return {
      marked_read: Boolean(id),
      chat: formatChat(await invoke(entry, { _: 'getChat', chat_id: target.id })),
      up_to_message_id: id || null,
    };
  }

  async function markReplyRead(entry, chatId, replyToMessageId) {
    const id = Number(replyToMessageId || 0);
    if (!id) return false;
    try {
      await invoke(entry, { _: 'viewMessages', chat_id: chatId, message_ids: [id], source: null, force_read: true });
      return true;
    } catch {
      // The message may have disappeared between the read and the reply. The
      // send itself already succeeded, so a receipt failure must not hide it.
      return false;
    }
  }

  async function markUnread(userId, { chat, marked = true } = {}) {
    const entry = await ready(userId);
    const target = await resolveChat(entry, chat);
    const value = marked !== false;
    await invoke(entry, { _: 'toggleChatIsMarkedAsUnread', chat_id: target.id, is_marked_as_unread: value });
    return {
      marked_unread: value,
      chat: formatChat(await invoke(entry, { _: 'getChat', chat_id: target.id })),
    };
  }

  async function editMessage(userId, { chat, messageId: requestedId, text, format = 'plain' } = {}) {
    const entry = await ready(userId);
    const context = await messageContext(entry, chat, requestedId);
    requireOutgoing(context.message);
    if (!context.properties?.can_be_edited) {
      throw new BridgeError('TELEGRAM_MESSAGE_NOT_EDITABLE', 'Telegram does not allow editing this message', 409);
    }
    const body = String(text ?? '').trim();
    if (!body) throw new BridgeError('TELEGRAM_TEXT_REQUIRED', 'text is required', 400);
    if (body.length > 4096) throw new BridgeError('TELEGRAM_TEXT_TOO_LONG', 'text is limited to 4096 characters', 400);
    const formatted = await parseFormattedText(entry, body, format);
    if (context.message.content?._ === 'messageText') {
      await invoke(entry, {
        _: 'editMessageText', chat_id: context.target.id, message_id: context.messageId,
        reply_markup: null, input_message_content: { _: 'inputMessageText', text: formatted },
      });
    } else if (context.message.content?.caption) {
      await invoke(entry, {
        _: 'editMessageCaption', chat_id: context.target.id, message_id: context.messageId,
        reply_markup: null, caption: formatted,
      });
    } else {
      throw new BridgeError('TELEGRAM_MESSAGE_CONTENT_UNSUPPORTED', 'Only text messages and media captions can be edited', 400);
    }
    return { edited: true, chat: formatChat(context.target), message_id: context.messageId, text: body, format };
  }

  async function deleteMessage(userId, { chat, messageId: requestedId, forEveryone = true } = {}) {
    const entry = await ready(userId);
    const context = await messageContext(entry, chat, requestedId);
    requireOutgoing(context.message);
    const revoke = forEveryone !== false;
    const allowed = revoke ? context.properties?.can_be_deleted_for_all_users : context.properties?.can_be_deleted_only_for_self;
    if (!allowed) {
      throw new BridgeError(
        'TELEGRAM_MESSAGE_NOT_DELETABLE',
        revoke ? 'Telegram does not allow deleting this message for everyone' : 'Telegram does not allow deleting this message for this account',
        409,
      );
    }
    await invoke(entry, { _: 'deleteMessages', chat_id: context.target.id, message_ids: [context.messageId], revoke });
    return { deleted: true, chat: formatChat(context.target), message_id: context.messageId, for_everyone: revoke };
  }

  async function forwardMessage(userId, { fromChat, toChat, messageId: requestedId, asCopy = false, removeCaption = false } = {}) {
    const entry = await ready(userId);
    const source = await resolveChat(entry, fromChat);
    const target = await resolveChat(entry, toChat);
    const id = messageId(requestedId);
    const message = await invoke(entry, { _: 'getMessage', chat_id: source.id, message_id: id });
    if (Number(message?.chat_id) !== Number(source.id)) {
      throw new BridgeError('TELEGRAM_MESSAGE_NOT_FOUND', 'message does not belong to the source chat', 404);
    }
    const properties = await invoke(entry, { _: 'getMessageProperties', chat_id: source.id, message_id: id });
    if (asCopy ? !properties?.can_be_copied : !properties?.can_be_forwarded) {
      throw new BridgeError('TELEGRAM_MESSAGE_NOT_FORWARDABLE', 'Telegram does not allow forwarding this message in the requested mode', 409);
    }
    takeSendSlot(userId);
    const result = await invoke(entry, {
      _: 'forwardMessages', chat_id: target.id, topic_id: null, from_chat_id: source.id,
      message_ids: [id], options: null, send_copy: Boolean(asCopy), remove_caption: Boolean(removeCaption && asCopy),
    });
    const forwarded = result.messages?.filter(Boolean) || [];
    return {
      forwarded: true,
      from_chat: formatChat(source),
      to_chat: formatChat(target),
      message_ids: forwarded.length ? forwarded.map((item) => item.id) : [id],
      as_copy: Boolean(asCopy),
    };
  }

  async function setReaction(userId, { chat, messageId: requestedId, emoji, action = 'add' } = {}) {
    const entry = await ready(userId);
    const context = await messageContext(entry, chat, requestedId);
    const value = String(emoji || '').trim();
    if (!value) throw new BridgeError('TELEGRAM_REACTION_REQUIRED', 'emoji is required', 400);
    if (!['add', 'remove'].includes(action)) throw new BridgeError('TELEGRAM_REACTION_ACTION_INVALID', 'action must be add or remove', 400);
    const reaction = { _: 'reactionTypeEmoji', emoji: value };
    if (action === 'add') {
      await invoke(entry, {
        _: 'addMessageReaction', chat_id: context.target.id, message_id: context.messageId,
        reaction_type: reaction, is_big: false, update_recent_reactions: true,
      });
    } else {
      await invoke(entry, { _: 'removeMessageReaction', chat_id: context.target.id, message_id: context.messageId, reaction_type: reaction });
    }
    return { reaction: action, emoji: value, chat: formatChat(context.target), message_id: context.messageId };
  }

  async function archiveChat(userId, { chat, archived = true } = {}) {
    const entry = await ready(userId);
    const target = await resolveChat(entry, chat);
    const value = archived !== false;
    await invoke(entry, { _: 'addChatToList', chat_id: target.id, chat_list: chatList(value ? 'archive' : 'main') });
    return { archived: value, chat: formatChat(await invoke(entry, { _: 'getChat', chat_id: target.id })) };
  }

  async function pinChat(userId, { chat, pinned = true, list } = {}) {
    const entry = await ready(userId);
    const target = await resolveChat(entry, chat);
    const inferred = target.positions?.some((position) => position.list?._ === 'chatListArchive') ? 'archive' : 'main';
    const value = pinned !== false;
    await invoke(entry, {
      _: 'toggleChatIsPinned', chat_list: chatList(list, inferred), chat_id: target.id, is_pinned: value,
    });
    return { pinned: value, chat: formatChat(await invoke(entry, { _: 'getChat', chat_id: target.id })) };
  }

  async function joinChat(userId, { chat } = {}) {
    const entry = await ready(userId);
    const link = inviteLink(chat);
    let joined;
    if (link) {
      joined = await invoke(entry, { _: 'joinChatByInviteLink', invite_link: link });
      if (joined?.chat?.id) joined = joined.chat;
    } else {
      const target = await resolveChat(entry, chat);
      joined = await invoke(entry, { _: 'joinChat', chat_id: target.id });
    }
    const id = Number(joined?.id || joined?.chat_id || 0);
    const target = id ? await invoke(entry, { _: 'getChat', chat_id: id }) : joined;
    return { joined: true, chat: target?.id ? formatChat(target) : target || null };
  }

  /** "@username", user id or t.me link → message sender filter for searchChatMessages. */
  async function senderFilter(entry, from) {
    if (from == null || from === '') return null;
    const parsed = parseChatRef(from);
    if (!parsed) throw new BridgeError('TELEGRAM_SENDER_INVALID', 'from must be a user id, @username or t.me link', 400);
    if (parsed.id) {
      return parsed.id > 0 ? { _: 'messageSenderUser', user_id: parsed.id } : { _: 'messageSenderChat', chat_id: parsed.id };
    }
    const sender = await invoke(entry, { _: 'searchPublicChat', username: parsed.username });
    return sender.type?._ === 'chatTypePrivate'
      ? { _: 'messageSenderUser', user_id: sender.type.user_id }
      : { _: 'messageSenderChat', chat_id: sender.id };
  }

  const sinceToUnix = (days) => (Number(days) > 0 ? Math.floor(now() / 1000) - Math.floor(Number(days) * 86400) : 0);

  async function search(userId, { query, chat, limit, sinceDays, from, mentions, forumTopicId } = {}) {
    const entry = await ready(userId);
    const q = String(query || '').trim();
    const mentionFilter = mentions === 'unread'
      ? { _: 'searchMessagesFilterUnreadMention' }
      : mentions ? { _: 'searchMessagesFilterMention' } : null;
    if ((from || mentionFilter || forumTopicId !== undefined) && !chat) {
      throw new BridgeError('TELEGRAM_CHAT_REQUIRED', 'from, mentions and forum_topic_id filters need a chat', 400);
    }
    if (!q && !from && !mentionFilter) throw new BridgeError('TELEGRAM_QUERY_REQUIRED', 'query is required', 400);
    const max = clamp(limit, 1, 100, 20);
    const minDate = sinceToUnix(sinceDays);
    let found;
    if (chat) {
      const target = await resolveChat(entry, chat);
      const address = await topicTarget(entry, target, forumTopicId);
      found = await invoke(entry, {
        _: 'searchChatMessages',
        chat_id: target.id,
        topic_id: address.topic_id,
        query: q,
        sender_id: await senderFilter(entry, from),
        from_message_id: 0,
        offset: 0,
        limit: max,
        filter: mentionFilter,
      });
    } else {
      found = await invoke(entry, { _: 'searchMessages', chat_list: null, query: q, offset: '', limit: max, filter: null, min_date: minDate, max_date: 0 });
    }
    const messages = (found.messages || []).filter((m) => !minDate || m.date >= minDate);
    const names = await fillNames(entry, messages);
    const titles = new Map();
    for (const message of messages) {
      if (titles.has(message.chat_id)) continue;
      titles.set(message.chat_id, (await entry.client.invoke({ _: 'getChat', chat_id: message.chat_id }).catch(() => null))?.title || '');
    }
    return {
      messages: messages.map((m) => ({ ...formatMessage(m, names), chat_title: titles.get(m.chat_id) || '' })),
      total: Number(found.total_count ?? messages.length),
    };
  }

  function takeSendSlot(userId) {
    const hourAgo = now() - 3_600_000;
    const recent = (sendLog.get(userId) || []).filter((t) => t > hourAgo);
    if (recent.length >= sendsPerHour) {
      throw new BridgeError('TELEGRAM_SEND_LIMIT', `The adapter limits sending to ${sendsPerHour} Telegram messages per hour per account`, 429);
    }
    recent.push(now());
    sendLog.set(userId, recent);
  }

  async function topicTarget(entry, target, forumTopicId, replyToMessageId) {
    const reply = replyToMessageId ? await messageContext(entry, target.id, replyToMessageId) : null;
    let topic_id = null;
    if (forumTopicId !== undefined && forumTopicId !== null && forumTopicId !== '') {
      const id = messageId(forumTopicId, 'forum_topic_id');
      if (target.type?._ !== 'chatTypeSupergroup') throw new BridgeError('TELEGRAM_TOPIC_INVALID', 'forum topic requires a supergroup', 400);
      const group = await invoke(entry, { _: 'getSupergroup', supergroup_id: target.type.supergroup_id });
      if (!group.is_forum) throw new BridgeError('TELEGRAM_TOPIC_INVALID', 'chat is not a forum', 400);
      const topic = await invoke(entry, { _: 'getForumTopic', chat_id: target.id, forum_topic_id: id });
      if (topic.info?.forum_topic_id !== id) throw new BridgeError('TELEGRAM_TOPIC_INVALID', 'topic does not belong to chat', 400);
      const replyTopic = reply?.message.topic_id?.forum_topic_id ?? reply?.message.message_thread_id;
      if (reply && replyTopic !== id) throw new BridgeError('TELEGRAM_TOPIC_MISMATCH', 'reply belongs to another topic', 400);
      topic_id = { _: 'messageTopicForum', forum_topic_id: id };
    }
    return { topic_id, reply_to: reply ? { _: 'inputMessageReplyToMessage', message_id: reply.message.id, quote: null } : null };
  }

  async function sendMessage(userId, { chat, text, replyToMessageId, forumTopicId, idempotencyKey, format = 'plain', scheduleAt } = {}, guard) {
    const entry = await ready(userId);
    const body = String(text || '').trim();
    if (!body) throw new BridgeError('TELEGRAM_TEXT_REQUIRED', 'text is required', 400);
    if (body.length > 4096) throw new BridgeError('TELEGRAM_TEXT_TOO_LONG', 'text is limited to 4096 characters', 400);
    const target = await resolveChat(entry, chat);
    const address = await topicTarget(entry, target, forumTopicId, replyToMessageId);
    const scheduledAt = scheduleDate(scheduleAt, now);
    const formatted = await parseFormattedText(entry, body, format);
    const result = await pinned(entry, () => operations.execute(userId, { key: idempotencyKey,
      request: { kind: 'text', chat_id: target.id, ...address, text: formatted, scheduledAt },
      dispatch: async (sending_id) => {
        if (guard) await guard(entry, await store.read(userId));
        takeSendSlot(userId);
        return invoke(entry, { _: 'sendMessage', chat_id: target.id, ...address,
          options: { _: 'messageSendOptions', sending_id, scheduling_state: scheduledAt
            ? { _: 'messageSchedulingStateSendAtDate', send_date: scheduledAt, repeat_period: 0 } : null },
          input_message_content: { _: 'inputMessageText', text: formatted,
            ...(guard ? { link_preview_options: { _: 'linkPreviewOptions', is_disabled: true } } : {}) } });
      } }));
    const marked = !guard && replyToMessageId && result.state === 'delivered_to_server'
      ? await markReplyRead(entry, target.id, Number(replyToMessageId)) : false;
    return { ...result, sent: ['pending', 'delivered_to_server'].includes(result.state), chat: formatChat(target), format,
      ...(forumTopicId ? { forum_topic_id: Number(forumTopicId) } : {}),
      ...(scheduledAt ? { schedule_at: new Date(scheduledAt * 1000).toISOString() } : {}),
      ...(replyToMessageId ? { reply_message_marked_read: marked } : {}) };
  }

  async function setDraft(userId, { chat, text, replyToMessageId, forumTopicId, format = 'plain' } = {}, guard) {
    const entry = await ready(userId);
    const target = await resolveChat(entry, chat);
    const address = await topicTarget(entry, target, forumTopicId, replyToMessageId);
    const body = String(text ?? '').trim();
    if (!body) {
      await invoke(entry, { _: 'setChatDraftMessage', chat_id: target.id, topic_id: address.topic_id, draft_message: null });
      return { saved: false, cleared: true, chat: formatChat(target) };
    }
    if (body.length > 4096) throw new BridgeError('TELEGRAM_TEXT_TOO_LONG', 'draft is limited to 4096 characters', 400);
    const formatted = await parseFormattedText(entry, body, format);
    if (guard) await guard(entry, await store.read(userId));
    await invoke(entry, {
      _: 'setChatDraftMessage',
      chat_id: target.id,
      topic_id: address.topic_id,
      draft_message: {
        _: 'draftMessage',
        reply_to: address.reply_to,
        date: Math.floor(now() / 1000),
        content: { _: 'draftMessageContentText', text: formatted, link_preview_options: null },
        effect_id: 0,
      },
    });
    return { saved: true, cleared: false, chat: formatChat(target), text: body, format };
  }

  /** Runs fn while the session is pinned open (sweep never closes it mid-transfer). */
  async function pinned(entry, fn) {
    entry.busy = (entry.busy || 0) + 1;
    try {
      return await fn();
    } finally {
      entry.busy -= 1;
      entry.lastUsed = now();
    }
  }

  async function listMedia(userId, { chat, type = 'all', from, sinceDays, beforeMessageId, limit } = {}) {
    const entry = await ready(userId);
    const target = await resolveChat(entry, chat);
    const max = clamp(limit, 1, 100, 30);
    const filters = type === 'all' ? MEDIA_FILTERS.all : MEDIA_FILTERS[type] && [MEDIA_FILTERS[type]];
    if (!filters) throw new BridgeError('TELEGRAM_MEDIA_TYPE_INVALID', `type must be one of ${Object.keys(MEDIA_FILTERS).join(', ')}`, 400);
    const sender = await senderFilter(entry, from);
    const before = Number(beforeMessageId || 0);
    const minDate = sinceToUnix(sinceDays);
    const byId = new Map();
    for (const filter of filters) {
      const found = await invoke(entry, {
        _: 'searchChatMessages',
        chat_id: target.id,
        query: '',
        sender_id: sender,
        from_message_id: before,
        offset: 0,
        limit: max,
        filter: { _: filter },
      });
      for (const message of found.messages || []) {
        if (before && message.id >= before) continue;
        if (minDate && message.date < minDate) continue;
        byId.set(message.id, message);
      }
    }
    const messages = [...byId.values()].sort((a, b) => b.id - a.id).slice(0, max);
    const names = await fillNames(entry, messages);
    return {
      chat: formatChat(target),
      items: messages.map((m) => formatMessage(m, names, target.last_read_inbox_message_id)),
      next_before_message_id: messages.length === max ? messages[messages.length - 1].id : null,
    };
  }

  /** Downloads one message attachment into TDLib's files dir; call releaseFile after streaming it. */
  async function downloadFile(userId, { chat, messageId, maxBytes = maxDownloadBytes } = {}) {
    const entry = await ready(userId);
    return pinned(entry, async () => {
      const target = await resolveChat(entry, chat);
      const message = await invoke(entry, { _: 'getMessage', chat_id: target.id, message_id: Number(messageId) });
      const attachment = messageAttachment(message);
      if (!attachment) throw new BridgeError('TELEGRAM_NO_FILE', 'This message has no downloadable file', 404);
      if (attachment.meta.size > maxBytes) {
        throw new BridgeError('TELEGRAM_FILE_TOO_LARGE', `File is ${attachment.meta.size} bytes; the limit is ${maxBytes}`, 413);
      }
      const file = await invoke(entry, {
        _: 'downloadFile', file_id: attachment.file.id, priority: 1, offset: 0, limit: 0, synchronous: true,
      });
      if (!file?.local?.is_downloading_completed || !file.local.path) {
        throw new BridgeError('TELEGRAM_DOWNLOAD_FAILED', 'Telegram did not finish the download', 502);
      }
      return { path: file.local.path, fileId: file.id, meta: { ...attachment.meta, size: Number(file.size || attachment.meta.size) } };
    });
  }

  async function releaseFile(userId, fileId) {
    const entry = entries.get(userId);
    if (entry && fileId) await entry.client.invoke({ _: 'deleteFile', file_id: fileId }).catch(() => {});
  }

  /** Where the HTTP layer stores an upload before sendFile. */
  async function uploadPath(userId, name) {
    assertUserId(userId);
    const dir = join(userDir(userId), 'uploads');
    await mkdir(dir, { recursive: true });
    return join(dir, `${randomUUID()}-${safeFileName(name) || 'file'}`);
  }

  async function sendFile(userId, {
    chat, filePath, name, kind = 'auto', caption = '', replyToMessageId, forumTopicId, idempotencyKey, format = 'plain',
    voiceDuration, voiceWaveform,
  } = {}) {
    let retained = false;
    try {
      const entry = await ready(userId), text = String(caption || '').trim();
      if (text.length > 1024) throw new BridgeError('TELEGRAM_CAPTION_TOO_LONG', 'caption is limited to 1024 characters', 400);
      const formattedCaption = await parseFormattedText(entry, text, format);
      const size = (await stat(filePath)).size, resolvedKind = sendKind(kind, name, size);
      const voice = resolvedKind === 'voice' ? await voiceMetadata(filePath, { duration: voiceDuration, waveform: voiceWaveform }) : null;
      const target = await resolveChat(entry, chat), address = await topicTarget(entry, target, forumTopicId, replyToMessageId);
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(filePath)) hash.update(chunk);
      const result = await pinned(entry, () => operations.execute(userId, { key: idempotencyKey,
        request: { kind: resolvedKind, chat_id: target.id, ...address, name, size, hash: hash.digest('hex'), caption: formattedCaption, voice },
        dispatch: async (sending_id) => {
          takeSendSlot(userId);
          await store.transaction(userId, (state) => {
            const op = Object.values(state.operations).find((v) => v.sending_id === sending_id);
            op.upload_path = filePath;
          });
          retained = true;
          return invoke(entry, { _: 'sendMessage', chat_id: target.id, ...address,
            options: { _: 'messageSendOptions', sending_id },
            input_message_content: inputFileContentWithVoice(resolvedKind, filePath, text, formattedCaption, voice) });
        } }));
      await cleanupUploads(userId);
      const marked = replyToMessageId && result.state === 'delivered_to_server' ? await markReplyRead(entry, target.id, Number(replyToMessageId)) : false;
      return { ...result, sent: ['pending', 'delivered_to_server'].includes(result.state), chat: formatChat(target), kind: resolvedKind, size, format,
        ...(replyToMessageId ? { reply_message_marked_read: marked } : {}) };
    } finally {
      if (!retained) await rm(filePath, { force: true }).catch(() => {});
    }
  }

  async function cleanupUploads(owner) {
    const state = await store.read(owner);
    for (const op of Object.values(state.operations)) {
      if (!op.upload_path || !['delivered_to_server', 'failed'].includes(op.state)) continue;
      await rm(op.upload_path, { force: true });
      await store.transaction(owner, (current) => { delete current.operations[op.id].upload_path; });
    }
    const retained = new Set(Object.values(state.operations).map((op) => op.upload_path).filter(Boolean));
    const dir = join(userDir(owner), 'uploads');
    for (const file of await readdir(dir, { withFileTypes: true }).catch((error) => { if (error.code === 'ENOENT') return []; throw error; })) {
      const path = join(dir, file.name);
      if (file.isFile() && !retained.has(path) && now() - (await stat(path)).mtimeMs > 86400_000) await rm(path, { force: true });
    }
  }

  async function setSubscription(owner, options) {
    if (options === undefined) {
      const existing = await events.subscription(owner);
      if (!existing?.enabled) return existing;
      await ready(owner);
    }
    return events.subscription(owner, options, async (rule, chats) => {
      const entry = await ready(owner);
      await checkScope?.(entry, rule, chats);
    });
  }

  async function regularPeer(entry, chat, id) {
    if (!entry.me?.id || id === entry.me.id || chat.id !== id || chatKind(chat) !== 'private' || chat.type.user_id !== id) return false;
    const peer = await invoke(entry, { _: 'getUser', user_id: id });
    return peer.id === id && peer.type?._ === 'userTypeRegular' && !entry.revoked && entry.state === 'ready' && !entry.closingByUs;
  }

  async function sweep() {
    const t = now();
    const subscribed = new Set();
    for (const owner of await events.owners()) {
      try {
        const state = await store.read(owner);
        if (state.subscription?.enabled) {
          subscribed.add(owner);
          const entry = entries.get(owner) || await ready(owner);
          await verifiedIdentity(entry);
          deliverPending(entry);
        }
        await cleanupUploads(owner);
      } catch {
        subscribed.add(owner); // Do not evict a session whose subscription state is unreadable.
        log.error('[tg] account maintenance failed');
      }
    }
    for (const entry of [...entries.values()]) {
      if (entry.busy > 0) continue;
      if (entry.state === 'ready') {
        if (!subscribed.has(entry.userId) && t - entry.lastUsed > idleMs) await closeEntry(entry);
      } else if (t - (entry.loginStartedAt || entry.openedAt) > loginTtlMs) {
        await closeEntry(entry);
        if (!(await readMeta(entry.userId))?.connected) await wipe(entry.userId).catch(() => {});
      }
    }
  }

  async function closeAll() {
    operations.close();
    await Promise.all([...entries.values()].map(async (entry) => {
      await closeEntry(entry);
      await entry.updates;
    }));
    await store.drain();
  }

  const metadata = createMetadataReader({ ready, invoke, resolveChat, fillNames, pinned, maxDownloadBytes, BridgeError });
  const interactions = createInteractions({ ready, invoke, resolveChat, messageContext, topicTarget, operations, store, pinned, takeSendSlot, BridgeError });

  const { checkScope, ...extraMethods } = extend?.({ ready, store, pinned, now, synced, resolveChat, regularPeer, setDraft, sendMessage }) ?? {};
  return {
    status,
    startLogin,
    submitCode,
    submitPassword,
    logout,
    listChats,
    readChat,
    chatInfo: metadata.chatInfo,
    messageReadStatus,
    userProfile: metadata.userProfile,
    listTopics: metadata.listTopics,
    topicInfo: metadata.topicInfo,
    topicHistory: metadata.topicHistory,
    downloadPhoto: metadata.downloadPhoto,
    unreadMessages,
    markRead,
    markUnread,
    search,
    editMessage,
    deleteMessage,
    forwardMessage,
    setReaction: interactions.setReaction,
    reactions: interactions.reactions,
    stickers: interactions.stickers,
    sendSticker: interactions.sendSticker,
    events: async (owner, options) => {
      await ready(owner);
      return events.list(owner, options);
    },
    subscription: setSubscription,
    ...extraMethods,
    operation: operations.get,
    archiveChat,
    pinChat,
    joinChat,
    sendMessage,
    setDraft,
    listMedia,
    downloadFile,
    releaseFile,
    uploadPath,
    sendFile,
    sweep,
    closeAll,
    activeCount: () => entries.size,
  };
}
