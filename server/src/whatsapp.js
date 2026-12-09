import { Boom } from '@hapi/boom';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import pino from 'pino';
import QRCode from 'qrcode';
import { DATA_DIR } from './config.js';

// Baileys is CommonJS; importing it via a plain ESM default/named import is
// unreliable across versions (named exports sometimes end up undefined after
// interop). Loading it through createRequire sidesteps that entirely.
const require = createRequire(import.meta.url);
const baileysPkg = require('@whiskeysockets/baileys');
const makeWASocket = baileysPkg.default || baileysPkg.makeWASocket || baileysPkg;
const { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } = baileysPkg;

const AUTH_DIR = path.join(DATA_DIR, 'sessions');

const logger = pino({ level: 'silent' });

/**
 * Wipes the local auth session so the next start() can't get stuck retrying
 * with credentials WhatsApp has already invalidated (which produces an
 * infinite loggedOut close-loop with no QR ever shown again).
 */
function clearSession() {
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    fs.mkdirSync(AUTH_DIR, { recursive: true });
    console.log('[WA] Sesi lokal dibersihkan — siap membuat QR baru.');
  } catch (err) {
    console.error('[WA] Gagal membersihkan sesi lokal:', err.message);
  }
}

class WhatsAppManager {
  constructor(io) {
    this.io = io;
    this.sock = null;
    this.status = 'disconnected'; // disconnected | connecting | qr | connected
    this.qrDataUrl = null;
    // Incremented on every start()/reset so events from an old, discarded
    // socket can't trigger reconnects or overwrite the status of the new one.
    this.gen = 0;
    this.watchdog = null;
  }

  /**
   * Discards the current socket AND the saved credentials, then starts fresh
   * so a new QR is generated. Used when a session is stuck (e.g. stale
   * credentials left on the volume make Baileys hang on "connecting").
   */
  async resetSession() {
    console.log('[WA] Reset sesi diminta — membuang socket & kredensial lama.');
    this.gen++;
    clearTimeout(this.watchdog);
    try { this.sock?.end(undefined); } catch (e) { /* ignore */ }
    this.sock = null;
    clearSession();
    this.status = 'disconnected';
    this.qrDataUrl = null;
    this.io.emit('wa:status', { status: this.status });
    await this.start();
  }

  async start() {
    const myGen = ++this.gen;
    console.log('[WA] Memulai koneksi ke WhatsApp...');

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

    // Pinning the protocol version avoids silent handshake failures when
    // Baileys' bundled default version drifts out of sync with WhatsApp's
    // current multi-device protocol.
    let version;
    try {
      const v = await fetchLatestBaileysVersion();
      version = v.version;
      console.log(`[WA] Menggunakan versi Baileys protokol: ${version.join('.')} (terbaru: ${v.isLatest})`);
    } catch (err) {
      console.warn('[WA] Gagal mengambil versi terbaru, memakai default bawaan library:', err.message);
    }

    this.sock = makeWASocket({
      auth: state,
      logger,
      version,
      printQRInTerminal: false,
      browser: ['WA Bulk Blast', 'Chrome', '1.0'],
    });

    this.sock.ev.on('creds.update', saveCreds);

    clearTimeout(this.watchdog);
    this.watchdog = setTimeout(() => {
      if (myGen === this.gen && this.status !== 'connected' && this.status !== 'qr') {
        console.warn(
          `[WA] ⚠️ Sudah 45 detik status masih "${this.status}" tanpa QR/koneksi. ` +
          'Kemungkinan kredensial lama di volume rusak — gunakan tombol "Reset sesi" di UI.'
        );
      }
    }, 45000);

    this.sock.ev.on('connection.update', async (update) => {
      if (myGen !== this.gen) return; // stale socket, ignore
      const { connection, lastDisconnect, qr } = update;

      if (connection) {
        console.log(`[WA] connection.update -> ${connection}`);
      }

      if (qr) {
        console.log('[WA] QR baru diterima, menunggu di-scan.');
        this.status = 'qr';
        this.qrDataUrl = await QRCode.toDataURL(qr);
        this.io.emit('wa:status', { status: this.status, qr: this.qrDataUrl });
      }

      if (connection === 'connecting') {
        this.status = 'connecting';
        this.io.emit('wa:status', { status: this.status });
      }

      if (connection === 'open') {
        console.log('[WA] Terhubung sebagai', this.sock.user?.id);
        this.status = 'connected';
        this.qrDataUrl = null;
        this.io.emit('wa:status', { status: this.status, phone: this.sock.user?.id });
      }

      if (connection === 'close') {
        const errPayload = lastDisconnect?.error;
        const statusCode = new Boom(errPayload)?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        const shouldReconnect = !loggedOut;
        console.error(
          `[WA] Koneksi tertutup. statusCode=${statusCode} pesan="${errPayload?.message || 'tidak diketahui'}" loggedOut=${loggedOut}`
        );
        this.status = 'disconnected';
        this.qrDataUrl = null;
        this.io.emit('wa:status', {
          status: this.status,
          willReconnect: true,
          error: errPayload?.message || null,
        });

        if (loggedOut) {
          // Session invalidated (manual logout, or unlinked from the phone).
          // Stale credentials must be wiped or the next attempt just gets
          // rejected again in a silent loop with no QR ever surfacing.
          console.log('[WA] Sesi logged out — membersihkan kredensial lama dan membuat QR baru...');
          clearSession();
          setTimeout(() => { if (myGen === this.gen) this.start(); }, 1000);
        } else if (shouldReconnect) {
          console.log('[WA] Mencoba menyambung ulang dalam 3 detik...');
          setTimeout(() => { if (myGen === this.gen) this.start(); }, 3000);
        }
      }
    });
  }

