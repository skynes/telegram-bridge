import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BridgeError, createSessionManager } from './sessions.js';

/**
 * Internal Telegram (TDLib) adapter. Reachable only from the host application's
 * private network — never from untrusted clients or the browser. Every request
 * carries `Authorization: Bearer TG_BRIDGE_KEY`; the account id in the path is
 * trusted because only the host service holds that key.
 */

const MAX_BODY = 64 * 1024;

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new BridgeError('TELEGRAM_BODY_TOO_LARGE', 'request body too large', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new BridgeError('TELEGRAM_BODY_INVALID', 'invalid JSON body', 400));
      }
    });
    req.on('error', reject);
  });
}

/** Streams an upload body to target, failing with 413 past maxBytes. */
async function receiveFile(req, target, maxBytes) {
  let size = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, done) {
      size += chunk.length;
      if (size > maxBytes) {
        done(new BridgeError('TELEGRAM_FILE_TOO_LARGE', `Upload exceeds ${maxBytes} bytes`, 413));
        return;
      }
      done(null, chunk);
    },
  });
  try {
    await pipeline(req, limiter, createWriteStream(target, { mode: 0o600 }));
  } catch (error) {
    await rm(target, { force: true }).catch(() => {});
    throw error instanceof BridgeError ? error : new BridgeError('TELEGRAM_UPLOAD_FAILED', `Upload failed: ${error.message}`, 400);
  }
  if (!size) {
    await rm(target, { force: true }).catch(() => {});
    throw new BridgeError('TELEGRAM_FILE_EMPTY', 'Uploaded file is empty', 400);
  }
}

function sendError(res, error, label, log) {
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599 ? error.status : 500;
  if (status >= 500) log.error(`[tg] ${label}: request failed`);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  send(res, status, {
    error: {
      code: error?.code && typeof error.code === 'string' ? error.code : 'TELEGRAM_ERROR',
      message: status >= 500 && !error?.status ? 'Telegram adapter request failed' : String(error?.message || error),
      ...(error?.retryAfter ? { retryAfter: error.retryAfter } : {}),
    },
  });
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(data);
}

