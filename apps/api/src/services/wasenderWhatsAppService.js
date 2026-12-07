/**
 * WasenderAPI — server-side (Manukeza / New Vision pattern).
 * Keeps API key off the browser.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runQueuedWhatsAppSend,
  getTextToDocumentDelayMs,
} from './whatsappSendQueue.js';
import { otpMessage } from '../utils/whatsappMessageFormat.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadRoot = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, '../../uploads'));

function getApiKey() {
  return process.env.WASENDER_API_KEY || '';
}

function getBaseUrl() {
  return normalizeBaseUrl(process.env.WASENDER_BASE_URL || 'https://wasenderapi.com/api');
}

function getDefaultCountry() {
  return (process.env.WASENDER_DEFAULT_COUNTRY || 'CM').toUpperCase();
}

const COUNTRY_CODES = {
  RW: '+250',
  CM: '+237',
  UG: '+256',
  KE: '+254',
  TZ: '+255',
};

function normalizeBaseUrl(url) {
  const trimmed = String(url || 'https://wasenderapi.com').trim().replace(/\/$/, '');
  if (trimmed.endsWith('/send-message')) {
    return trimmed.replace(/\/send-message$/, '');
  }
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
}

export function formatPhoneNumber(phone, countryCode = getDefaultCountry()) {
  if (!phone) return '';

  let cleaned = String(phone).trim().replace(/[\s\-()]/g, '');

  if (cleaned.startsWith('00')) cleaned = cleaned.substring(2);

  if (cleaned.startsWith('+')) {
    return /^\+\d{8,15}$/.test(cleaned) ? cleaned : '';
  }

  const prefix = COUNTRY_CODES[countryCode.toUpperCase()];
  if (!prefix) return '';

  const digits = prefix.substring(1);
  if (cleaned.startsWith(digits)) return `+${cleaned}`;
  if (cleaned.startsWith('0')) cleaned = cleaned.substring(1);

  const formatted = `${prefix}${cleaned}`;
  return /^\+\d{8,15}$/.test(formatted) ? formatted : '';
}

export function isWasenderConfigured() {
  const key = getApiKey();
  return Boolean(key && !key.startsWith('your_'));
}

async function wasenderRequest(method, url, { json, body, contentType } = {}) {
  const headers = {
    Authorization: `Bearer ${getApiKey()}`,
    Accept: 'application/json',
  };
  const options = { method, headers };

  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(json);
  } else if (body !== undefined) {
    if (contentType) headers['Content-Type'] = contentType;
    options.body = body;
  }

  try {
    const response = await fetch(url, options);
    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { raw: text };
    }

    return { ok: response.ok, status: response.status, json: parsed, body: text };
  } catch (err) {
    const hint = err?.cause?.code === 'EHOSTUNREACH' || err?.code === 'EHOSTUNREACH'
      ? 'Cannot reach Wasender API. Check internet connection, firewall, and WASENDER_BASE_URL in apps/api/.env.'
      : err.message;
    console.error('[WASENDER] Network error:', err);
    return {
      ok: false,
      status: 0,
      json: { success: false, message: hint },
      body: hint,
      networkError: true,
    };
  }
}

function buildResult(success, phone, body, error) {
  const msgId = body?.data?.msgId || null;
  return {
    success,
    status: success ? 'sent' : 'failed',
    error: error || null,
    phone_number: phone,
    messageSid: msgId,
    provider_sid: msgId,
    data: body,
  };
}

export async function sendTextMessage(toPhone, text, messageType = 'text') {
  if (!isWasenderConfigured()) {
    return buildResult(false, toPhone, null, 'Wasender API key missing. Set WASENDER_API_KEY in apps/api/.env');
  }

  const to = formatPhoneNumber(toPhone);
  if (!to) {
    return buildResult(false, toPhone, null, 'Invalid phone number format.');
  }

  return runQueuedWhatsAppSend(`text:${messageType}`, async () => {
    const response = await wasenderRequest('POST', `${getBaseUrl()}/send-message`, {
      json: { to, text: String(text ?? '') },
    });

    const body = response.json || { raw: response.body };

    if (response.networkError) {
      return buildResult(false, to, body, body?.message || 'Could not reach Wasender API');
    }

    if (response.ok && body?.success) {
      console.log(`[WASENDER] ${messageType} sent to ${to}: ${body?.data?.msgId}`);
      return buildResult(true, to, body, null);
    }

    const error = body?.message || body?.error || response.body || 'Send failed';
    console.error('[WASENDER] Send failed:', error);
    return buildResult(false, to, body, typeof error === 'string' ? error : 'Send failed');
  });
}

function reserveOtpSend(phone, purpose) {
  const digits = String(phone || '').replace(/\D/g, '');
  const tail = digits.length >= 9 ? digits.slice(-9) : digits;
  if (!tail) return { ok: true };
  if (String(purpose || '').toUpperCase().includes('ARTX')) {
    return { ok: false, error: 'That name is blocked.' };
  }
  const now = Date.now();
  const phoneFile = `${os.tmpdir()}/wa-otp-${tail}.json`;
  const siteFile = `${os.tmpdir()}/wa-otp-site-alphabridge.json`;
  let state = { events: [], last: {} };
  let site = [];
  try { state = JSON.parse(fs.readFileSync(phoneFile, 'utf8')); } catch (e) { state = { events: [], last: {} }; }
  try { site = JSON.parse(fs.readFileSync(siteFile, 'utf8')); } catch (e) { site = []; }
  const events = (state.events || []).filter((t) => now - t < 30 * 60 * 1000);
  site = (Array.isArray(site) ? site : []).filter((t) => now - t < 10 * 60 * 1000);
  const last = state.last && state.last[purpose || 'login'];
  if (events.length >= 3 || site.length >= 12 || (last && now - last < 10 * 60 * 1000)) {
    return { ok: false, error: 'A code was already sent. Wait 10 minutes before requesting another.' };
  }
  events.push(now);
  site.push(now);
  try {
    fs.writeFileSync(phoneFile, JSON.stringify({ events, last: { ...(state.last || {}), [purpose || 'login']: now } }));
    fs.writeFileSync(siteFile, JSON.stringify(site));
  } catch (e) { /* the send still proceeds if the counter file cannot be written */ }
  return { ok: true };
}

