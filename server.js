'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WhatsAppQRAdapter } = require('./whatsapp-adapter');

const PORT = Number(process.env.PORT) || 3456;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const AUTH_DIR = path.join(DATA_DIR, 'wa-auth');
const STATE_FILE = path.join(DATA_DIR, 'campaign.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function nowTime() {
  return new Date().toLocaleTimeString('ar-MA', { hour12: false });
}

function defaultState() {
  return {
    campaignName: 'الحملة الحالية',
    messageTemplate:
      '{مرحباً|أهلاً} {name}، نشاركك عرضنا الجديد من ECOM SPEED PRO. هل ترغب في معرفة التفاصيل؟',
    mode: 'mock', // 'mock' | 'wame' | 'qr'
    settings: {
      minDelaySec: 2,
      maxDelaySec: 5,
      dailyLimit: 50,
      maxConsecutiveErrors: 3,
      defaultCountryCode: '212',
      mockFailRatePct: 8,
    },
    dailyStats: {
      date: todayKey(),
      sent: 0,
    },
    status: 'ready', // 'ready' | 'running' | 'paused' | 'completed' | 'error'
    statusReason: '',
    activeIndex: -1,
    nextSendAt: null,
    consecutiveErrors: 0,
    recipients: [
      { id: 'r1', label: 'المستلم 01', name: 'ياسين', phone: '212600000001', status: 'pending', attempts: 0, lastError: '', sentAt: '', resolvedMessage: '' },
      { id: 'r2', label: 'المستلم 02', name: 'سلمى', phone: '212600000002', status: 'pending', attempts: 0, lastError: '', sentAt: '', resolvedMessage: '' },
      { id: 'r3', label: 'المستلم 03', name: 'أمين', phone: '212600000003', status: 'pending', attempts: 0, lastError: '', sentAt: '', resolvedMessage: '' },
      { id: 'r4', label: 'المستلم 04', name: 'ندى', phone: '212600000004', status: 'pending', attempts: 0, lastError: '', sentAt: '', resolvedMessage: '' },
    ],
    logs: [
      {
        id: crypto.randomUUID(),
        time: nowTime(),
        level: 'info',
        text: 'تم تهيئة النظام المحلي (0 درهم) — جاهز لبدء الحملة.',
      },
    ],
  };
}

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      const base = defaultState();
      const merged = {
        ...base,
        ...parsed,
        settings: { ...base.settings, ...(parsed.settings || {}) },
        dailyStats: { ...base.dailyStats, ...(parsed.dailyStats || {}) },
      };
      if (merged.dailyStats.date !== todayKey()) {
        merged.dailyStats = { date: todayKey(), sent: 0 };
      }
      // Recover safely if process closed mid-send
      if (merged.status === 'running') {
        merged.status = 'paused';
        merged.statusReason = 'تم إيقاف الحملة مؤقتاً بعد إعادة تشغيل البرنامج. اضغط «استئناف» للمتابعة.';
        merged.nextSendAt = null;
      }
      for (const r of merged.recipients) {
        if (r.status === 'sending') r.status = 'pending';
      }
      return merged;
    }
  } catch (err) {
    console.error('Failed to load state, using defaults:', err.message);
  }
  return defaultState();
}

let state = loadState();

function saveState() {
  try {
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, STATE_FILE);
  } catch (err) {
    console.error('Failed to save state:', err.message);
  }
}

function pushLog(level, text) {
  state.logs.unshift({
    id: crypto.randomUUID(),
    time: nowTime(),
    level, // 'info' | 'success' | 'error' | 'warn'
    text,
  });
  if (state.logs.length > 150) state.logs.length = 150;
}

function resolveSpintax(template, seed = 0) {
  let idx = 0;
  return String(template || '').replace(/\{([^{}|]+(?:\|[^{}|]+)+)\}/g, (_, group) => {
    const options = group.split('|').map((s) => s.trim()).filter(Boolean);
    if (!options.length) return '';
    idx += 1;
    const pick = Math.abs(seed + idx + Math.floor(Math.random() * options.length)) % options.length;
    return options[pick];
  });
}

function buildMessage(template, recipient, index) {
  let msg = resolveSpintax(template, index + 1);
  const name = (recipient.name || '').trim() || 'صديقنا';
  msg = msg.replace(/\{name\}|\{الاسم\}/gi, name);
  msg = msg.replace(/\{phone\}|\{الرقم\}/gi, recipient.phone);
  return msg.trim();
}