export function createBridgeServer({ sessions, apiKey, extraRoutes = {}, maxUploadBytes = 512 * 1024 * 1024, log = console }) {
  const routes = {
    'GET status': (userId) => sessions.status(userId),
    'POST login': (userId, body) => sessions.startLogin(userId, { method: body.method, phone: body.phone }),
    'POST code': (userId, body) => sessions.submitCode(userId, body.code),
    'POST password': (userId, body) => sessions.submitPassword(userId, body.password),
    'DELETE session': (userId) => sessions.logout(userId),
    'POST chats': (userId, body) => sessions.listChats(userId, {
      limit: body.limit,
      query: body.query,
      unreadOnly: body.unread_only === true,
      kind: body.kind,
      list: body.list,
    }),
    'POST unread': (userId, body) => sessions.unreadMessages(userId, {
      kind: body.kind,
      list: body.list,
      limit: body.limit,
      perChat: body.per_chat,
    }),
    'POST history': (userId, body) => sessions.readChat(userId, {
      chat: body.chat,
      limit: body.limit,
      beforeMessageId: body.before_message_id,
    }),
    'POST chat-info': (userId, body) => sessions.chatInfo(userId, {
      chat: body.chat, includePhone: body.include_phone,
    }),
    'POST user-profile': (userId, body) => sessions.userProfile(userId, {
      telegramUserId: body.telegram_user_id,
      chat: body.chat,
      includePhone: body.include_phone,
    }),
    'POST topics': (userId, body) => sessions.listTopics(userId, {
      chat: body.chat,
      query: body.query,
      limit: body.limit,
      offsetDate: body.offset_date,
      offsetMessageId: body.offset_message_id,
      offsetForumTopicId: body.offset_forum_topic_id,
    }),
    'POST topic-info': (userId, body) => sessions.topicInfo(userId, {
      chat: body.chat,
      forumTopicId: body.forum_topic_id,
    }),
    'POST topic-history': (userId, body) => sessions.topicHistory(userId, {
      chat: body.chat,
      forumTopicId: body.forum_topic_id,
      limit: body.limit,
      beforeMessageId: body.before_message_id,
    }),
    'POST message-read-status': (userId, body) => sessions.messageReadStatus(userId, {
      chat: body.chat, messageId: body.message_id,
    }),
    'POST mark-read': (userId, body) => sessions.markRead(userId, {
      chat: body.chat,
      upToMessageId: body.up_to_message_id,
    }),
    'POST mark-unread': (userId, body) => sessions.markUnread(userId, { chat: body.chat, marked: true }),
    'POST search': (userId, body) => sessions.search(userId, {
      query: body.query,
      chat: body.chat,
      limit: body.limit,
      sinceDays: body.since_days,
      from: body.from,
      mentions: body.mentions,
      forumTopicId: body.forum_topic_id,
    }),
    'POST media': (userId, body) => sessions.listMedia(userId, {
      chat: body.chat,
      type: body.type,
      from: body.from,
      sinceDays: body.since_days,
      beforeMessageId: body.before_message_id,
      limit: body.limit,
    }),
    'POST send': (userId, body) => sessions.sendMessage(userId, {
      chat: body.chat, text: body.text, replyToMessageId: body.reply_to_message_id,
      forumTopicId: body.forum_topic_id, idempotencyKey: body.idempotency_key,
      format: body.format, scheduleAt: body.schedule_at,
    }),
    'POST draft': (userId, body) => sessions.setDraft(userId, {
      chat: body.chat, text: body.text, replyToMessageId: body.reply_to_message_id,
      forumTopicId: body.forum_topic_id, format: body.format,
    }),
    'POST edit': (userId, body) => sessions.editMessage(userId, {
      chat: body.chat,
      messageId: body.message_id,
      text: body.text,
      format: body.format,
    }),
    'POST delete': (userId, body) => sessions.deleteMessage(userId, {
      chat: body.chat,
      messageId: body.message_id,
      forEveryone: body.for_everyone !== false,
    }),
    'POST forward': (userId, body) => sessions.forwardMessage(userId, {
      fromChat: body.from_chat,
      toChat: body.to_chat,
      messageId: body.message_id,
      asCopy: body.as_copy === true,
      removeCaption: body.remove_caption === true,
    }),
    'POST reaction': (userId, body) => sessions.setReaction(userId, {
      chat: body.chat, messageId: body.message_id, emoji: body.emoji,
      customEmojiId: body.custom_emoji_id, action: body.action, remove: body.remove, big: body.big,
    }),
    'POST reactions': (userId, body) => sessions.reactions(userId, {
      chat: body.chat, messageId: body.message_id, emoji: body.emoji,
      customEmojiId: body.custom_emoji_id, offset: body.offset, limit: body.limit, includeReactors: body.include_reactors,
    }),
    'POST stickers': (userId, body) => sessions.stickers(userId, {
      chat: body.chat, query: body.query, limit: body.limit, source: body.source,
    }),
    'POST send-sticker': (userId, body) => sessions.sendSticker(userId, {
      chat: body.chat, fileId: body.file_id, replyToMessageId: body.reply_to_message_id,
      forumTopicId: body.forum_topic_id, idempotencyKey: body.idempotency_key,
    }),
    'POST events': (userId, body) => sessions.events(userId, { after: body.after, limit: body.limit, epoch: body.epoch }),
    'POST subscription': (userId, body) => sessions.subscription(userId, body.enabled === undefined ? undefined : body),
    ...extraRoutes,
    'POST operation': (userId, body) => sessions.operation(userId, body.operation_id),
    'POST archive': (userId, body) => sessions.archiveChat(userId, { chat: body.chat, archived: body.archived !== false }),
    'POST pin': (userId, body) => sessions.pinChat(userId, { chat: body.chat, pinned: body.pinned !== false, list: body.list }),
    'POST join': (userId, body) => sessions.joinChat(userId, { chat: body.chat }),
  };

  return http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://bridge');
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, sessions: sessions.activeCount() });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (req.headers.origin !== undefined) return send(res, 403, { error: { code: 'ORIGIN_FORBIDDEN', message: 'forbidden' } });
    const auth = /^Bearer +([^\s]+)$/i.exec(req.headers.authorization || '')?.[1] || '';
    if (!safeEqual(auth, apiKey)) return send(res, 401, { error: { code: 'UNAUTHORIZED', message: 'unauthorized' } });

    const match = url.pathname.match(/^\/v1\/users\/([^/]+)\/([a-z-]+)$/);
    const q = url.searchParams;
    // File transfers carry metadata in the query string and the file as a raw stream.
    if (match && req.method === 'POST' && match[2] === 'sendfile') {
      const userId = decodeURIComponent(match[1]);
      try {
        const name = q.get('name') || 'file';
        const target = await sessions.uploadPath(userId, name);
        await receiveFile(req, target, maxUploadBytes);
        return send(res, 200, await sessions.sendFile(userId, {
          chat: q.get('chat'),
          filePath: target,
          name,
          kind: q.get('kind') || 'auto',
          caption: q.get('caption') || '',
          format: q.get('format') || 'plain',
          replyToMessageId: q.get('reply_to_message_id'),
          forumTopicId: q.get('forum_topic_id'),
          idempotencyKey: q.get('idempotency_key') ?? undefined,
          voiceDuration: q.get('voice_duration'),
          voiceWaveform: q.get('voice_waveform'),
        }));
      } catch (error) {
        return sendError(res, error, 'POST sendfile', log);
      }
    }
    if (match && req.method === 'GET' && ['file', 'photo'].includes(match[2])) {
      const userId = decodeURIComponent(match[1]);
      let download = null;
      try {
        download = match[2] === 'photo'
          ? await sessions.downloadPhoto(userId, {
            chat: q.has('chat') ? q.get('chat') : undefined,
            telegramUserId: q.has('telegram_user_id') ? q.get('telegram_user_id') : undefined,
            size: q.has('size') ? q.get('size') : undefined,
          })
          : await sessions.downloadFile(userId, { chat: q.get('chat'), messageId: q.get('message_id') });
        const size = (await stat(download.path)).size;
        const fileMeta = match[2] === 'photo'
          ? { ...download.meta, fileId: download.fileId, size }
          : { ...download.meta, size };
        res.writeHead(200, {
          'Content-Type': download.meta.mime || 'application/octet-stream',
          'Content-Length': size,
          'Cache-Control': 'no-store',
          'X-Telegram-File': encodeURIComponent(JSON.stringify(fileMeta)),
        });
        await pipeline(createReadStream(download.path), res);
      } catch (error) {
        sendError(res, error, 'GET ' + (match[2] === 'photo' ? 'photo' : 'file'), log);
      } finally {
        if (download) await sessions.releaseFile(userId, download.fileId);
      }
      return;
    }
    const handler = match && routes[`${req.method} ${match[2]}`];
    if (!handler) return send(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    try {
      const body = req.method === 'POST' ? await readJson(req) : {};
      send(res, 200, await handler(decodeURIComponent(match[1]), body));
    } catch (error) {
      sendError(res, error, `${req.method} ${match[2]}`, log);
    }
  });
}

