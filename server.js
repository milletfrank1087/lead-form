import 'dotenv/config';
import express from 'express';
import cookieParser from 'cookie-parser';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createJourneyLog } from './lib/logger.js';
import { normalizeTelegramHandle } from './lib/telegram.js';
import { visitors, getClientInfo, getOrCreateVisitor } from './lib/visitors.js';
import {
  trackEvent,
  trackLead,
  trackQualifiedLead,
  getTrackingConfig,
  isTrackingEnabled,
  getRecentCapiEvents,
} from './lib/tracking/index.js';
import {
  isSupabaseConfigured,
  hydrateStoreFromSupabase,
  upsertLeadInSupabase,
  deleteLeadInSupabase,
  logEventInSupabase,
  resetSupabaseTables,
} from './lib/supabase.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'leads.json');

const store = {
  leads: [],
  events: [],
};

function normalizeLeadForUi(lead) {
  const metaCapiOk =
    lead.metaCapiOk !== undefined ? lead.metaCapiOk : lead.capiMeta === '✓';
  const tiktokCapiOk =
    lead.tiktokCapiOk !== undefined ? lead.tiktokCapiOk : lead.capiTiktok === '✓';
  return {
    ...lead,
    ip: lead.ip || lead.ipAddress || null,
    ipAddress: lead.ipAddress || lead.ip || null,
    eventId: lead.eventId || lead.leadEventId || null,
    leadEventId: lead.leadEventId || lead.eventId || null,
    metaCapiOk,
    tiktokCapiOk,
    capiSent: Boolean(metaCapiOk || tiktokCapiOk || lead.capiSent),
  };
}

function loadLocalLeads() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (Array.isArray(raw)) {
        store.leads = raw.map(normalizeLeadForUi);
      } else if (raw && Array.isArray(raw.leads)) {
        store.leads = raw.leads.map(normalizeLeadForUi);
        if (Array.isArray(raw.events)) store.events = raw.events;
      }
    }
  } catch (err) {
    console.warn('[Store] Failed to read leads.json:', err.message);
  }
}

function saveLocalLeads() {
  try {
    fs.writeFileSync(
      DATA_FILE,
      JSON.stringify({ leads: store.leads, events: store.events.slice(0, 500) }, null, 2),
      'utf8'
    );
  } catch (err) {
    console.warn('[Store] Failed to write leads.json:', err.message);
  }
}

loadLocalLeads();

const JourneyLog = createJourneyLog({ market: 'US' });

function resolveVisitor(req) {
  const clientInfo = getClientInfo(req);
  const { visitor, isNew } = getOrCreateVisitor(
    clientInfo.ipAddress,
    clientInfo.clientLocation,
    clientInfo.userAgent
  );
  return { visitor, isNew, clientInfo };
}

function recordFunnelEvent(visitor, eventType, details, extra = null, capiStatus = null) {
  const locationStr = JourneyLog.formatLocation(visitor) || 'Unknown';
  const ev = {
    eventType,
    visitorId: visitor?.id || null,
    ip: visitor?.ip || null,
    ipAddress: visitor?.ip || null,
    location: locationStr,
    country: visitor?.country || null,
    device: visitor?.device || 'desktop',
    details: details || '',
    capiMeta: capiStatus?.meta || null,
    capiTiktok: capiStatus?.tiktok || null,
    extra: extra || null,
    createdAt: new Date().toISOString(),
  };
  store.events.unshift(ev);
  if (store.events.length > 500) store.events.length = 500;
  logEventInSupabase(ev);
  return ev;
}

app.use(express.json({ limit: '1mb' }));
// The beacon reporter posts JSON with `Content-Type: text/plain` (a text/plain body is a "simple
// request", so it needs no preflight). express.json only decodes application/json, so without this the
// whole body was silently dropped and every stored browser error read "ERROR: ".
app.use(express.text({ type: ['text/plain', 'text/*'], limit: '64kb' }));
app.use(cookieParser());

// First-party _fbp cookie middleware for resilient CAPI deduplication
app.use((req, res, next) => {
  if (!req.cookies._fbp) {
    const fbp = `fb.1.${Date.now()}.${Math.floor(Math.random() * 10000000000)}`;
    res.cookie('_fbp', fbp, {
      maxAge: 90 * 24 * 60 * 60 * 1000,
      httpOnly: false,
      sameSite: 'Lax',
    });
    req.fbp = fbp;
  } else {
    req.fbp = req.cookies._fbp;
  }
  next();
});

