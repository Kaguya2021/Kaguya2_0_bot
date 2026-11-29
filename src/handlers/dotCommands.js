// Роутер .команд владельца в Telegram Business (сообщения владельца в бизнес-чате).
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { InputFile } from 'grammy';
import { db } from '../db/index.js';
import { escapeHTML } from '../services/html.js';
import { switchLayout, parseDurationMs, safeCalc, formatSenderName } from '../services/dotUtils.js';
import { deleteBusinessNow } from '../services/deleteQueue.js';
import { setChatRuleInCache, burnTimers } from '../bot/state.js';
import { notifyOwner, deleteTrigger, chatTitle, RIGHTS_HINT } from './dotShared.js';
import { AI_COMMANDS, aiHandlers } from './aiCommands.js';
import { RP_MANAGE_COMMANDS, rpHandlers, executeRp } from './rpCommands.js';
import { GAME_COMMANDS, gameHandlers } from './gameCommands.js';

export { notifyOwner, RIGHTS_HINT };

export const DEL_MAX = 50;
export const SPAM_MAX = 5000;
export const BURN_LIMITS = Object.freeze({ minMs: 3000, maxMs: 600_000 });

const activeSpams = new Map();

export const HELP_TEXT =
  '📖 <b>.команды</b> (пишите в любом бизнес-чате, триггер удаляется)\n\n' +
  '🛡 <b>Модерация</b> (отчёт — сюда, в личку):\n' +
  '<code>.mute</code> / <code>.unmute</code> — удалять все сообщения собеседника\n' +
  '<code>.wsag</code> / <code>.unwsag</code> — удалять его стикеры и GIF\n' +
  '<code>.del</code> — удалить отвеченное сообщение (reply) или последнее\n' +
  '<code>.del N</code> — удалить последние N сообщений (1–50)\n\n' +
  '🤖 <b>ИИ (Gemini)</b>:\n' +
  '<code>.ai вопрос</code> — ответ ИИ в чат (или reply на сообщение)\n' +
  '<code>.autoai инструкция</code> / <code>.unautoai</code> — ИИ отвечает собеседнику за вас\n' +
  '<code>.dialog [N]</code> — разбор последних N сообщений (5–50) — сюда, в личку\n' +
  '<code>.kawaii</code> / <code>.unkawaii</code> — переписывать ваши сообщения в аниме-стиле\n\n' +
  '🧰 <b>Утилиты</b>:\n' +
  '<code>.spam 10 текст</code> — отправить текст N раз (1–5000)\n' +
  '<code>.stopspam</code> — остановить текущий спам в чате\n' +
  '<code>.sw текст</code> — сменить раскладку (или reply на сообщение)\n' +
  '<code>.calc 2*(3+4)</code> — калькулятор\n' +
  '<code>.burn 30s текст</code> — сообщение, которое удалится само (3с–10м)\n' +
  '<code>.id</code> — ID чата, собеседника и сообщений (в личку)\n\n' +
  '🎭 <b>RP-команды</b> (reply на сообщение — цель, текст после команды — комментарий):\n' +
  '<code>.обнять</code> <code>.поцеловать</code> <code>.погладить</code> <code>.кусь</code> <code>.пнуть</code> и др.\n' +
  '<code>.addrp .триггер текст</code> — своя RP (до 3; reply на GIF/стикер — привяжет медиа)\n' +
  '<code>.myrp</code> — ваши RP · <code>.delrp .триггер</code> — удалить\n\n' +
  '🎮 <b>Игры</b> (кнопки в чате, жмут оба участника):\n' +
  '<code>.saper</code> — сапёр 5×5 (4 мины, первый ход безопасен)\n' +
  '<code>.ttt</code> — крестики-нолики: вы ❌ против собеседника ⭕\n' +
  '<code>.rps</code> — камень-ножницы-бумага (выбор скрыт до хода обоих)\n' +
  '<code>.tod [правда|действие]</code> — правда или действие\n\n' +
  '<code>.help</code> — эта шпаргалка';

const COMMANDS = new Set(['mute', 'unmute', 'wsag', 'unwsag', 'del', 'spam', 'stopspam', 'burn', 'sw', 'calc', 'id', 'help']);

export function isKnownDotCommand(command) {
  return COMMANDS.has(command) || AI_COMMANDS.has(command) || RP_MANAGE_COMMANDS.has(command) ||
    GAME_COMMANDS.has(command);
}