export async function main({ sessionFactory = createSessionManager, serverFactory = createBridgeServer, webhook, dataRoot = process.env.TG_DATA_ROOT || './data' } = {}) {
  const apiKey = process.env.TG_BRIDGE_KEY || '';
  if (apiKey.length < 32) throw new Error('TG_BRIDGE_KEY must be at least 32 characters');
  const apiId = Number(process.env.TG_APP_API_ID || process.env.TELEGRAM_API_ID || 0);
  const apiHash = process.env.TG_APP_API_HASH || process.env.TELEGRAM_API_HASH || '';
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash) throw new Error('TG_APP_API_ID and TG_APP_API_HASH are required');

  const port = Number(process.env.PORT || 8083);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid port');
  dataRoot = resolvePath(dataRoot);
  await mkdir(dataRoot, { recursive: true, mode: 0o700 });
  const tdl = await import('tdl');
  const { getTdjson } = await import('prebuilt-tdlib');
  tdl.configure({ tdjson: getTdjson(), verbosityLevel: Number(process.env.TG_TDLIB_VERBOSITY || 1) });

  const sessions = sessionFactory({
    dataRoot,
    apiId,
    apiHash,
    dbSecret: process.env.TG_BRIDGE_DB_SECRET || '',
    createTdClient: (options) => tdl.createClient(options),
    idleMs: Number(process.env.TG_IDLE_MINUTES || 10) * 60_000,
    maxClients: Number(process.env.TG_MAX_CLIENTS || 100),
    sendsPerHour: Number(process.env.TG_SENDS_PER_HOUR || 30),
    maxDownloadBytes: Number(process.env.TG_MAX_FILE_MB || 512) * 1024 * 1024,
    webhook: webhook ?? (process.env.TG_WEBHOOK_URL ? { url: process.env.TG_WEBHOOK_URL, secret: process.env.TG_WEBHOOK_SECRET || '' } : null),
  });
  let sweeping = false;
  const sweep = async () => {
    if (sweeping) return;
    sweeping = true;
    try { await sessions.sweep(); } catch { console.error('[tg] maintenance failed'); }
    finally { sweeping = false; }
  };

  const server = serverFactory({
    sessions,
    apiKey,
    maxUploadBytes: Number(process.env.TG_MAX_FILE_MB || 512) * 1024 * 1024,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, process.env.TG_HOST || '127.0.0.1', resolve);
  });
  console.log(`[tg] bridge listening on :${port}`);
  void sweep();
  const sweeper = setInterval(sweep, 5_000);
  sweeper.unref();

  const shutdown = async () => {
    clearInterval(sweeper);
    server.close();
    await sessions.closeAll().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  return { server, sessions };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((error) => {
    console.error(`[tg] fatal: ${error?.message || error}`);
    process.exit(1);
  });
}