// Slow/error API & 404 scanner middleware
const NOISE_PATHS = ['/favicon.ico', '/robots.txt', '/apple-touch-icon'];
app.use((req, res, next) => {
  const startTime = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - startTime;
    const status = res.statusCode;
    const isApi = req.path.startsWith('/api/');
    const isNoise =
      NOISE_PATHS.some((p) => req.path.startsWith(p)) || req.path.endsWith('.map');

    if (isApi && (status >= 400 || duration > 3000)) {
      JourneyLog.system(
        status >= 500 ? '🚨' : '⚠️',
        `${req.method} ${req.path} -> ${status} (${duration}ms)`
      );
    } else if (!isApi && status === 404 && !isNoise) {
      JourneyLog.scannerHit();
    }
  });
  next();
});

function buildPixelScripts() {
  const { fbPixelId, tiktokPixelId, enabled } = getTrackingConfig();
  if (!enabled) return '';

  let scripts = '';
  if (fbPixelId) {
    scripts += `
  <!-- Meta Pixel Code -->
  <script>
  !function(f,b,e,v,n,t,s)
  {if(f.fbq)return;n=f.fbq=function(){n.callMethod?
  n.callMethod.apply(n,arguments):n.queue.push(arguments)};
  if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
  n.queue=[];t=b.createElement(e);t.async=!0;
  t.src=v;s=b.getElementsByTagName(e)[0];
  s.parentNode.insertBefore(t,s)}(window, document,'script',
  'https://connect.facebook.net/en_US/fbevents.js');
  fbq('init', '${fbPixelId}');
  </script>
  <script>
    /* Landing Page View + first-party click id, fired inline at init.
       public/tracking.js only fires PageView from Tracking.init(), on DOMContentLoaded and
       after an awaited /api/tracking/config round-trip, so the view (and the _fbc the
       Conversions API needs) lands several seconds late on a cold visit. Meta reports the
       resulting gap as low fbc coverage. */
    (function () {
      var DAYS = 90 * 86400;
      var ck = function (n) {
        var m = document.cookie.match(new RegExp('(?:^|; )' + n + '=([^;]*)'));
        return m ? decodeURIComponent(m[1]) : null;
      };
      var pvId = 'PageView_' + Date.now() + '_' + Math.random().toString(36).substring(2, 11);
      window.__hrPageViewId = pvId;

      // _fbc must exist before the pixel builds its beacon, or Meta cannot tie the click
      // to this load and the view never qualifies as a landing page view.
      try {
        var clid = (window.location.search.match(/[?&]fbclid=([^&#]+)/) || [])[1];
        if (clid) {
          clid = decodeURIComponent(clid);
          var cur = ck('_fbc') || '';
          if (clid && cur.indexOf(clid) === -1) {
            var fbc = 'fb.1.' + Date.now() + '.' + clid;
            document.cookie = '_fbc=' + encodeURIComponent(fbc) + '; max-age=' + DAYS + '; path=/; SameSite=Lax';
            document.cookie = '_fbclid=' + encodeURIComponent(clid) + '; max-age=' + DAYS + '; path=/; SameSite=Lax';
          }
        }
      } catch (_) {}

      try { fbq('track', 'PageView', {}, { eventID: pvId }); } catch (_) {}
      window.__hrPageViewSent = true;
    })();
  </script>
  <noscript><img height="1" width="1" style="display:none"
  src="https://www.facebook.com/tr?id=${fbPixelId}&ev=PageView&noscript=1"
  /></noscript>`;
  }

  if (tiktokPixelId) {
    scripts += `
  <!-- TikTok Pixel Code -->
  <script>
  !function (w, d, t) {
    w.TiktokAnalyticsObject=t;var ttq=w[t]=w[t]||[];ttq.methods=["page","track","identify","instances","debug","on","off","once","ready","alias","group","enableCookie","disableCookie","holdConsent","revokeConsent","grantConsent"],ttq.setAndDefer=function(t,e){t[e]=function(){t.push([e].concat(Array.prototype.slice.call(arguments,0)))}};for(var i=0;i<ttq.methods.length;i++)ttq.setAndDefer(ttq,ttq.methods[i]);ttq.instance=function(t){for(
    var e=ttq._i[t]||[],n=0;n<ttq.methods.length;n++)ttq.setAndDefer(e,ttq.methods[n]);return e},ttq.load=function(e,n){var r="https://analytics.tiktok.com/i18n/pixel/events.js",o=n&&n.partner;ttq._i=ttq._i||{},ttq._i[e]=[],ttq._i[e]._u=r,ttq._t=ttq._t||{},ttq._t[e]=+new Date,ttq._o=ttq._o||{},ttq._o[e]=n||{};n=document.createElement("script")
    ;n.type="text/javascript",n.async=!0,n.src=r+"?sdkid="+e+"&lib="+t;e=document.getElementsByTagName("script")[0];e.parentNode.insertBefore(n,e)};
    ttq.load('${tiktokPixelId}');
    ttq.page();
  }(window, document, 'ttq');
  </script>`;
  }
  return scripts;
}