function sanitizePhone(raw, defaultCountryCode = '212') {
  if (!raw) return '';
  let digits = String(raw).replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length >= 9 && digits.length <= 11) {
    digits = `${defaultCountryCode}${digits.slice(1)}`;
  }
  digits = digits.replace(/\D/g, '');
  if (digits.length < 8 || digits.length > 15) return '';
  return digits;
}

function parseRecipientsInput(text, defaultCountryCode) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const seen = new Set();
  const parsed = [];

  for (const line of lines) {
    // Support: "phone, name" | "name, phone" | "phone;name" | "phone"
    const parts = line.split(/[,\t;]/).map((p) => p.trim()).filter(Boolean);
    let rawPhone = '';
    let name = '';

    if (parts.length === 1) {
      rawPhone = parts[0];
    } else if (parts.length >= 2) {
      const p0Digits = parts[0].replace(/\D/g, '').length;
      const p1Digits = parts[1].replace(/\D/g, '').length;
      if (p0Digits >= p1Digits) {
        rawPhone = parts[0];
        name = parts[1];
      } else {
        rawPhone = parts[1];
        name = parts[0];
      }
    }

    const phone = sanitizePhone(rawPhone, defaultCountryCode);
    if (!phone || seen.has(phone)) continue;
    seen.add(phone);

    const num = String(parsed.length + 1).padStart(2, '0');
    parsed.push({
      id: crypto.randomUUID(),
      label: `المستلم ${num}`,
      name,
      phone,
      status: 'pending',
      attempts: 0,
      lastError: '',
      sentAt: '',
      resolvedMessage: '',
    });
  }

  return parsed;
}

function computeSummary() {
  const total = state.recipients.length;
  let pending = 0;
  let sending = 0;
  let sent = 0;
  let failed = 0;
  for (const r of state.recipients) {
    if (r.status === 'pending') pending += 1;
    else if (r.status === 'sending') sending += 1;
    else if (r.status === 'sent') sent += 1;
    else if (r.status === 'failed') failed += 1;
  }
  const processed = sent + failed;
  const pct = total > 0 ? Math.round((processed / total) * 100) : 0;
  return { total, pending, sending, sent, failed, processed, pct };
}

// ---------------------------------------------------------------------------
// SSE Broadcasting
// ---------------------------------------------------------------------------

const sseClients = new Set();

function snapshotPayload() {
  if (state.dailyStats.date !== todayKey()) {
    state.dailyStats = { date: todayKey(), sent: 0 };
  }
  return {
    ...state,
    summary: computeSummary(),
    qr: waAdapter.getStatus(),
  };
}

function broadcast(eventName = 'state', payload = null) {
  const data = JSON.stringify(payload || snapshotPayload());
  for (const res of sseClients) {
    try {
      res.write(`event: ${eventName}\ndata: ${data}\n\n`);
    } catch {
      sseClients.delete(res);
    }
  }
}

const waAdapter = new WhatsAppQRAdapter(AUTH_DIR, () => {
  broadcast('state');
});

// ---------------------------------------------------------------------------
// Autonomous Background Queue Engine
// ---------------------------------------------------------------------------

let loopTimer = null;
let isTicking = false;

function clearLoopTimer() {
  if (loopTimer) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }
  state.nextSendAt = null;
}

function scheduleNext(delayMs) {
  clearLoopTimer();
  state.nextSendAt = Date.now() + delayMs;
  broadcast('state');
  loopTimer = setTimeout(processQueueTick, delayMs);
}

function randomDelayMs() {
  const min = Math.max(0.5, Number(state.settings.minDelaySec) || 1);
  const max = Math.max(min, Number(state.settings.maxDelaySec) || min);
  const sec = min + Math.random() * (max - min);
  return Math.round(sec * 1000);
}

function pauseCampaign(reason, level = 'warn', targetStatus = 'paused') {
  clearLoopTimer();
  state.status = targetStatus;
  state.statusReason = reason;
  state.activeIndex = -1;
  pushLog(level, reason);
  saveState();
  broadcast('state');
}

