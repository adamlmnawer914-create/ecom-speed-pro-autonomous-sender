'use strict';

const STATUS_LABELS = {
  ready: 'جاهز',
  running: 'يعمل في الخلفية',
  paused: 'متوقف مؤقتاً',
  completed: 'مكتمل',
  error: 'توقف بسبب خطأ',
};

const REC_STATUS_LABELS = {
  pending: 'بانتظار الإرسال',
  sending: 'قيد الإرسال...',
  sent: 'تم الإرسال',
  failed: 'فشل',
};

const MODE_LABELS = {
  mock: 'وضع المحاكاة (Mock)',
  wame: 'روابط wa.me (0 درهم)',
  qr: 'WhatsApp Web QR',
};

let currentState = null;
let activeFilter = 'all';
let formHydrated = false;
let countdownTimer = null;
let cloudMode = false;
let cloudLoopTimer = null;
const CLOUD_STORAGE_KEY = 'ecom_speed_pro_state_v1';

// Elements
const el = (id) => document.getElementById(id);

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function nowTime() {
  return new Date().toLocaleTimeString('ar-MA', { hour12: false });
}

function defaultCloudState() {
  return {
    campaignName: 'الحملة الحالية',
    messageTemplate:
      '{مرحباً|أهلاً} {name}، نشاركك عرضنا الجديد من ECOM SPEED PRO. هل ترغب في معرفة التفاصيل؟',
    mode: 'mock',
    settings: {
      minDelaySec: 2,
      maxDelaySec: 5,
      dailyLimit: 50,
      maxConsecutiveErrors: 3,
      defaultCountryCode: '212',
      mockFailRatePct: 8,
    },
    dailyStats: { date: todayKey(), sent: 0 },
    status: 'ready',
    statusReason: 'تعمل النسخة السحابية (Vercel): وضع المحاكاة وروابط wa.me يعملان مباشرة من المتصفح، ويُحفظ التقدم محلياً في جهازك.',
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
        id: 'init-cloud',
        time: nowTime(),
        level: 'info',
        text: 'تم تشغيل النسخة السحابية (0 درهم) — جاهز للاستخدام عبر المتصفح.',
      },
    ],
    qr: {
      available: false,
      connected: false,
      connecting: false,
      qrDataUrl: null,
      phone: null,
      lastError: 'وضع QR التلقائي يحتاج تشغيل الأداة محلياً عبر تشغيل-الأداة.bat لأن Vercel لا يدعم جلسات واتساب الدائمة.',
    },
  };
}

function loadCloudState() {
  try {
    const raw = localStorage.getItem(CLOUD_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const base = defaultCloudState();
      const merged = {
        ...base,
        ...parsed,
        settings: { ...base.settings, ...(parsed.settings || {}) },
        dailyStats: { ...base.dailyStats, ...(parsed.dailyStats || {}) },
        qr: base.qr,
      };
      if (merged.dailyStats.date !== todayKey()) merged.dailyStats = { date: todayKey(), sent: 0 };
      if (merged.status === 'running') merged.status = 'paused';
      merged.recipients.forEach((r) => {
        if (r.status === 'sending') r.status = 'pending';
      });
      return merged;
    }
  } catch {
    // ignore storage errors
  }
  return defaultCloudState();
}

function computeCloudSummary(s) {
  const total = s.recipients.length;
  let pending = 0;
  let sending = 0;
  let sent = 0;
  let failed = 0;
  for (const r of s.recipients) {
    if (r.status === 'pending') pending += 1;
    else if (r.status === 'sending') sending += 1;
    else if (r.status === 'sent') sent += 1;
    else if (r.status === 'failed') failed += 1;
  }
  const processed = sent + failed;
  const pct = total > 0 ? Math.round((processed / total) * 100) : 0;
  return { total, pending, sending, sent, failed, processed, pct };
}

function saveCloudState(s) {
  s.summary = computeCloudSummary(s);
  try {
    localStorage.setItem(CLOUD_STORAGE_KEY, JSON.stringify(s));
  } catch {
    // ignore storage quota errors
  }
  return s;
}

