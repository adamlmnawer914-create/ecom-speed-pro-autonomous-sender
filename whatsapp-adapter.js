'use strict';

/**
 * WhatsApp Web QR adapter using @whiskeysockets/baileys.
 * Handles fresh QR generation, auto-cleaning logged-out sessions,
 * and automatic reconnect on DisconnectReason.restartRequired.
 */
const fs = require('fs');

class WhatsAppQRAdapter {
  constructor(authDir, onEvent) {
    this.authDir = authDir;
    this.onEvent = onEvent || (() => {});
    this.available = false;
    this.connected = false;
    this.connecting = false;
    this.qrDataUrl = null;
    this.lastError = null;
    this.sock = null;
    this.phone = null;
    this._manualDisconnect = false;

    this._checkAvailability();
  }

  _checkAvailability() {
    try {
      require.resolve('@whiskeysockets/baileys');
      this.available = true;
    } catch {
      this.available = false;
    }
  }

  _clearAuthDir() {
    try {
      if (fs.existsSync(this.authDir)) {
        fs.rmSync(this.authDir, { recursive: true, force: true });
      }
    } catch {
      // ignore cleanup errors
    }
  }

  getStatus() {
    return {
      available: this.available,
      connected: this.connected,
      connecting: this.connecting,
      qrDataUrl: this.qrDataUrl,
      phone: this.phone,
      lastError: this.lastError,
    };
  }

  async connect(options = {}) {
    this._checkAvailability();
    if (!this.available) {
      this.lastError =
        'مكتبة WhatsApp Web QR غير مثبّتة بعد. شغّل ملف تثبيت-ربط-QR.bat أولاً.';
      this.onEvent('qr_status', this.getStatus());
      throw new Error(this.lastError);
    }

    if (options.resetAuth) {
      this._clearAuthDir();
    }

    if (this.connected) return;
    if (this.connecting && !options.force) return;

    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // ignore
      }
      this.sock = null;
    }

    this._manualDisconnect = false;
    this.connecting = true;
    this.lastError = null;
    this.qrDataUrl = null;
    this.onEvent('qr_status', this.getStatus());

    try {
      const baileys = require('@whiskeysockets/baileys');
      const pino = require('pino');
      const QRCode = require('qrcode');

      fs.mkdirSync(this.authDir, { recursive: true });
      const { state, saveCreds } = await baileys.useMultiFileAuthState(this.authDir);
      let version;
      try {
        const latest = await baileys.fetchLatestBaileysVersion();
        version = latest.version;
      } catch {
        // fallback to Baileys default bundled version
        version = undefined;
      }

      const browserTuple =
        baileys.Browsers && typeof baileys.Browsers.windows === 'function'
          ? baileys.Browsers.windows('Desktop')
          : ['ECOM SPEED PRO', 'Chrome', '1.0.0'];

      const sock = baileys.default({
        ...(version ? { version } : {}),
        auth: state,
        printQRInTerminal: false,
        logger: pino({ level: 'silent' }),
        browser: browserTuple,
      });

      this.sock = sock;

      sock.ev.on('creds.update', saveCreds);

      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, { margin: 2, width: 280 });
          } catch {
            this.qrDataUrl = null;
          }
          this.connecting = true;
          this.connected = false;
          this.lastError = null;
          this.onEvent('qr_status', this.getStatus());
        }

        if (connection === 'open') {
          this.connected = true;
          this.connecting = false;
          this.qrDataUrl = null;
          this.lastError = null;
          const jid = sock.user && sock.user.id ? sock.user.id : '';
          this.phone = jid.split(':')[0] || jid.split('@')[0] || null;
          this.onEvent('qr_status', this.getStatus());
        }

        if (connection === 'close') {
          const statusCode =
            lastDisconnect &&
            lastDisconnect.error &&
            lastDisconnect.error.output &&
            lastDisconnect.error.output.statusCode;

          this.connected = false;
          this.connecting = false;
          this.qrDataUrl = null;

          if (this._manualDisconnect) {
            this.lastError = null;
            this.onEvent('qr_status', this.getStatus());
            return;
          }

          if (statusCode === baileys.DisconnectReason.restartRequired) {
            this.lastError = 'جاري إكمال الربط تلقائياً...';
            this.onEvent('qr_status', this.getStatus());
            setTimeout(() => {
              this.connect({ force: true }).catch(() => {});
            }, 800);
            return;
          }

          if (statusCode === baileys.DisconnectReason.loggedOut) {
            // Clear stale creds so the very next Connect click generates a fresh QR
            this._clearAuthDir();
            this.phone = null;
            this.lastError = 'تم مسح الجلسة القديمة. اضغط «اتصال / توليد QR» لمسح رمز جديد.';
          } else {
            this.lastError = `انقطع اتصال واتساب Web (رمز ${statusCode || 'unknown'}). اضغط «اتصال / توليد QR» للمحاولة.`;
          }
          this.onEvent('qr_status', this.getStatus());
        }
      });
    } catch (err) {
      this.connecting = false;
      this.connected = false;
      this.lastError = err.message || 'تعذر بدء اتصال WhatsApp Web';
      this.onEvent('qr_status', this.getStatus());
      throw err;
    }
  }

  async disconnect(clearAuth = false) {
    this._manualDisconnect = true;
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        // ignore close errors
      }
      this.sock = null;
    }
    if (clearAuth) {
      this._clearAuthDir();
    }
    this.connected = false;
    this.connecting = false;
    this.qrDataUrl = null;
    this.phone = null;
    this.lastError = null;
    this.onEvent('qr_status', this.getStatus());
  }

  async sendMessage(cleanDigits, text) {
    if (!this.available) {
      throw new Error('مكتبة WhatsApp Web QR غير مثبّتة.');
    }
    if (!this.connected || !this.sock) {
      throw new Error('جلسة WhatsApp Web غير متصلة. امسح QR أولاً.');
    }
    const jid = `${cleanDigits}@s.whatsapp.net`;
    const result = await this.sock.sendMessage(jid, { text });
    return {
      ok: true,
      messageId: result && result.key ? result.key.id : null,
    };
  }
}

module.exports = { WhatsAppQRAdapter };