async function processQueueTick() {
  if (isTicking) return;
  if (state.status !== 'running') return;

  isTicking = true;
  try {
    if (state.dailyStats.date !== todayKey()) {
      state.dailyStats = { date: todayKey(), sent: 0 };
    }

    const dailyLimit = Number(state.settings.dailyLimit) || 50;
    if (state.mode !== 'wame' && state.dailyStats.sent >= dailyLimit) {
      pauseCampaign(
        `تم بلوغ الحد اليومي (${dailyLimit} رسالة). توقفت الحملة تلقائياً لحماية الرقم.`,
        'warn',
        'paused'
      );
      return;
    }

    const nextIdx = state.recipients.findIndex((r) => r.status === 'pending');
    if (nextIdx === -1) {
      clearLoopTimer();
      state.status = 'completed';
      state.statusReason = 'تمت معالجة جميع المستلمين في قائمة الانتظار.';
      state.activeIndex = -1;
      pushLog('success', 'اكتملت الحملة بنجاح.');
      saveState();
      broadcast('state');
      return;
    }

    const recipient = state.recipients[nextIdx];
    state.activeIndex = nextIdx;
    recipient.status = 'sending';
    recipient.attempts += 1;
    recipient.lastError = '';
    recipient.resolvedMessage = buildMessage(state.messageTemplate, recipient, nextIdx);
    saveState();
    broadcast('state');

    if (state.mode === 'wame') {
      // Semi-auto safe mode: mark ready and wait for user click on wa.me link
      recipient.status = 'pending';
      pauseCampaign(
        `وضع wa.me جاهز: اضغط زر الإرسال بجانب «${recipient.label}» ثم اضغط «تم الإرسال».`,
        'info',
        'paused'
      );
      return;
    }

    let ok = false;
    let errMsg = '';

    if (state.mode === 'mock') {
      // Simulate brief network latency (600–1200ms)
      await new Promise((r) => setTimeout(r, 600 + Math.floor(Math.random() * 600)));
      if (state.status !== 'running') {
        recipient.status = 'pending';
        saveState();
        broadcast('state');
        return;
      }
      const failPct = Math.min(50, Math.max(0, Number(state.settings.mockFailRatePct) || 0));
      if (Math.random() * 100 < failPct) {
        ok = false;
        errMsg = 'محاكاة: تعذر الوصول مؤقتاً إلى المستلم.';
      } else {
        ok = true;
      }
    } else if (state.mode === 'qr') {
      try {
        await waAdapter.sendMessage(recipient.phone, recipient.resolvedMessage);
        ok = true;
      } catch (err) {
        ok = false;
        errMsg = err.message || 'فشل الإرسال عبر WhatsApp Web.';
      }
    }

    if (ok) {
      recipient.status = 'sent';
      recipient.sentAt = nowTime();
      recipient.lastError = '';
      state.dailyStats.sent += 1;
      state.consecutiveErrors = 0;
      pushLog('success', `تم إرسال الرسالة إلى ${recipient.label} (${recipient.phone}).`);
    } else {
      recipient.status = 'failed';
      recipient.lastError = errMsg;
      state.consecutiveErrors += 1;
      pushLog('error', `فشل الإرسال إلى ${recipient.label} (${recipient.phone}): ${errMsg}`);

      const maxErr = Math.max(1, Number(state.settings.maxConsecutiveErrors) || 3);
      if (state.consecutiveErrors >= maxErr) {
        pauseCampaign(
          `توقف تلقائي بعد ${state.consecutiveErrors} أخطاء متتالية لحماية الرقم والحساب.`,
          'error',
          'error'
        );
        return;
      }
    }

    state.activeIndex = -1;
    saveState();

    // Check if there are more pending recipients
    const hasMore = state.recipients.some((r) => r.status === 'pending');
    if (!hasMore) {
      clearLoopTimer();
      state.status = 'completed';
      state.statusReason = 'تمت معالجة جميع المستلمين في قائمة الانتظار.';
      pushLog('success', 'اكتملت الحملة بالكامل.');
      saveState();
      broadcast('state');
      return;
    }

    if (state.status === 'running') {
      const waitMs = randomDelayMs();
      pushLog('info', `فاصل زمني عشوائي قبل المستلم التالي: ${(waitMs / 1000).toFixed(1)} ثانية.`);
      saveState();
      scheduleNext(waitMs);
    } else {
      broadcast('state');
    }
  } finally {
    isTicking = false;
  }
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ttf': 'font/ttf',
  '.woff2': 'font/woff2',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function escapeCsv(val) {
  const s = String(val == null ? '' : val);
  if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsedUrl.pathname;

  // SSE stream
  if (req.method === 'GET' && pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    res.write(`event: state\ndata: ${JSON.stringify(snapshotPayload())}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // API routes
  if (pathname.startsWith('/api/')) {
    try {
      if (req.method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, snapshotPayload());
      }

      if (req.method === 'POST' && pathname === '/api/campaign') {
        const body = await readBody(req);
        if (typeof body.campaignName === 'string') state.campaignName = body.campaignName.trim() || 'الحملة الحالية';
        if (typeof body.messageTemplate === 'string') state.messageTemplate = body.messageTemplate;
        if (['mock', 'wame', 'qr'].includes(body.mode)) state.mode = body.mode;

        if (body.settings && typeof body.settings === 'object') {
          const s = body.settings;
          if (s.minDelaySec !== undefined) state.settings.minDelaySec = Math.max(0.5, Number(s.minDelaySec) || 1);
          if (s.maxDelaySec !== undefined) {
            state.settings.maxDelaySec = Math.max(state.settings.minDelaySec, Number(s.maxDelaySec) || state.settings.minDelaySec);
          }
          if (s.dailyLimit !== undefined) state.settings.dailyLimit = Math.max(1, Number(s.dailyLimit) || 50);
          if (s.maxConsecutiveErrors !== undefined) {
            state.settings.maxConsecutiveErrors = Math.max(1, Number(s.maxConsecutiveErrors) || 3);
          }
          if (typeof s.defaultCountryCode === 'string') {
            state.settings.defaultCountryCode = s.defaultCountryCode.replace(/\D/g, '') || '212';
          }
          if (s.mockFailRatePct !== undefined) {
            state.settings.mockFailRatePct = Math.min(50, Math.max(0, Number(s.mockFailRatePct) || 0));
          }
        }

        if (typeof body.recipientsText === 'string') {
          const parsed = parseRecipientsInput(body.recipientsText, state.settings.defaultCountryCode);
          if (parsed.length === 0) {
            return sendJson(res, 400, { error: 'لم يتم العثور على أرقام صالحة.' });
          }
          clearLoopTimer();
          state.recipients = parsed;
          state.status = 'ready';
          state.statusReason = '';
          state.activeIndex = -1;
          state.consecutiveErrors = 0;
          pushLog('info', `تم تحميل ${parsed.length} مستلم في قائمة الانتظار.`);
        }

        saveState();
        broadcast('state');
        return sendJson(res, 200, snapshotPayload());
      }

      if (req.method === 'POST' && pathname === '/api/start') {
        if (!state.messageTemplate.trim()) {
          return sendJson(res, 400, { error: 'يرجى كتابة الرسالة قبل بدء الحملة.' });
        }
        if (!state.recipients.some((r) => r.status === 'pending')) {
          return sendJson(res, 400, { error: 'لا يوجد مستلمون بانتظار الإرسال.' });
        }
        if (state.mode === 'qr' && !waAdapter.getStatus().connected) {
          return sendJson(res, 400, { error: 'وضع WhatsApp Web QR يحتاج مسح رمز QR والاتصال أولاً.' });
        }
        state.status = 'running';
        state.statusReason = '';
        state.consecutiveErrors = 0;
        pushLog('info', `بدأت الحملة في الوضع: ${state.mode === 'mock' ? 'المحاكاة الآمنة' : state.mode === 'wame' ? 'روابط wa.me' : 'WhatsApp Web QR'}.`);
        saveState();
        scheduleNext(300);
        return sendJson(res, 200, snapshotPayload());
      }

      if (req.method === 'POST' && pathname === '/api/pause') {
        if (state.status === 'running') {
          pauseCampaign('تم إيقاف الحملة مؤقتاً بواسطة المستخدم.', 'warn', 'paused');
        }
        return sendJson(res, 200, snapshotPayload());
      }

      if (req.method === 'POST' && pathname === '/api/reset') {
        clearLoopTimer();
        for (const r of state.recipients) {
          r.status = 'pending';
          r.attempts = 0;
          r.lastError = '';
          r.sentAt = '';
          r.resolvedMessage = '';
        }
        state.status = 'ready';
        state.statusReason = '';
        state.activeIndex = -1;
        state.consecutiveErrors = 0;
        pushLog('info', 'تمت إعادة تعيين حالات المستلمين إلى «بانتظار الإرسال».');
        saveState();
        broadcast('state');
        return sendJson(res, 200, snapshotPayload());
      }

      if (req.method === 'POST' && pathname === '/api/retry-failed') {
        let count = 0;
        for (const r of state.recipients) {
          if (r.status === 'failed') {
            r.status = 'pending';
            r.lastError = '';
            count += 1;
          }
        }
        if (count > 0) {
          state.status = 'paused';
          state.statusReason = `تمت إعادة ${count} رسالة فاشلة إلى قائمة الانتظار.`;
          state.consecutiveErrors = 0;
          pushLog('info', state.statusReason);
          saveState();
          broadcast('state');
        }
        return sendJson(res, 200, snapshotPayload());
      }

      if (req.method === 'POST' && pathname.startsWith('/api/recipient/')) {
        const parts = pathname.split('/').filter(Boolean); // ['api','recipient',id,'mark']
        const recId = parts[2];
        const body = await readBody(req);
        const idx = state.recipients.findIndex((r) => r.id === recId);
        if (idx === -1) return sendJson(res, 404, { error: 'المستلم غير موجود.' });
        const r = state.recipients[idx];
        if (body.status === 'sent') {
          r.status = 'sent';
          r.sentAt = nowTime();
          r.lastError = '';
          if (!r.resolvedMessage) r.resolvedMessage = buildMessage(state.messageTemplate, r, idx);
          state.dailyStats.sent += 1;
          pushLog('success', `تم تأكيد إرسال ${r.label} (${r.phone}) يدوياً عبر wa.me.`);
        } else if (body.status === 'failed') {
          r.status = 'failed';
          r.lastError = body.error || 'تم التعليم كفاشل يدوياً.';
          pushLog('error', `تعليم ${r.label} (${r.phone}) كفاشل.`);
        } else if (body.status === 'pending') {
          r.status = 'pending';
          r.lastError = '';
          r.sentAt = '';
        }
        if (!state.recipients.some((x) => x.status === 'pending') && state.status !== 'running') {
          state.status = 'completed';
          state.statusReason = 'تمت معالجة جميع المستلمين.';
        }
        saveState();
        broadcast('state');
        return sendJson(res, 200, snapshotPayload());
      }

      if (req.method === 'GET' && pathname === '/api/export') {
        const header = ['Label', 'Name', 'Phone', 'Status', 'Attempts', 'SentAt', 'Error', 'Message'].join(',');
        const rows = state.recipients.map((r) =>
          [r.label, r.name, r.phone, r.status, r.attempts, r.sentAt, r.lastError, r.resolvedMessage]
            .map(escapeCsv)
            .join(',')
        );
        const csv = '\uFEFF' + [header, ...rows].join('\r\n');
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="ecom-speed-pro-report.csv"',
        });
        res.end(csv);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/qr/connect') {
        try {
          await waAdapter.connect({ force: true });
          return sendJson(res, 200, { qr: waAdapter.getStatus() });
        } catch (err) {
          return sendJson(res, 400, { error: err.message, qr: waAdapter.getStatus() });
        }
      }

      if (req.method === 'POST' && pathname === '/api/qr/disconnect') {
        await waAdapter.disconnect(true);
        return sendJson(res, 200, { qr: waAdapter.getStatus() });
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Server error' });
    }
  }

  // Static files
  let safePath = path.normalize(pathname === '/' ? '/index.html' : pathname).replace(/^(\.\.[/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safePath);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(content);
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.log('');
    console.log('======================================================');
    console.log(`  ECOM SPEED PRO is already running on http://localhost:${PORT}`);
    console.log('  Open that URL in your browser.');
    console.log('======================================================');
    console.log('');
    process.exit(0);
  }
  console.error('Server error:', err.message);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('');
  console.log('======================================================');
  console.log('  ECOM SPEED PRO – AUTONOMOUS SENDER (0 DH Local)');
  console.log(`  Dashboard: http://localhost:${PORT}`);
  console.log('======================================================');
  console.log('');
});