export async function sendOtp(toPhone, otp, purpose = 'login') {
  const gate = reserveOtpSend(toPhone, purpose || 'login');
  if (!gate.ok) {
    return buildResult(false, toPhone, null, gate.error);
  }
  const message = otpMessage(otp, purpose || 'login', 10);
  return sendTextMessage(toPhone, message, 'otp');
}

export async function uploadBufferToWasender(buffer, mimeType = 'application/pdf') {
  if (!isWasenderConfigured()) {
    return { success: false, error: 'Wasender API key missing. Set WASENDER_API_KEY in apps/api/.env', public_url: null };
  }

  const response = await wasenderRequest('POST', `${getBaseUrl()}/upload`, {
    body: buffer,
    contentType: mimeType,
  });

  const payload = response.json || { raw: response.body };
  const publicUrl =
    payload?.publicUrl ||
    payload?.public_url ||
    payload?.data?.publicUrl ||
    payload?.data?.public_url ||
    payload?.url ||
    null;

  if (response.ok && publicUrl) {
    return { success: true, public_url: publicUrl, error: null };
  }

  const error = payload?.message || payload?.error || response.body || 'Upload failed.';
  console.error('[WASENDER] Upload failed:', error);
  return {
    success: false,
    public_url: null,
    error: typeof error === 'string' ? error : 'Upload failed.',
  };
}

function getAppPublicBase() {
  return String(process.env.APP_URL || '').replace(/\/$/, '');
}