function pushCloudLog(s, level, text) {
  s.logs.unshift({ id: `${Date.now()}-${Math.random()}`, time: nowTime(), level, text });
  if (s.logs.length > 150) s.logs.length = 150;
}

function sanitizePhoneClient(raw, cc = '212') {
  if (!raw) return '';
  let d = String(raw).replace(/[^\d+]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0') && d.length >= 9 && d.length <= 11) d = `${cc}${d.slice(1)}`;
  d = d.replace(/\D/g, '');
  return d.length >= 8 && d.length <= 15 ? d : '';
}

function parseRecipientsClient(text, cc = '212') {
  const seen = new Set();
  const out = [];
  String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .forEach((line) => {
      const parts = line.split(/[,\t;]/).map((p) => p.trim()).filter(Boolean);
      let rawPhone = parts[0] || '';
      let name = '';
      if (parts.length >= 2) {
        if (parts[0].replace(/\D/g, '').length >= parts[1].replace(/\D/g, '').length) {
          rawPhone = parts[0];
          name = parts[1];
        } else {
          rawPhone = parts[1];
          name = parts[0];
        }
      }
      const phone = sanitizePhoneClient(rawPhone, cc);
      if (!phone || seen.has(phone)) return;
      seen.add(phone);
      out.push({
        id: `c-${out.length + 1}-${Date.now()}`,
        label: `المستلم ${String(out.length + 1).padStart(2, '0')}`,
        name,
        phone,
        status: 'pending',
        attempts: 0,
        lastError: '',
        sentAt: '',
        resolvedMessage: '',
      });
    });
  return out;
}

function resolveMessageClient(template, r, index = 0) {
  let msg = String(template || '').replace(/\{([^{}|]+(?:\|[^{}|]+)+)\}/g, (_, grp) => {
    const opts = grp.split('|').map((x) => x.trim()).filter(Boolean);
    return opts[(index + Math.floor(Math.random() * opts.length)) % opts.length] || '';
  });
  msg = msg.replace(/\{name\}|\{الاسم\}/gi, (r.name || '').trim() || 'صديقنا');
  msg = msg.replace(/\{phone\}|\{الرقم\}/gi, r.phone);
  return msg.trim();
}

function stopCloudLoop() {
  if (cloudLoopTimer) {
    clearTimeout(cloudLoopTimer);
    cloudLoopTimer = null;
  }
  if (currentState) currentState.nextSendAt = null;
}

function runCloudTick() {
  const s = currentState;
  if (!s || s.status !== 'running') return;
  const idx = s.recipients.findIndex((r) => r.status === 'pending');
  if (idx === -1) {
    stopCloudLoop();
    s.status = 'completed';
    s.statusReason = 'تمت معالجة جميع المستلمين في قائمة الانتظار.';
    s.activeIndex = -1;
    pushCloudLog(s, 'success', 'اكتملت الحملة بنجاح.');
    render(saveCloudState(s));
    return;
  }
  if (s.mode === 'wame') {
    stopCloudLoop();
    s.status = 'paused';
    s.statusReason = `وضع wa.me جاهز: اضغط زر «فتح wa.me» بجانب «${s.recipients[idx].label}» ثم «تم الإرسال».`;
    pushCloudLog(s, 'info', s.statusReason);
    render(saveCloudState(s));
    return;
  }
  const r = s.recipients[idx];
  s.activeIndex = idx;
  r.status = 'sending';
  r.attempts += 1;
  r.resolvedMessage = resolveMessageClient(s.messageTemplate, r, idx);
  render(saveCloudState(s));

  setTimeout(() => {
    if (s.status !== 'running') {
      r.status = 'pending';
      render(saveCloudState(s));
      return;
    }
    const failPct = Math.min(50, Math.max(0, Number(s.settings.mockFailRatePct) || 0));
    if (Math.random() * 100 < failPct) {
      r.status = 'failed';
      r.lastError = 'محاكاة: تعذر الوصول مؤقتاً إلى المستلم.';
      s.consecutiveErrors += 1;
      pushCloudLog(s, 'error', `فشل الإرسال إلى ${r.label} (${r.phone}).`);
      if (s.consecutiveErrors >= (Number(s.settings.maxConsecutiveErrors) || 3)) {
        stopCloudLoop();
        s.status = 'error';
        s.statusReason = `توقف تلقائي بعد ${s.consecutiveErrors} أخطاء متتالية.`;
        s.activeIndex = -1;
        render(saveCloudState(s));
        return;
      }
    } else {
      r.status = 'sent';
      r.sentAt = nowTime();
      r.lastError = '';
      s.dailyStats.sent += 1;
      s.consecutiveErrors = 0;
      pushCloudLog(s, 'success', `تم إرسال الرسالة إلى ${r.label} (${r.phone}).`);
    }
    s.activeIndex = -1;
    if (!s.recipients.some((x) => x.status === 'pending')) {
      stopCloudLoop();
      s.status = 'completed';
      s.statusReason = 'تمت معالجة جميع المستلمين في قائمة الانتظار.';
      pushCloudLog(s, 'success', 'اكتملت الحملة بالكامل.');
      render(saveCloudState(s));
      return;
    }
    const min = Math.max(0.5, Number(s.settings.minDelaySec) || 1);
    const max = Math.max(min, Number(s.settings.maxDelaySec) || min);
    const waitMs = Math.round((min + Math.random() * (max - min)) * 1000);
    s.nextSendAt = Date.now() + waitMs;
    render(saveCloudState(s));
    cloudLoopTimer = setTimeout(runCloudTick, waitMs);
  }, 650);
}

function cloudApi(url, method = 'GET', body = null) {
  const s = currentState || loadCloudState();
  if (url === '/api/state') {
    return saveCloudState(s);
  }
  if (url === '/api/campaign' && method === 'POST') {
    if (typeof body.campaignName === 'string') s.campaignName = body.campaignName.trim() || 'الحملة الحالية';
    if (typeof body.messageTemplate === 'string') s.messageTemplate = body.messageTemplate;
    if (['mock', 'wame', 'qr'].includes(body.mode)) s.mode = body.mode;
    if (body.settings) {
      s.settings = { ...s.settings, ...body.settings };
      s.settings.maxDelaySec = Math.max(s.settings.minDelaySec, s.settings.maxDelaySec);
    }
    if (typeof body.recipientsText === 'string') {
      const parsed = parseRecipientsClient(body.recipientsText, s.settings.defaultCountryCode);
      if (!parsed.length) throw new Error('لم يتم العثور على أرقام صالحة.');
      stopCloudLoop();
      s.recipients = parsed;
      s.status = 'ready';
      s.statusReason = '';
      s.activeIndex = -1;
      s.consecutiveErrors = 0;
      pushCloudLog(s, 'info', `تم تحميل ${parsed.length} مستلم في قائمة الانتظار.`);
    }
    return saveCloudState(s);
  }
  if (url === '/api/start') {
    if (!s.messageTemplate.trim()) throw new Error('يرجى كتابة الرسالة قبل بدء الحملة.');
    if (!s.recipients.some((r) => r.status === 'pending')) throw new Error('لا يوجد مستلمون بانتظار الإرسال.');
    if (s.mode === 'qr') {
      throw new Error('وضع QR التلقائي متاح فقط عند تشغيل الأداة محلياً عبر تشغيل-الأداة.bat. استخدم «روابط wa.me» أو «محاكاة».');
    }
    s.status = 'running';
    s.statusReason = '';
    s.consecutiveErrors = 0;
    pushCloudLog(s, 'info', `بدأت الحملة في الوضع: ${MODE_LABELS[s.mode]}.`);
    saveCloudState(s);
    cloudLoopTimer = setTimeout(runCloudTick, 250);
    return s;
  }
  if (url === '/api/pause') {
    stopCloudLoop();
    s.status = 'paused';
    s.statusReason = 'تم إيقاف الحملة مؤقتاً بواسطة المستخدم.';
    pushCloudLog(s, 'warn', s.statusReason);
    return saveCloudState(s);
  }
  if (url === '/api/reset') {
    stopCloudLoop();
    s.recipients.forEach((r) => {
      r.status = 'pending';
      r.attempts = 0;
      r.lastError = '';
      r.sentAt = '';
      r.resolvedMessage = '';
    });
    s.status = 'ready';
    s.statusReason = '';
    s.activeIndex = -1;
    s.consecutiveErrors = 0;
    pushCloudLog(s, 'info', 'تمت إعادة تعيين حالات المستلمين إلى «بانتظار الإرسال».');
    return saveCloudState(s);
  }
  if (url === '/api/retry-failed') {
    let count = 0;
    s.recipients.forEach((r) => {
      if (r.status === 'failed') {
        r.status = 'pending';
        r.lastError = '';
        count += 1;
      }
    });
    if (count > 0) {
      s.status = 'paused';
      s.statusReason = `تمت إعادة ${count} رسالة فاشلة إلى قائمة الانتظار.`;
      pushCloudLog(s, 'info', s.statusReason);
    }
    return saveCloudState(s);
  }
  if (url.startsWith('/api/recipient/')) {
    const id = url.split('/')[3];
    const r = s.recipients.find((x) => x.id === id);
    if (!r) throw new Error('المستلم غير موجود.');
    if (body && body.status === 'sent') {
      r.status = 'sent';
      r.sentAt = nowTime();
      r.lastError = '';
      s.dailyStats.sent += 1;
      pushCloudLog(s, 'success', `تم تأكيد إرسال ${r.label} (${r.phone}) عبر wa.me.`);
    }
    if (!s.recipients.some((x) => x.status === 'pending') && s.status !== 'running') {
      s.status = 'completed';
      s.statusReason = 'تمت معالجة جميع المستلمين.';
    }
    return saveCloudState(s);
  }
  if (url === '/api/qr/connect') {
    throw new Error('وضع QR التلقائي يحتاج تشغيل الأداة محلياً على حاسوبك عبر تشغيل-الأداة.bat.');
  }
  return saveCloudState(s);
}

function downloadCsvClient() {
  if (!currentState) return;
  const esc = (v) => {
    const s = String(v == null ? '' : v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['Label', 'Name', 'Phone', 'Status', 'Attempts', 'SentAt', 'Error', 'Message'].join(',');
  const rows = currentState.recipients.map((r) =>
    [r.label, r.name, r.phone, r.status, r.attempts, r.sentAt, r.lastError, r.resolvedMessage].map(esc).join(',')
  );
  const blob = new Blob(['\uFEFF' + [header, ...rows].join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'ecom-speed-pro-report.csv';
  a.click();
  URL.revokeObjectURL(a.href);
}

function showToast(text, kind = 'info') {
  const wrap = el('toastWrap');
  const div = document.createElement('div');
  div.className = `toast ${kind === 'error' ? 'is-error' : kind === 'success' ? 'is-success' : ''}`;
  div.textContent = text;
  wrap.appendChild(div);
  setTimeout(() => div.remove(), 3200);
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function previewMessage(template) {
  const sampleName =
    (currentState && currentState.recipients && currentState.recipients[0] && currentState.recipients[0].name) ||
    'ياسين';
  let out = String(template || '').replace(/\{([^{}|]+(?:\|[^{}|]+)+)\}/g, (_, grp) => {
    const parts = grp.split('|').map((x) => x.trim()).filter(Boolean);
    return parts[0] || '';
  });
  out = out.replace(/\{name\}|\{الاسم\}/gi, sampleName);
  out = out.replace(/\{phone\}|\{الرقم\}/gi, '212600000001');
  return out.trim() || '—';
}

async function api(url, method = 'GET', body = null) {
  if (cloudMode) {
    return cloudApi(url, method, body);
  }
  const opts = { method, headers: {} };
  if (body !== null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(url, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'حدث خطأ غير متوقع');
  return data;
}

function updateCountdown() {
  const box = el('countdownBox');
  if (!currentState || currentState.status !== 'running' || !currentState.nextSendAt) {
    box.classList.add('hidden');
    return;
  }
  const diffMs = currentState.nextSendAt - Date.now();
  if (diffMs <= 0) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  el('countdownSec').textContent = (diffMs / 1000).toFixed(1);
}

function render(state) {
  currentState = state;

  // Hydrate form inputs once on first load
  if (!formHydrated) {
    el('campaignName').value = state.campaignName || '';
    el('messageTemplate').value = state.messageTemplate || '';
    el('recipientsInput').value = (state.recipients || [])
      .map((r) => (r.name ? `${r.phone}, ${r.name}` : r.phone))
      .join('\n');
    el('minDelaySec').value = state.settings.minDelaySec;
    el('maxDelaySec').value = state.settings.maxDelaySec;
    el('dailyLimit').value = state.settings.dailyLimit;
    el('maxConsecutiveErrors').value = state.settings.maxConsecutiveErrors;
    el('defaultCountryCode').value = state.settings.defaultCountryCode;
    el('mockFailRatePct').value = state.settings.mockFailRatePct;
    formHydrated = true;
  }

  // Message Preview
  el('messagePreview').textContent = previewMessage(el('messageTemplate').value);

  // System Pill
  const pill = el('systemPill');
  pill.className = `system-pill state-${state.status}`;
  el('systemStatusText').textContent = STATUS_LABELS[state.status] || state.status;

  // Pipeline Animation
  const pipelineCard = document.querySelector('.pipeline-card');
  const isRunning = state.status === 'running';
  pipelineCard.classList.toggle('is-running', isRunning);
  el('nodeDashboard').classList.toggle('is-active', state.status === 'ready');
  el('nodeEngine').classList.toggle('is-active', isRunning);
  el('nodeGateway').classList.toggle('is-active', state.activeIndex >= 0 || state.status === 'completed');
  el('gatewayModeLabel').textContent = MODE_LABELS[state.mode] || state.mode;

  // Stats
  const sum = state.summary || { total: 0, pending: 0, sent: 0, failed: 0, pct: 0 };
  el('statTotal').textContent = sum.total;
  el('statPending').textContent = `بانتظار الإرسال: ${sum.pending}`;
  el('statSent').textContent = sum.sent;
  el('statDaily').textContent = `اليوم: ${state.dailyStats.sent} / ${state.settings.dailyLimit}`;
  el('statFailed').textContent = sum.failed;
  el('statErrLimit').textContent = `توقف تلقائي عند ${state.settings.maxConsecutiveErrors} أخطاء`;
  el('statPct').textContent = sum.pct;
  el('progressFill').style.width = `${sum.pct}%`;

  // Reason Banner
  const banner = el('reasonBanner');
  if (state.statusReason) {
    banner.classList.remove('hidden', 'is-warn', 'is-error', 'is-success');
    if (state.status === 'error') banner.classList.add('is-error');
    else if (state.status === 'completed') banner.classList.add('is-success');
    else if (state.status === 'paused') banner.classList.add('is-warn');
    el('reasonText').textContent = state.statusReason;
  } else {
    banner.classList.add('hidden');
  }

  // Control Buttons
  const btnStart = el('btnStart');
  const btnPause = el('btnPause');
  btnStart.disabled = isRunning || sum.pending === 0;
  btnPause.disabled = !isRunning;
  el('btnStartLabel').textContent = state.status === 'paused' ? 'استئناف الحملة' : 'بدء الحملة';
  el('btnRetryFailed').disabled = sum.failed === 0;

  // Mode buttons
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === state.mode);
  });

  // QR Panel
  const qrPanel = el('qrPanel');
  qrPanel.classList.toggle('hidden', state.mode !== 'qr');
  if (state.qr) {
    const qrBadge = el('qrBadge');
    if (state.qr.connected) {
      qrBadge.className = 'badge badge-sent';
      qrBadge.textContent = state.qr.phone ? `متصل (${state.qr.phone})` : 'متصل';
      el('qrMessage').textContent = 'جلسة WhatsApp Web جاهزة للإرسال في الخلفية.';
      el('qrImageWrap').classList.add('hidden');
    } else if (state.qr.qrDataUrl) {
      qrBadge.className = 'badge badge-sending';
      qrBadge.textContent = 'بانتظار المسح';
      el('qrMessage').textContent = 'افتح واتساب على هاتفك ← الأجهزة المرتبطة ← امسح هذا الرمز.';
      el('qrImage').src = state.qr.qrDataUrl;
      el('qrImageWrap').classList.remove('hidden');
    } else if (!state.qr.available) {
      qrBadge.className = 'badge badge-failed';
      qrBadge.textContent = 'غير مثبّت';
      el('qrMessage').textContent =
        'لتفعيل ربط QR، شغّل ملف تثبيت-ربط-QR.bat داخل مجلد الأداة ثم اضغط «اتصال / توليد QR».';
      el('qrImageWrap').classList.add('hidden');
    } else {
      qrBadge.className = 'badge badge-pending';
      qrBadge.textContent = state.qr.connecting ? 'جاري الاتصال...' : 'غير متصل';
      el('qrMessage').textContent =
        state.qr.lastError || 'استخدم رقماً ثانوياً مخصصاً للحملات لتقليل خطر الحظر.';
      el('qrImageWrap').classList.add('hidden');
    }
  }

  // Queue List
  renderQueue(state);

  // Logs
  renderLogs(state.logs || []);

  // Countdown
  updateCountdown();
}

function renderQueue(state) {
  const list = el('queueList');
  const recipients = state.recipients || [];
  const filtered = recipients.filter((r) => activeFilter === 'all' || r.status === activeFilter);

  if (!filtered.length) {
    list.innerHTML = `<div class="empty-state">لا يوجد مستلمون ضمن هذا الفلتر حالياً.</div>`;
    return;
  }

  list.innerHTML = filtered
    .map((r) => {
      const msgForWa = r.resolvedMessage || previewMessage(state.messageTemplate).replace('ياسين', r.name || 'صديقنا');
      const waHref = `https://wa.me/${r.phone}?text=${encodeURIComponent(msgForWa)}`;
      const showWaActions = state.mode === 'wame' && r.status !== 'sent';

      return `
        <div class="q-item status-${escapeHtml(r.status)}">
          <div class="q-main">
            <div class="q-title-row">
              <span class="q-label">${escapeHtml(r.label)}</span>
              ${r.name ? `<span class="q-name">· ${escapeHtml(r.name)}</span>` : ''}
              <span class="q-phone">${escapeHtml(r.phone)}</span>
            </div>
            ${r.lastError ? `<div class="q-err">${escapeHtml(r.lastError)}</div>` : ''}
          </div>
          <div class="q-side">
            ${
              showWaActions
                ? `<a class="btn btn-green btn-sm" href="${waHref}" target="_blank" rel="noopener">فتح wa.me</a>
                   <button class="btn btn-blue btn-sm" data-mark-sent="${escapeHtml(r.id)}" type="button">تم الإرسال</button>`
                : ''
            }
            ${r.sentAt ? `<span class="q-time">${escapeHtml(r.sentAt)}</span>` : ''}
            <span class="badge badge-${escapeHtml(r.status)}">${REC_STATUS_LABELS[r.status] || r.status}</span>
          </div>
        </div>
      `;
    })
    .join('');

  list.querySelectorAll('[data-mark-sent]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const next = await api(`/api/recipient/${btn.dataset.markSent}/mark`, 'POST', { status: 'sent' });
        render(next);
        showToast('تم تحديث الحالة إلى «تم الإرسال».', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

function renderLogs(logs) {
  el('logCount').textContent = `${logs.length} حدث`;
  const list = el('logsList');
  if (!logs.length) {
    list.innerHTML = `<div class="empty-state">لا توجد أحداث مسجّلة بعد.</div>`;
    return;
  }
  list.innerHTML = logs
    .map(
      (l) => `
      <div class="log-row level-${escapeHtml(l.level)}">
        <span class="log-time">${escapeHtml(l.time)}</span>
        <span>${escapeHtml(l.text)}</span>
      </div>
    `
    )
    .join('');
}

// Event Bindings
el('messageTemplate').addEventListener('input', (e) => {
  el('messagePreview').textContent = previewMessage(e.target.value);
});

el('csvFile').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const text = await file.text();
  el('recipientsInput').value = text.trim();
  showToast(`تمت قراءة الملف: ${file.name}`, 'success');
});

el('btnSaveCampaign').addEventListener('click', async () => {
  try {
    const next = await api('/api/campaign', 'POST', {
      campaignName: el('campaignName').value,
      messageTemplate: el('messageTemplate').value,
      recipientsText: el('recipientsInput').value,
    });
    render(next);
    showToast(`تم تحديث قائمة الانتظار (${next.summary.total} مستلم).`, 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btnSaveSettings').addEventListener('click', async () => {
  try {
    const next = await api('/api/campaign', 'POST', {
      settings: {
        minDelaySec: Number(el('minDelaySec').value),
        maxDelaySec: Number(el('maxDelaySec').value),
        dailyLimit: Number(el('dailyLimit').value),
        maxConsecutiveErrors: Number(el('maxConsecutiveErrors').value),
        defaultCountryCode: el('defaultCountryCode').value,
        mockFailRatePct: Number(el('mockFailRatePct').value),
      },
    });
    render(next);
    showToast('تم حفظ قواعد الحماية والسرعة.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.addEventListener('click', async () => {
    try {
      const next = await api('/api/campaign', 'POST', { mode: btn.dataset.mode });
      render(next);
      showToast(`تم التبديل إلى: ${MODE_LABELS[btn.dataset.mode]}`, 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
});

el('btnStart').addEventListener('click', async () => {
  try {
    // Save latest message silently before starting
    await api('/api/campaign', 'POST', {
      campaignName: el('campaignName').value,
      messageTemplate: el('messageTemplate').value,
    });
    const next = await api('/api/start', 'POST');
    render(next);
    showToast('بدأت الحملة في الخلفية.', 'success');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btnPause').addEventListener('click', async () => {
  try {
    const next = await api('/api/pause', 'POST');
    render(next);
    showToast('تم إيقاف الحملة مؤقتاً.', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btnRetryFailed').addEventListener('click', async () => {
  try {
    const next = await api('/api/retry-failed', 'POST');
    render(next);
    showToast('أُعيدت الرسائل الفاشلة إلى قائمة الانتظار.', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btnReset').addEventListener('click', async () => {
  try {
    const next = await api('/api/reset', 'POST');
    render(next);
    showToast('تمت إعادة تعيين الحالات إلى «بانتظار الإرسال».', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btnQrConnect').addEventListener('click', async () => {
  try {
    await api('/api/qr/connect', 'POST');
    showToast('جاري تجهيز رمز QR...', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('btnQrDisconnect').addEventListener('click', async () => {
  try {
    await api('/api/qr/disconnect', 'POST');
    showToast('تم قطع اتصال الجلسة.', 'info');
  } catch (err) {
    showToast(err.message, 'error');
  }
});

el('dismissBanner').addEventListener('click', () => {
  el('reasonBanner').classList.add('hidden');
});

document.querySelectorAll('#filterPills .pill').forEach((pill) => {
  pill.addEventListener('click', () => {
    document.querySelectorAll('#filterPills .pill').forEach((p) => p.classList.remove('active'));
    pill.classList.add('active');
    activeFilter = pill.dataset.filter;
    if (currentState) renderQueue(currentState);
  });
});

// Live Updates via SSE
function connectStream() {
  const es = new EventSource('/api/events');
  es.addEventListener('state', (evt) => {
    try {
      render(JSON.parse(evt.data));
    } catch {
      // ignore malformed frame
    }
  });
  es.onerror = () => {
    es.close();
    setTimeout(connectStream, 2000);
  };
}

// Intercept CSV export in Cloud Mode
const exportLink = document.querySelector('a[href="/api/export"]');
if (exportLink) {
  exportLink.addEventListener('click', (e) => {
    if (cloudMode) {
      e.preventDefault();
      downloadCsvClient();
    }
  });
}

// Init
(async function init() {
  try {
    const res = await fetch('/api/state');
    if (!res.ok) throw new Error('no-backend');
    const initial = await res.json();
    render(initial);
    connectStream();
  } catch {
    cloudMode = true;
    const initial = saveCloudState(loadCloudState());
    render(initial);
  }
  countdownTimer = setInterval(updateCountdown, 150);
})();