  async logout() {
    if (this.sock) {
      try {
        // Tells WhatsApp to invalidate this session. This also fires our
        // connection.update('close', loggedOut) handler above, which does
        // the actual session cleanup + restart — so we don't duplicate it here.
        await this.sock.logout();
        return;
      } catch (err) {
        console.error('[WA] sock.logout() gagal, membersihkan sesi secara manual:', err.message);
      }
    }
    // No active socket, or logout() itself failed — clean up directly so we
    // don't leave stale credentials behind for the next start().
    clearSession();
    this.status = 'disconnected';
    this.qrDataUrl = null;
    this.io.emit('wa:status', { status: this.status });
    this.start().catch((err) => console.error('[WA] Gagal memulai ulang setelah logout:', err));
  }

  getStatus() {
    return {
      status: this.status,
      qr: this.qrDataUrl,
      phone: this.status === 'connected' ? this.sock?.user?.id : undefined,
    };
  }

  /**
   * Checks whether a number is on WhatsApp. If the check itself fails (e.g. the
   * "bad-request" the usync query sometimes returns), we don't fail the
   * message: we send directly and let the send call decide.
   * Returns { jid } to send to, or { notRegistered: true }.
   */
  async resolveJid(jid) {
    try {
      const res = await this.sock.onWhatsApp(jid);
      if (Array.isArray(res)) {
        const hit = res.find((r) => r?.exists);
        return hit ? { jid: hit.jid } : { notRegistered: true };
      }
    } catch (err) {
      console.warn(`[WA] Cek nomor ${jid} gagal (${err?.message}); mencoba kirim langsung.`);
    }
    return { jid };
  }

  describeError(err, fallback) {
    const code = err?.output?.statusCode;
    const msg = err?.message || fallback;
    return code ? `${msg} (kode ${code})` : msg;
  }

  /**
   * Sends one message (text, or image + caption). Returns { success, error }.
   */
  async _send(jid, content, fallbackError) {
    if (this.status !== 'connected' || !this.sock) {
      return { success: false, error: 'WhatsApp belum terhubung' };
    }
    try {
      const target = await this.resolveJid(jid);
      if (target.notRegistered) {
        return { success: false, error: 'Nomor tidak terdaftar di WhatsApp' };
      }
      await this.sock.sendMessage(target.jid, content);
      return { success: true, error: null };
    } catch (err) {
      console.error(`[WA] Gagal kirim ke ${jid}:`, err);
      return { success: false, error: this.describeError(err, fallbackError) };
    }
  }

  sendText(jid, text) {
    return this._send(jid, { text }, 'Gagal mengirim pesan');
  }

  // `imageBuffer` must be a Buffer of the image file contents.
  sendImage(jid, imageBuffer, caption) {
    return this._send(jid, { image: imageBuffer, caption: caption || '' }, 'Gagal mengirim gambar');
  }
}

let instance = null;

export function initWhatsApp(io) {
  instance = new WhatsAppManager(io);
  instance.start().catch((err) => {
    console.error('[WA] Gagal memulai koneksi WhatsApp (fatal, tidak akan retry otomatis):', err);
    instance.status = 'disconnected';
    io.emit('wa:status', { status: 'disconnected', error: err.message });
  });
  return instance;
}

export function getWhatsApp() {
  return instance;
}