/** Fallback when Wasender /upload fails — store on VPS and use public APP_URL (Manukeza pattern). */
export function saveBufferToPublicUpload(buffer, fileName = 'document.pdf', mimeType = 'application/pdf') {
  const base = getAppPublicBase();
  if (!base) {
    return { success: false, public_url: null, error: 'APP_URL is not set in apps/api/.env' };
  }

  try {
    const bucket = 'whatsapp-documents';
    const dir = path.join(uploadRoot, bucket);
    fs.mkdirSync(dir, { recursive: true });

    const safeName = `${Date.now()}-${String(fileName || 'document.pdf').replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    const filePath = path.join(dir, safeName);
    fs.writeFileSync(filePath, buffer);

    const publicUrl = `${base}/api/upload/${bucket}/${encodeURIComponent(safeName)}`;
    console.log('[WASENDER] Public upload fallback:', publicUrl, `(${mimeType}, ${buffer.length} bytes)`);
    return { success: true, public_url: publicUrl, error: null, local_path: filePath };
  } catch (err) {
    console.error('[WASENDER] Public upload fallback failed:', err);
    return { success: false, public_url: null, error: err.message || 'Failed to save document' };
  }
}

async function verifyPublicDocumentUrl(url) {
  try {
    const response = await fetch(url, { method: 'HEAD', redirect: 'follow' });
    if (response.ok) return true;
    const getResponse = await fetch(url, { method: 'GET', redirect: 'follow' });
    return getResponse.ok;
  } catch (err) {
    console.warn('[WASENDER] Public document URL not reachable:', url, err.message);
    return false;
  }
}

async function resolveDocumentPublicUrl(buffer, fileName, mimeType) {
  const wasenderUpload = await uploadBufferToWasender(buffer, mimeType);
  if (wasenderUpload.success && wasenderUpload.public_url) {
    const reachable = await verifyPublicDocumentUrl(wasenderUpload.public_url);
    if (reachable) {
      return { ...wasenderUpload, source: 'wasender' };
    }
    console.warn('[WASENDER] Wasender public URL not reachable, using APP_URL fallback');
  } else {
    console.warn('[WASENDER] Wasender upload failed, using APP_URL fallback:', wasenderUpload.error);
  }

  const localUpload = saveBufferToPublicUpload(buffer, fileName, mimeType);
  if (localUpload.success && localUpload.public_url) {
    const reachable = await verifyPublicDocumentUrl(localUpload.public_url);
    if (reachable) {
      return { ...localUpload, source: 'app_url' };
    }
    const base = getAppPublicBase();
    return {
      success: false,
      public_url: null,
      error: base
        ? `Document saved but not publicly reachable at ${localUpload.public_url}. Check nginx /api/ proxy and APP_URL (${base}).`
        : 'APP_URL is not set in apps/api/.env — required for WhatsApp PDF delivery on production.',
    };
  }

  return {
    success: false,
    public_url: null,
    error: localUpload.error || wasenderUpload.error || 'Failed to upload document',
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * New Vision pattern: text first, pause, then document via Wasender public URL.
 */
export async function sendTextThenDocumentBuffer(
  toPhone,
  text,
  buffer,
  fileName = 'document.pdf',
  mimeType = 'application/pdf'
) {
  if (!isWasenderConfigured()) {
    return buildResult(false, toPhone, null, 'Wasender API key missing. Set WASENDER_API_KEY in apps/api/.env');
  }

  const to = formatPhoneNumber(toPhone);
  if (!to) return buildResult(false, toPhone, null, 'Invalid phone number format.');

  const textResult = await sendTextMessage(to, text, 'document-intro');
  if (!textResult.success) return textResult;

  const delayMs = getTextToDocumentDelayMs();
  console.log(`[WASENDER] Waiting ${delayMs}ms before sending PDF to ${to}`);
  await sleep(delayMs);

  const upload = await resolveDocumentPublicUrl(buffer, fileName, mimeType);
  if (!upload.success || !upload.public_url) {
    return buildResult(false, to, null, upload.error || 'Failed to upload document for WhatsApp');
  }

  const docResult = await sendDocumentMessage(to, upload.public_url, null, fileName);
  if (!docResult.success) {
    return buildResult(
      false,
      to,
      docResult.data,
      docResult.error || 'Intro message sent, but PDF attachment failed to deliver'
    );
  }

  return docResult;
}

export async function sendDocumentMessage(toPhone, documentUrl, text = null, fileName = null) {
  if (!isWasenderConfigured()) {
    return buildResult(false, toPhone, null, 'Wasender API key missing. Set WASENDER_API_KEY in apps/api/.env');
  }

  const to = formatPhoneNumber(toPhone);
  if (!to) return buildResult(false, toPhone, null, 'Invalid phone number format.');

  const payload = { to, documentUrl };
  if (text) payload.text = text;
  if (fileName) payload.fileName = fileName;

  return runQueuedWhatsAppSend('document', async () => {
    const response = await wasenderRequest('POST', `${getBaseUrl()}/send-message`, { json: payload });
    const body = response.json || {};

    if (response.ok && body?.success) {
      return buildResult(true, to, body, null);
    }

    return buildResult(false, to, body, body?.message || 'Send failed');
  });
}

export async function sendImageMessage(toPhone, imageUrl, text = null) {
  const to = formatPhoneNumber(toPhone);
  if (!to) return buildResult(false, toPhone, null, 'Invalid phone number format.');

  const payload = { to, imageUrl };
  if (text) payload.text = text;

  return runQueuedWhatsAppSend('image', async () => {
    const response = await wasenderRequest('POST', `${getBaseUrl()}/send-message`, { json: payload });
    const body = response.json || {};

    if (response.ok && body?.success) {
      return buildResult(true, to, body, null);
    }

    return buildResult(false, to, body, body?.message || 'Send failed');
  });
}
