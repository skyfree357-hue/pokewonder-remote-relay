'use strict';

(() => {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function bytesToBase64Url(bytes) {
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }

  function base64UrlToBytes(value) {
    const base64 = String(value).replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - base64.length % 4) % 4);
    const binary = atob(padded);
    return Uint8Array.from(binary, char => char.charCodeAt(0));
  }

  function randomToken(size = 32) {
    return bytesToBase64Url(crypto.getRandomValues(new Uint8Array(size)));
  }

  function stable(value) {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
    }
    return value;
  }

  function canonical(value) {
    return JSON.stringify(stable(value));
  }

  async function digest(value) {
    const bytes = typeof value === 'string' ? encoder.encode(value) : value;
    return bytesToBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  }

  async function hmac(secret, value) {
    const key = await crypto.subtle.importKey('raw', base64UrlToBytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(typeof value === 'string' ? value : canonical(value)));
    return bytesToBase64Url(new Uint8Array(signature));
  }

  async function verifyHmac(secret, signature, value) {
    try {
      const key = await crypto.subtle.importKey('raw', base64UrlToBytes(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
      return await crypto.subtle.verify('HMAC', key, base64UrlToBytes(signature), encoder.encode(typeof value === 'string' ? value : canonical(value)));
    } catch {
      return false;
    }
  }

  async function generateSigningKey() {
    return crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  }

  async function exportPublicKey(key) {
    return crypto.subtle.exportKey('jwk', key);
  }

  async function importPublicKey(jwk) {
    return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
  }

  async function sign(privateKey, value) {
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, encoder.encode(typeof value === 'string' ? value : canonical(value)));
    return bytesToBase64Url(new Uint8Array(signature));
  }

  async function verify(publicKey, signature, value) {
    try {
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, base64UrlToBytes(signature), encoder.encode(typeof value === 'string' ? value : canonical(value)));
    } catch {
      return false;
    }
  }

  function parseMessage(raw) {
    if (typeof raw !== 'string' || raw.length > 1024 * 1024) return null;
    try {
      const value = JSON.parse(raw);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  globalThis.PWHDRemoteProtocol = Object.freeze({
    encoder, decoder, bytesToBase64Url, base64UrlToBytes, randomToken,
    canonical, digest, hmac, verifyHmac, generateSigningKey, exportPublicKey,
    importPublicKey, sign, verify, parseMessage
  });
})();
