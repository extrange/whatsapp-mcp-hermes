import path from 'node:path';

const store = process.env.WA_ARCHIVE_STORE || '/store';

export const config = {
  store,
  authDir: path.join(store, 'auth'),
  dbPath: path.join(store, 'messages.db'),
  mediaDir: path.join(store, 'media'),
  auditPath: path.join(store, 'audit.log'),
  qrPngPath: path.join(store, 'qr.png'),
  port: parseInt(process.env.WA_ARCHIVE_PORT || '8787', 10),
  token: process.env.WA_ARCHIVE_TOKEN || '',
  deviceName: process.env.WA_ARCHIVE_DEVICE_NAME || 'Hermes Archive',
  pairPhone: process.env.WA_ARCHIVE_PAIR_PHONE || '',
  mediaMaxMb: parseFloat(process.env.WA_MEDIA_MAX_MB || '25'),
  watchdogSilenceHours: parseFloat(process.env.WA_WATCHDOG_SILENCE_HOURS || '48'),
  debugEvents: (process.env.WA_DEBUG_EVENTS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  // Diagnostic: pass a trace-level pino logger to Baileys (raw stanzas and
  // decrypted app-state sync actions). Verbose — do not leave on.
  baileysTrace: /^(1|true|yes)$/i.test(process.env.WA_BAILEYS_TRACE || ''),
  tz: process.env.TZ || 'Asia/Singapore',
};

export function validateConfig() {
  if (!config.token) {
    console.error('wa-archive: WA_ARCHIVE_TOKEN is required (set it in the environment)');
    process.exit(1);
  }
  if (config.mediaMaxMb <= 0) config.mediaMaxMb = 25;
}
