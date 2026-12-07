/**
 * Phase 11C.3 regression: persistMessage must return the conversation row the UPDATE produced, so the
 * SSE payload carries the newest last_message_at/preview, and an older message never regresses them.
 * DB-free: models are replaced with in-memory stubs that follow the SQL semantics of
 * ConversationModel.updateLastMessage (apply only when stored timestamp is null or older).
 * Synthetic data only. Run: node tests/phase11c3_persist_conversation_metadata.test.js
 */
process.env.LIVE_SPOOL_ENABLED = 'false';
const assert = require('assert');
const db = require('../src/config/db');
const MessageHandler = require('../src/services/whatsapp/MessageHandler');
const ConversationModel = require('../src/models/conversationModel');
const CustomerModel = require('../src/models/customerModel');
const MessageModel = require('../src/models/messageModel');
// This test validates the transactional path's conversation metadata against model stubs. The one-round-trip
// function (migration 011) is covered by phase14_persist_function; disable it here so the stubs are exercised.
MessageHandler._directFunctionAvailable = false;

const SP = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_ID = '33333333-3333-4333-8333-333333333333';
const CONV_ID = '44444444-4444-4444-8444-444444444444';
const T_2121 = '2026-12-05T21:21:00.000Z';
const T_2156 = '2026-12-05T21:56:00.000Z';
const T_2100 = '2026-12-05T21:00:00.000Z';
const REMOTE = '15550001111@s.whatsapp.net'; // synthetic

// In-memory conversation row with the same conditional-update semantics as the SQL
const row = { id: CONV_ID, salesperson_id: SP, customer_id: CUSTOMER_ID, last_message_at: T_2121, last_message_preview: 'earlier text' };
const copy = (r) => (r ? { ...r } : null);

db.getStatus = () => ({ connected: true });
CustomerModel.upsert = async () => ({ id: CUSTOMER_ID, salesperson_id: SP, whatsapp_id: REMOTE, display_name: 'Synthetic Customer' });
// findOrCreate returns the row as it is BEFORE any update in this persist (like ON CONFLICT ... RETURNING)
ConversationModel.findOrCreate = async () => copy(row);
ConversationModel.updateLastMessage = async (id, { lastMessageAt, lastMessagePreview }) => {
  if (id !== CONV_ID) return null;
  if (row.last_message_at && new Date(row.last_message_at) > new Date(lastMessageAt)) return null;
  row.last_message_at = lastMessageAt;
  row.last_message_preview = lastMessagePreview;
  return copy(row);
};
// Production path: one atomic statement returns the conversation (monotonic preview) and the message
MessageModel.insertWithConversation = async (client, data) => {
  const newer = !row.last_message_at || new Date(row.last_message_at) <= new Date(data.messageTimestamp);
  if (newer) {
    row.last_message_at = data.messageTimestamp;
    row.last_message_preview = data.preview;
  }
  return {
    conversation: copy(row),
    message: { id: `msg-${data.whatsappMessageId}`, conversation_id: CONV_ID, whatsapp_message_id: data.whatsappMessageId, direction: data.direction, message_text: data.messageText, message_timestamp: data.messageTimestamp },
  };
};
MessageModel.create = async (data) => ({
  id: `msg-${data.whatsappMessageId}`,
  conversation_id: data.conversationId,
  whatsapp_message_id: data.whatsappMessageId,
  direction: data.direction,
  message_text: data.messageText,
  message_timestamp: data.messageTimestamp,
});
MessageHandler._stageLiveMessage = () => ({ id: null, reason: 'disabled' });

function rawMessage(id, text, isoTs) {
  return {
    key: { id, remoteJid: REMOTE, fromMe: false },
    message: { conversation: text },
    messageTimestamp: Math.floor(new Date(isoTs).getTime() / 1000),
    pushName: 'Synthetic',
  };
}
const context = { salespersonId: SP, salespersonName: 'Synthetic Rep', salespersonPhone: '+15550000000', socket: null };

async function main() {
  // 1. Initial state: conversation at 21:21
  assert.strictEqual(row.last_message_at, T_2121);

  // 2. persistMessage returns the UPDATED conversation row (21:56 + new preview), not the pre-update read
  const normalized = MessageHandler.normalizeMessage(context, rawMessage('live-2156', 'NEW_LIVE_TEXT', T_2156));
  const persisted = await MessageHandler.persistMessage(context, normalized, rawMessage('live-2156', 'NEW_LIVE_TEXT', T_2156), { isLive: true });
  assert.ok(persisted && persisted.conversation, 'persistMessage returns a conversation');
  assert.strictEqual(new Date(persisted.conversation.last_message_at).toISOString(), T_2156, 'returned conversation has the new timestamp');
  assert.strictEqual(persisted.conversation.last_message_preview, 'NEW_LIVE_TEXT', 'returned conversation has the new preview');
  assert.strictEqual(row.last_message_at, T_2156, 'stored row advanced to 21:56');

  // 3. SSE payload from the live pipeline carries the new timestamp and preview
  const events = [];
  const bus = MessageHandler.getEventBus();
  const listener = (payload) => events.push(payload);
  bus.on('message:persisted', listener);
  await MessageHandler.handleMessagesUpsert({ ...context, correlationId: 'regression' }, {
    type: 'notify',
    messages: [rawMessage('live-2157', 'SECOND_LIVE_TEXT', '2026-12-05T21:57:00.000Z')],
  });
  bus.removeListener('message:persisted', listener);
  assert.strictEqual(events.length, 1, 'one SSE event published');
  const sseConv = events[0].data.conversation;
  assert.strictEqual(new Date(sseConv.last_message_at).toISOString(), '2026-12-05T21:57:00.000Z', 'SSE carries the new timestamp');
  assert.strictEqual(sseConv.last_message_preview, 'SECOND_LIVE_TEXT', 'SSE carries the new preview');

  // 4. Older message cannot regress the latest metadata (history append at 21:00)
  const olderEvents = [];
  bus.on('message:persisted', (p) => olderEvents.push(p));
  await MessageHandler.handleMessagesUpsert(
    { ...context, correlationId: 'regression-old' },
    { type: 'append', referenceNowMs: new Date('2026-12-05T22:00:00.000Z').getTime(), messages: [rawMessage('old-2100', 'OLD_TEXT', T_2100)] }
  );
  assert.strictEqual(row.last_message_at, '2026-12-05T21:57:00.000Z', 'stored timestamp not regressed by older message');
  assert.strictEqual(row.last_message_preview, 'SECOND_LIVE_TEXT', 'stored preview not regressed by older message');
  for (const p of olderEvents) {
    const c = p.data.conversation;
    assert.ok(new Date(c.last_message_at) >= new Date('2026-12-05T21:57:00.000Z'), 'older event does not carry an older timestamp');
  }

  console.log('phase11c3 persistMessage conversation metadata regression passed');
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('FAILED:', err.message);
    process.exit(1);
  });