function formatNumber(n) {
  return Number.isInteger(n) ? String(n) : String(n).replace('.', ',');
}

function formatUserLabel(user) {
  if (!user) return 'Пользователь';
  if (user.username) return `@${escapeHTML(user.username)}`;
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ') || user.title;
  return escapeHTML(fullName || 'Пользователь');
}

async function sendMuteBanner(ctx, c, videoFileName, caption) {
  const videoPath = fileURLToPath(new URL(`../../gif/${videoFileName}`, import.meta.url));
  try {
    if (fs.existsSync(videoPath)) {
      await ctx.api.sendVideo(c.chatId, new InputFile(videoPath), {
        business_connection_id: c.connectionId,
        caption,
        parse_mode: 'HTML',
        supports_streaming: true
      });
    } else {
      await ctx.api.sendMessage(c.chatId, caption, {
        business_connection_id: c.connectionId,
        parse_mode: 'HTML'
      });
    }
  } catch (e) {
    await notifyOwner(
      ctx.api,
      c.ownerId,
      `⚠️ Не удалось отправить уведомление о муте в чат (${escapeHTML(e?.description || e?.message || 'ошибка')}).`
    );
  }
}

async function applyRule(ctx, c, patch, { onText, rightsSensitive }) {
  await deleteTrigger(ctx.api, c.connectionId, c.messageId);
  try {
    const saved = await db.setChatRule(c.ownerId, c.chatId, patch);
    setChatRuleInCache(c.ownerId, c.chatId, saved || patch);
  } catch (e) {
    await notifyOwner(ctx.api, c.ownerId, '⚠️ Не удалось сохранить правило (база данных недоступна). Попробуйте ещё раз через минуту.');
    return;
  }
  const title = `<b>${escapeHTML(chatTitle(c.chat))}</b>`;
  if (rightsSensitive && c.meta?.canDeleteAll === false) {
    await notifyOwner(
      ctx.api,
      c.ownerId,
      `${onText(title)}\n\n⚠️ Но у бота нет права удалять сообщения собеседника — правило не сработает.\n${RIGHTS_HINT}`
    );
    return;
  }
  await notifyOwner(ctx.api, c.ownerId, onText(title));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const handlers = {
  async mute(ctx, c) {
    await applyRule(ctx, c, { isMuted: true }, {
      rightsSensitive: true,
      onText: (t) => `🔇 Мут включён для диалога ${t}. Его новые сообщения будут удаляться, автоответ ему не отправляется.\nСнять: <code>.unmute</code>`
    });

    const initiator = formatUserLabel(c.businessMessage?.from);
    const target = formatUserLabel(c.chat);
    const caption =
      `🔇 <b>Собеседник замучен</b>\n` +
      `<blockquote>Инициатор: ${initiator}\n` +
      `Собеседник: ${target}</blockquote>`;

    await sendMuteBanner(ctx, c, 'mute.mp4', caption);
  },

  async unmute(ctx, c) {
    await applyRule(ctx, c, { isMuted: false }, {
      rightsSensitive: false,
      onText: (t) => `🔊 Мут снят для диалога ${t}.`
    });

    const initiator = formatUserLabel(c.businessMessage?.from);
    const target = formatUserLabel(c.chat);
    const caption =
      `🔊 <b>Собеседник размучен</b>\n` +
      `<blockquote>Инициатор: ${initiator}\n` +
      `Собеседник: ${target}</blockquote>`;

    await sendMuteBanner(ctx, c, 'unmute.mp4', caption);
  },

  wsag: (ctx, c) => applyRule(ctx, c, { deleteStickersGifs: true }, {
    rightsSensitive: true,
    onText: (t) => `🧹 Автоудаление стикеров и GIF включено для диалога ${t}.\nВыключить: <code>.unwsag</code>`
  }),

  unwsag: (ctx, c) => applyRule(ctx, c, { deleteStickersGifs: false }, {
    rightsSensitive: false,
    onText: (t) => `🖼 Автоудаление стикеров и GIF выключено для диалога ${t}.`
  }),

  async del(ctx, c) {
    const reply = c.businessMessage.reply_to_message;
    let targets = [];

    if (!c.args && reply?.message_id) {
      targets = [reply.message_id];
    } else {
      const n = c.args ? Number(c.args) : 1;
      if (!Number.isInteger(n) || n < 1 || n > DEL_MAX) {
        await deleteTrigger(ctx.api, c.connectionId, c.messageId);
        await notifyOwner(ctx.api, c.ownerId, `⚠️ <code>.del N</code>: N — целое число от 1 до ${DEL_MAX}.`);
        return;
      }
      try {
        targets = await db.getRecentCachedMessageIds(c.connectionId, c.chatId, n, {
          beforeMessageId: c.messageId,
          senderId: c.meta?.canDeleteAll === false ? c.ownerId : null
        });
      } catch (e) {
        await deleteTrigger(ctx.api, c.connectionId, c.messageId);
        await notifyOwner(ctx.api, c.ownerId, '⚠️ <code>.del</code>: база данных недоступна, попробуйте позже.');
        return;
      }
    }

    try {
      await deleteBusinessNow(ctx.api, c.connectionId, [...targets, c.messageId]);
      await notifyOwner(ctx.api, c.ownerId, `🗑 Удалено сообщений: <b>${targets.length}</b> в диалоге <b>${escapeHTML(chatTitle(c.chat))}</b>.`);
    } catch (e) {
      const hint = c.meta?.canDeleteAll === false ? `\n${RIGHTS_HINT}` : '';
      await notifyOwner(ctx.api, c.ownerId, `⚠️ <code>.del</code>: не удалось удалить сообщения (${escapeHTML(e?.description || e?.message || 'ошибка')}).${hint}`);
    }
  },

  async spam(ctx, c) {
    await deleteTrigger(ctx.api, c.connectionId, c.messageId);
    const match = c.args.match(/^(\d+)\s+([\s\S]+)$/);
    const count = match ? Number(match[1]) : 0;
    const text = match ? match[2].trim() : '';

    if (!Number.isInteger(count) || count < 1 || count > SPAM_MAX || !text) {
      await notifyOwner(ctx.api, c.ownerId, `⚠️ Формат: <code>.spam 10 текст</code> (количество от 1 до ${SPAM_MAX}).`);
      return;
    }

    if (activeSpams.has(c.chatId)) {
      await notifyOwner(ctx.api, c.ownerId, '⚠️ В этом чате уже идёт спам. Остановить: <code>.stopspam</code>');
      return;
    }

    const task = { cancelled: false };
    activeSpams.set(c.chatId, task);

    (async () => {
      try {
        for (let i = 0; i < count; i++) {
          if (task.cancelled) break;
          try {
            await ctx.api.sendMessage(c.chatId, text, { business_connection_id: c.connectionId });
            if (i < count - 1 && !task.cancelled) await sleep(200);
          } catch (e) {
            const retryAfter = e?.parameters?.retry_after;
            if (retryAfter && !task.cancelled) {
              await sleep((retryAfter + 1) * 1000);
              i--;
              continue;
            }
            await notifyOwner(ctx.api, c.ownerId, `⚠️ <code>.spam</code> остановлен на ${i + 1}/${count} (${escapeHTML(e?.description || e?.message || 'ошибка')}).`);
            return;
          }
        }
      } finally {
        if (activeSpams.get(c.chatId) === task) {
          activeSpams.delete(c.chatId);
        }
      }
    })();
  },

  async stopspam(ctx, c) {
    await deleteTrigger(ctx.api, c.connectionId, c.messageId);
    const task = activeSpams.get(c.chatId);
    if (task) {
      task.cancelled = true;
      activeSpams.delete(c.chatId);
      await notifyOwner(ctx.api, c.ownerId, '🛑 Спам в этом чате остановлен.');
    }
  },

  async burn(ctx, c) {
    const [token, ...rest] = c.args.split(/\s+/);
    const text = c.args.slice((token || '').length).trim();
    const ms = parseDurationMs(token || '', BURN_LIMITS);
    await deleteTrigger(ctx.api, c.connectionId, c.messageId);
    if (!ms || !text || !rest.length) {
      await notifyOwner(ctx.api, c.ownerId, '⚠️ Формат: <code>.burn 30s текст</code> (время 3с–10м: <code>30s</code>, <code>2m</code>, <code>30с</code>, <code>5м</code>).');
      return;
    }
    let sent;
    try {
      sent = await ctx.api.sendMessage(c.chatId, text, { business_connection_id: c.connectionId });
    } catch (e) {
      await notifyOwner(ctx.api, c.ownerId, `⚠️ <code>.burn</code>: не удалось отправить сообщение (${escapeHTML(e?.description || e?.message || 'ошибка')}).`);
      return;
    }
    const timer = setTimeout(() => {
      burnTimers.delete(timer);
      deleteBusinessNow(ctx.api, c.connectionId, [sent.message_id]).catch(() => {});
    }, ms);
    timer.unref?.();
    burnTimers.add(timer);
  },

  async sw(ctx, c) {
    const reply = c.businessMessage.reply_to_message;
    const source = c.args || reply?.text || reply?.caption || '';
    await deleteTrigger(ctx.api, c.connectionId, c.messageId);
    if (!source.trim()) {
      await notifyOwner(ctx.api, c.ownerId, '⚠️ Формат: <code>.sw текст</code> или ответьте <code>.sw</code> на сообщение.');
      return;
    }
    try {
      await ctx.api.sendMessage(c.chatId, switchLayout(source), { business_connection_id: c.connectionId });
    } catch (e) {
      await notifyOwner(ctx.api, c.ownerId, `⚠️ <code>.sw</code>: не удалось отправить (${escapeHTML(e?.description || e?.message || 'ошибка')}).`);
    }
  },

  async calc(ctx, c) {
    await deleteTrigger(ctx.api, c.connectionId, c.messageId);
    let result;
    try {
      result = safeCalc(c.args);
    } catch (e) {
      await notifyOwner(ctx.api, c.ownerId, `⚠️ <code>.calc</code>: ${escapeHTML(e?.message || 'ошибка')}.`);
      return;
    }
    try {
      await ctx.api.sendMessage(c.chatId, `${c.args} = ${formatNumber(result)}`, { business_connection_id: c.connectionId });
    } catch (e) {
      await notifyOwner(ctx.api, c.ownerId, `⚠️ <code>.calc</code>: не удалось отправить (${escapeHTML(e?.description || e?.message || 'ошибка')}).`);
    }
  },

  async id(ctx, c) {
    await deleteTrigger(ctx.api, c.connectionId, c.messageId);
    const chat = c.chat || {};
    const reply = c.businessMessage.reply_to_message;
    const lines = [
      '🆔 <b>ID</b>',
      `Диалог: <b>${escapeHTML(chatTitle(chat))}</b>`,
      `chat_id: <code>${escapeHTML(c.chatId)}</code>`,
      `message_id (.id): <code>${c.messageId}</code>`
    ];
    if (reply) {
      lines.push(`reply message_id: <code>${reply.message_id}</code>`);
      if (reply.from) lines.push(`reply user_id: <code>${reply.from.id}</code> (${escapeHTML(formatSenderName(reply.from))})`);
    }
    lines.push(`connection_id: <code>${escapeHTML(c.connectionId)}</code>`);
    await notifyOwner(ctx.api, c.ownerId, lines.join('\n'));
  },

  async help(ctx, c) {
    await deleteTrigger(ctx.api, c.connectionId, c.messageId);
    await notifyOwner(ctx.api, c.ownerId, HELP_TEXT);
  }
};

export async function handleDotCommand(ctx, { parsed, businessMessage, connectionId, chatId, ownerId, meta }) {
  if (!parsed?.command) return false;
  const c = {
    command: parsed.command,
    args: parsed.args || '',
    businessMessage,
    chat: businessMessage.chat,
    connectionId,
    chatId: String(chatId),
    ownerId: String(ownerId),
    messageId: businessMessage.message_id,
    meta: meta || null,
    isReserved: isKnownDotCommand
  };
  const handler = (COMMANDS.has(c.command) && handlers[c.command]) ||
    (AI_COMMANDS.has(c.command) && aiHandlers[c.command]) ||
    (RP_MANAGE_COMMANDS.has(c.command) && rpHandlers[c.command]) ||
    (GAME_COMMANDS.has(c.command) && gameHandlers[c.command]) ||
    null;
  try {
    if (handler) {
      await handler(ctx, c);
      return true;
    }
    return await executeRp(ctx, c);
  } catch (e) {
    console.error(`❌ .${c.command} error:`, e?.description || e?.message || e);
    return true;
  }
}