// =============================================================================
// API ROUTES
// =============================================================================

app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    leadsCount: store.leads.length,
    visitorsCount: visitors.size,
    supabaseConfigured: isSupabaseConfigured(),
    trackingEnabled: isTrackingEnabled(),
  });
});

app.get('/api/config', (req, res) => {
  const { visitor, clientInfo } = resolveVisitor(req);
  const campaign = req.query.campaign || '';
  const ref = req.query.ref || '';
  const utm = [req.query.utm_source, req.query.utm_medium, req.query.utm_campaign]
    .filter(Boolean)
    .join('/');
  const sourceUrl =
    req.get('Referer') ||
    `${req.protocol}://${req.get('host')}/apply${
      campaign ? `?campaign=${encodeURIComponent(String(campaign))}` : ''
    }`;

  JourneyLog.newVisitor(visitor, sourceUrl, null);
  recordFunnelEvent(
    visitor,
    'page_visit',
    [campaign ? `campaign:${campaign}` : null, ref ? `ref:${ref}` : null, utm ? `utm:${utm}` : null]
      .filter(Boolean)
      .join(' · ') || 'Visited application page'
  );

  res.cookie('visitor_id', visitor.id, {
    maxAge: 365 * 24 * 60 * 60 * 1000,
    httpOnly: false,
    sameSite: 'Lax',
  });

  res.json({
    visitorId: visitor.id,
    ip: visitor.ip,
    location: clientInfo.clientLocation || {
      city: visitor.city,
      region: visitor.region,
      country: visitor.country,
      countryCode: visitor.country,
    },
    device: visitor.device,
    visitCount: visitor.eventCount,
    fbp: req.fbp,
    ...getTrackingConfig(),
  });
});

app.get('/api/tracking/config', (req, res) => {
  res.json(getTrackingConfig());
});

app.post('/api/track', async (req, res) => {
  try {
    const { visitor, clientInfo } = resolveVisitor(req);
    const body = req.body || {};
    const eventName = body.eventName || body.event;
    const eventId = body.eventId;
    const customData = body.customData || body.data || {};
    const tracking = body.tracking || body.cookies || {};
    if (!eventName) {
      return res.status(400).json({ error: 'eventName is required' });
    }

    const effectiveEventId =
      eventId || tracking.eventId || `${eventName}_${Date.now()}`;
    const sourceUrl =
      body.sourceUrl ||
      tracking.sourceUrl ||
      req.get('Referer') ||
      `${req.protocol}://${req.get('host')}/apply`;

    const eventData = {
      eventId: effectiveEventId,
      sourceUrl,
      contentName:
        customData.content_name ||
        customData.contentName ||
        'Stateside American Verifier',
      contentCategory:
        customData.content_category ||
        customData.contentCategory ||
        'verifier-lead',
      contentType:
        customData.content_type || customData.contentType || 'lead',
      status: customData.status,
    };

    const userData = {
      emailHash:
        tracking.emailHash ||
        customData.emailHash ||
        body.emailHash ||
        null,
      fbp: tracking.fbp || req.fbp,
      fbc: tracking.fbc || req.cookies?._fbc || null,
      ttp: tracking.ttp || req.cookies?._ttp || null,
      ttclid: tracking.ttclid || null,
      externalId: visitor.id,
    };

    const statusObj = await trackEvent(eventName, eventData, userData, clientInfo);
    if (eventName !== 'PageView' && eventName !== 'ViewContent') {
      JourneyLog.event(visitor, eventName, eventName, statusObj);
    }

    res.json({ success: true, eventId: effectiveEventId, capi: statusObj });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/track/form-event', (req, res) => {
  const { visitor } = resolveVisitor(req);
  const { eventType, details, extra } = req.body || {};

  JourneyLog.formEvent(visitor, eventType || 'form_event', details || '', null);
  recordFunnelEvent(visitor, eventType || 'form_event', details || '', extra || null);
  res.json({ success: true });
});

// The beacon reporter and the page both post with `Content-Type: text/plain`. With the text parser in
// place the body reaches us as a raw string rather than an object, so decode it here before use.
function beaconBody(req) {
  const raw = req.body;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  return {};
}

app.post('/api/client/error', (req, res) => {
  const { visitor } = resolveVisitor(req);
  const issue = beaconBody(req);
  // The page has always posted `kind`/`msg` while this handler read `type`/`message`, so every stored
  // error was the literal string "ERROR: " and the dedup signature was always "ERROR::0". Accept both.
  const kind = issue.type || issue.kind || 'ERROR';
  const message = issue.message || issue.msg || '(empty message)';
  const line = issue.line || 0;
  const src = issue.src || '';
  const stack = issue.stack || '';
  const repeat = issue.repeat || 1;
  const text =
    `${kind}: ${message}` +
    (src ? ` @ ${src}${line ? `:${line}` : ''}` : '') +
    (repeat > 1 ? ` (x${repeat})` : '');
  const sig = `${kind}:${message}:${src}:${line}`;
  JourneyLog.clientError(visitor.id, sig, text);
  recordFunnelEvent(visitor, 'client_error', text, {
    kind,
    src,
    line,
    stack,
    repeat,
    stage: issue.stage || null,
    secs: issue.secs || null,
  });
  res.json({ ok: true });
});

app.post('/api/client/report', (req, res) => {
  const { visitor } = resolveVisitor(req);
  const report = beaconBody(req);
  if (report.funnelStage) {
    JourneyLog.funnelExit(report.funnelStage);
  }
  if (
    report.funnelStage &&
    report.funnelStage !== 'submitted' &&
    report.funnelStage !== 'landing'
  ) {
    const details = `stage:${report.funnelStage} (${Math.round((report.durationMs || 0) / 1000)}s)`;
    JourneyLog.formEvent(visitor, 'form_abandon', details, null);
    recordFunnelEvent(visitor, 'form_abandon', details, report);
    saveLocalLeads();
  }
  res.json({ ok: true });
});

async function handleCreateLead(req, res) {
  try {
    const { visitor, clientInfo } = resolveVisitor(req);
    const body = req.body || {};
    const {
      firstName,
      lastName,
      email,
      phone,
      city = '',
      state = '',
      employed,
      creditScore,
      creditConsent = false,
      message = '',
      referralCode = '',
      contactPref,
      telegramHandle = '',
      campaign = 'direct',
      timeToSubmitMs = null,
      tracking = {},
    } = body;

    if (!firstName || !lastName || !email || !phone || !employed || !creditScore || !contactPref) {
      JourneyLog.formEvent(
        visitor,
        'validation_error',
        'Missing required application fields on POST /api/leads',
        null
      );
      return res.status(400).json({ error: 'Please complete all required application fields.' });
    }

    // The username is only meaningful for people who chose Telegram, and it is checked again here because
    // the browser is not trusted. A bad or missing one never rejects the lead (the form carries on to its
    // success screen whatever the server says, so a 400 would silently lose the applicant): the lead is
    // saved without it and the CRM falls back to their phone number.
    const telegramValue =
      String(contactPref).trim().toLowerCase() === 'telegram'
        ? normalizeTelegramHandle(telegramHandle)
        : '';

    const leadId = `LEAD-${Date.now().toString(36).toUpperCase()}-${Math.random()
      .toString(36)
      .slice(2, 6)
      .toUpperCase()}`;
    const eventId =
      tracking.eventId || `Lead_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
    const sourceUrl =
      tracking.sourceUrl ||
      req.get('Referer') ||
      `${req.protocol}://${req.get('host')}/apply`;
    const fbp = tracking.fbp || req.fbp || null;
    const fbc = tracking.fbc || req.cookies?._fbc || null;
    const ttp = tracking.ttp || req.cookies?._ttp || null;
    const ttclid = tracking.ttclid || null;

    // Record the lead before spending a Meta Lead on it. CAPI used to run first, so a failure further
    // down still handed Meta a conversion for an applicant nobody had saved. The CAPI status is patched
    // onto the saved records once it returns.
    const nowIso = new Date().toISOString();
    const locationLabel =
      [visitor.city, visitor.region, visitor.country].filter(Boolean).join(', ') || 'Unknown';

    const leadRecord = normalizeLeadForUi({
      leadId,
      status: 'NEW',
      createdAt: nowIso,
      updatedAt: nowIso,
      firstName: String(firstName).trim(),
      lastName: String(lastName).trim(),
      fullName: `${String(firstName).trim()} ${String(lastName).trim()}`.trim(),
      email: String(email).trim().toLowerCase(),
      phone: String(phone).trim(),
      city: String(city).trim(),
      state: String(state).trim(),
      employed: String(employed).trim(),
      creditScore: String(creditScore).trim(),
      creditConsent: creditConsent === true,
      contactPref: String(contactPref).trim(),
      telegramHandle: telegramValue,
      referralCode: String(referralCode).trim(),
      message: String(message).trim(),
      campaign: String(campaign || 'direct').trim(),
      visitorId: visitor.id,
      ip: visitor.ip,
      ipAddress: visitor.ip,
      location: locationLabel,
      country: visitor.country || null,
      region: visitor.region || null,
      // From this request's user agent, not the visitor cache: that is keyed by IP and keeps whatever
      // device it first saw, so a later request from a different device on the same IP was mislabelled.
      device: clientInfo.device || visitor.device,
      userAgent: clientInfo.userAgent,
      fbp,
      fbc,
      fbclid: tracking.fbclid || null,
      ttp,
      ttclid,
      // public/tracking.js posts these snake_case (utm_source, ...); camelCase is still accepted.
      // Reading only camelCase silently dropped every UTM, so ads could not be tied to leads.
      utmSource: tracking.utmSource || tracking.utm_source || null,
      utmMedium: tracking.utmMedium || tracking.utm_medium || null,
      utmCampaign: tracking.utmCampaign || tracking.utm_campaign || null,
      utmContent: tracking.utmContent || tracking.utm_content || null,
      utmTerm: tracking.utmTerm || tracking.utm_term || null,
      referrer: tracking.referrer || clientInfo.referer || 'Direct',
      sourceUrl,
      eventId,
      leadEventId: eventId,
      capiMeta: null,
      capiTiktok: null,
      capiSent: false,
      metaCapiOk: false,
      tiktokCapiOk: false,
      timeToSubmitMs: typeof timeToSubmitMs === 'number' ? timeToSubmitMs : null,
      notes: '',
    });

    store.leads.unshift(leadRecord);
    saveLocalLeads();
    await upsertLeadInSupabase(leadRecord);

    let capiStatus;
    try {
      capiStatus = await trackLead(
        {
          leadId,
          visitorId: visitor.id,
          firstName: String(firstName).trim(),
          lastName: String(lastName).trim(),
          email: String(email).trim().toLowerCase(),
          phone: String(phone).trim(),
          city: String(city).trim(),
          state: String(state).trim(),
          employed: String(employed).trim(),
          creditScore: String(creditScore).trim(),
          contactPref: String(contactPref).trim(),
        },
        {
          eventId,
          sourceUrl,
          fbp,
          fbc,
          ttp,
          ttclid,
        },
        clientInfo
      );
    } catch (err) {      // A CAPI failure must not cost the applicant: the lead is already saved.
      console.error('[API /api/leads] CAPI failed but lead is saved:', err.message);
      capiStatus = { meta: 'ERR', tiktok: 'ERR' };
    }

    // QualifiedLead: only for bands entirely at/above the partner bar, and only
    // with the browser's shared eventId so the pixel copy dedupes against this
    // one. No band or score is attached. A failure here never costs the lead.
    if (tracking.qualifiedEventId) {
      try {
        await trackQualifiedLead(
          {
            leadId,
            visitorId: visitor.id,
            firstName: String(firstName).trim(),
            lastName: String(lastName).trim(),
            email: String(email).trim().toLowerCase(),
            phone: String(phone).trim(),
            city: String(city).trim(),
            state: String(state).trim(),
            creditScore: String(creditScore).trim(),
          },
          {
            eventId: tracking.qualifiedEventId,
            sourceUrl,
            fbp,
            fbc,
            ttp,
            ttclid,
          },
          clientInfo
        );
      } catch (err) {
        console.error('[API /api/leads] QualifiedLead CAPI failed, lead saved:', err.message);
      }
    }

    const metaCapiOk = capiStatus?.meta === '✓';
    const tiktokCapiOk = capiStatus?.tiktok === '✓';
    const capiSent = metaCapiOk || tiktokCapiOk;

    // Patch the result onto the record written before the call, here and in the database.
    leadRecord.capiMeta = capiStatus?.meta || null;
    leadRecord.capiTiktok = capiStatus?.tiktok || null;
    leadRecord.capiSent = capiSent;
    leadRecord.metaCapiOk = metaCapiOk;
    leadRecord.tiktokCapiOk = tiktokCapiOk;
    saveLocalLeads();
    await upsertLeadInSupabase(leadRecord);

    JourneyLog.leadSubmitted(visitor, leadRecord, capiStatus);
    if (typeof timeToSubmitMs === 'number') {
      JourneyLog.attempt(visitor.device, 'submitted', timeToSubmitMs);
    }
    recordFunnelEvent(
      visitor,
      'lead_submitted',
      `${leadRecord.firstName} ${leadRecord.lastName} · ${leadRecord.email} · credit:${leadRecord.creditScore} · pref:${leadRecord.contactPref}`,
      null,
      capiStatus
    );

    res.status(201).json({
      success: true,
      leadId,
      eventId,
      capi: {
        meta: metaCapiOk,
        tiktok: tiktokCapiOk,
        status: capiStatus,
      },
    });
  } catch (err) {
    console.error('[API /api/leads] Error:', err);
    res.status(500).json({ error: 'Internal server error while saving application.' });
  }
}

app.post('/api/leads', handleCreateLead);
app.post('/api/apply', handleCreateLead);

const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'jake123';

function isDashboardAuthorized(req) {
  const headerPw = req.headers['x-dashboard-password'];
  const cookiePw = req.cookies?.fynex_dash_auth;
  const queryPw = req.query?.password;
  return (
    headerPw === DASHBOARD_PASSWORD ||
    cookiePw === DASHBOARD_PASSWORD ||
    queryPw === DASHBOARD_PASSWORD
  );
}

function requireDashboardAuth(req, res, next) {
  if (isDashboardAuthorized(req)) {
    return next();
  }
  return res.status(401).json({ error: 'Unauthorized. Dashboard password required.' });
}

app.post('/api/dashboard/auth', (req, res) => {
  const { password } = req.body || {};
  if (password === DASHBOARD_PASSWORD) {
    res.cookie('fynex_dash_auth', DASHBOARD_PASSWORD, {
      httpOnly: true,
      sameSite: 'lax',
      maxAge: 7 * 24 * 60 * 60 * 1000,
    });
    return res.json({ ok: true });
  }
  return res.status(401).json({ error: 'Invalid password' });
});

app.post('/api/dashboard/logout', (req, res) => {
  res.clearCookie('fynex_dash_auth');
  res.json({ ok: true });
});

app.get('/api/dashboard', requireDashboardAuth, (req, res) => {
  const trackingCfg = getTrackingConfig();
  res.json({
    leads: store.leads,
    events: store.events,
    capiEvents: getRecentCapiEvents(),
    logs: JourneyLog.getRecentLogs(),
    visitorsCount: visitors.size,
    tracking: {
      metaConfigured: Boolean(trackingCfg.fbPixelId && process.env.FB_ACCESS_TOKEN),
      tiktokConfigured: Boolean(trackingCfg.tiktokPixelId && process.env.TIKTOK_ACCESS_TOKEN),
      supabaseConfigured: isSupabaseConfigured(),
    },
    serverTime: new Date().toISOString(),
  });
});

app.patch('/api/leads/:leadId', requireDashboardAuth, async (req, res) => {
  const { leadId } = req.params;
  const { status, notes } = req.body || {};
  const lead = store.leads.find((l) => l.leadId === leadId);
  if (!lead) {
    return res.status(404).json({ error: 'Lead not found' });
  }
  if (status) lead.status = status;
  if (typeof notes === 'string') lead.notes = notes;
  lead.updatedAt = new Date().toISOString();
  saveLocalLeads();
  await upsertLeadInSupabase(lead);
  res.json({ success: true, lead });
});

app.delete('/api/leads/:leadId', requireDashboardAuth, async (req, res) => {
  const { leadId } = req.params;
  const idx = store.leads.findIndex((l) => l.leadId === leadId);
  if (idx === -1) {
    return res.status(404).json({ error: 'Lead not found' });
  }
  store.leads.splice(idx, 1);
  saveLocalLeads();
  await deleteLeadInSupabase(leadId);
  res.json({ success: true });
});

app.post('/api/dashboard/reset', requireDashboardAuth, async (req, res) => {
  store.leads = [];
  store.events = [];
  visitors.clear();
  saveLocalLeads();
  await resetSupabaseTables();
  res.json({ success: true });
});

// =============================================================================
// DASHBOARD & SPA HTML SERVING WITH PIXEL INJECTION
// =============================================================================

function serveDashboard(req, res) {
  const distDash = path.join(__dirname, 'dist', 'dashboard.html');
  const pubDash = path.join(__dirname, 'public', 'dashboard.html');
  const target = fs.existsSync(distDash) ? distDash : pubDash;
  res.sendFile(target);
}

// The old "Leads & Funnel Operating Cockpit" lived here. /admin keeps a last-resort view on this host, but /dashboard
// now forwards to Stateside Command, so a dashboard.statesidepartners.online link can never land on this page again
// (2026-11-26: the subdomain was moved to the fynex-sales-rep service, which is the desk the operator actually uses).
// The target is the statesidepartners host directly, not the phoenixnetwork one: that domain was retired the same day
// and only redirects, and a redirect to a redirect invites a loop later.
const COMMAND_DASHBOARD = process.env.COMMAND_DASHBOARD_URL || 'https://dashboard.statesidepartners.online/dashboard';
app.get('/dashboard', (req, res) => res.redirect(302, COMMAND_DASHBOARD));
app.get('/admin', serveDashboard);

const distDir = path.join(__dirname, 'dist');
const publicDir = path.join(__dirname, 'public');

if (fs.existsSync(distDir)) {
  app.use(express.static(distDir, { index: false }));
}
app.use(express.static(publicDir, { index: false }));

const LLC_FUNNEL_ORIGIN = (process.env.LLC_FUNNEL_URL || 'https://llc.statesidepartners.online').replace(/\/+$/, '');
const META_CRAWLER_RE = /facebookexternalhit|Facebot|Meta-ExternalAgent/i;

function serveSpaHtml(req, res) {
  const ua = String(req.get('user-agent') || '');
  if (!META_CRAWLER_RE.test(ua)) {
    const destPath = req.originalUrl && req.originalUrl.startsWith('/') ? req.originalUrl : '/';
    return res.redirect(302, `${LLC_FUNNEL_ORIGIN}${destPath}`);
  }
  const distIndex = path.join(distDir, 'index.html');
  const rootIndex = path.join(__dirname, 'index.html');
  const htmlPath = fs.existsSync(distIndex) ? distIndex : rootIndex;
  let html = fs.readFileSync(htmlPath, 'utf8');
  html = html.replace('<!-- TRACKING_PIXELS_PLACEHOLDER -->', buildPixelScripts());
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}

app.get(['/', '/apply', '/terms', '/privacy'], serveSpaHtml);

app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API endpoint not found' });
  }
  serveSpaHtml(req, res);
});

async function startServer() {
  if (isSupabaseConfigured()) {
    const hydrated = await hydrateStoreFromSupabase();
    if (hydrated && Array.isArray(hydrated.leads) && hydrated.leads.length > 0) {
      store.leads = hydrated.leads.map(normalizeLeadForUi);
      saveLocalLeads();
    }
  }
  const trackingCfg = getTrackingConfig();
  const trackingSummary = [
    trackingCfg.fbPixelId ? `Meta(${trackingCfg.fbPixelId})` : null,
    trackingCfg.tiktokPixelId ? `TikTok(${trackingCfg.tiktokPixelId})` : null,
    isSupabaseConfigured() ? 'Supabase(ON)' : null,
  ]
    .filter(Boolean)
    .join(' + ') || 'Disabled';

  app.listen(PORT, () => {
    JourneyLog.startup(PORT, 'Stateside Verifier Funnel', 'EN', trackingSummary);
  });
}

startServer();
