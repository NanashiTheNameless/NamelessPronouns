(() => {
  const STALL_MS = 30000;
  const MESSAGES = {
    rate_limited: 'Too many passkey attempts. Wait a few minutes and try again.',
    no_credentials: 'No passkey is registered for this account. Use another method.',
    invalid_state: 'This step has expired. Reload the page and try again.',
    cancelled: 'The passkey request was cancelled or timed out. Try again or use another method.',
    duplicate: 'This device already holds a passkey for your account.',
    unavailable: 'Passkeys are not available right now. Try again or use another method.',
    stalled: 'Your browser has not finished the passkey request. Try again or use another method.',
  };

  function toBytes(value) {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    throw new TypeError('Expected binary data.');
  }

  function base64urlEncode(value) {
    const bytes = toBytes(value);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function base64urlDecode(text) {
    if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(text)) throw new TypeError('Invalid base64url text.');
    const plain = text.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
    if (plain.length % 4 === 1) throw new TypeError('Invalid base64url length.');
    const binary = atob(plain + '='.repeat((4 - (plain.length % 4)) % 4));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes.buffer;
  }

  function descriptors(list) {
    if (!Array.isArray(list)) return list;
    return list.map((item) => ({ ...item, id: base64urlDecode(item.id) }));
  }

  function decodeCreationOptions(json) {
    const options = { ...json, challenge: base64urlDecode(json.challenge), user: { ...json.user, id: base64urlDecode(json.user.id) } };
    if (json.excludeCredentials !== undefined) options.excludeCredentials = descriptors(json.excludeCredentials);
    return options;
  }

  function decodeRequestOptions(json) {
    const options = { ...json, challenge: base64urlDecode(json.challenge) };
    if (json.allowCredentials !== undefined) options.allowCredentials = descriptors(json.allowCredentials);
    return options;
  }

  function parseCreationOptions(json) {
    const native = window.PublicKeyCredential?.parseCreationOptionsFromJSON;
    if (typeof native === 'function') {
      try {
        return native.call(window.PublicKeyCredential, json);
      } catch {
        return decodeCreationOptions(json);
      }
    }
    return decodeCreationOptions(json);
  }

  function parseRequestOptions(json) {
    const native = window.PublicKeyCredential?.parseRequestOptionsFromJSON;
    if (typeof native === 'function') {
      try {
        return native.call(window.PublicKeyCredential, json);
      } catch {
        return decodeRequestOptions(json);
      }
    }
    return decodeRequestOptions(json);
  }

  function serializeCredential(credential) {
    const response = credential.response;
    const json = {
      id: credential.id,
      rawId: base64urlEncode(credential.rawId),
      type: credential.type,
      clientExtensionResults: typeof credential.getClientExtensionResults === 'function' ? credential.getClientExtensionResults() : {},
      response: { clientDataJSON: base64urlEncode(response.clientDataJSON) },
    };
    if (credential.authenticatorAttachment) json.authenticatorAttachment = credential.authenticatorAttachment;
    if (response.attestationObject) {
      json.response.attestationObject = base64urlEncode(response.attestationObject);
      json.response.transports = typeof response.getTransports === 'function' ? response.getTransports() : [];
      if (typeof response.getAuthenticatorData === 'function') json.response.authenticatorData = base64urlEncode(response.getAuthenticatorData());
      if (typeof response.getPublicKeyAlgorithm === 'function') json.response.publicKeyAlgorithm = response.getPublicKeyAlgorithm();
      if (typeof response.getPublicKey === 'function') {
        const key = response.getPublicKey();
        if (key) json.response.publicKey = base64urlEncode(key);
      }
    } else {
      json.response.authenticatorData = base64urlEncode(response.authenticatorData);
      json.response.signature = base64urlEncode(response.signature);
      if (response.userHandle) json.response.userHandle = base64urlEncode(response.userHandle);
    }
    return json;
  }

  function credentialToJSON(credential) {
    if (typeof credential.toJSON === 'function') {
      try {
        return credential.toJSON();
      } catch {
        return serializeCredential(credential);
      }
    }
    return serializeCredential(credential);
  }

  function supported() {
    return typeof window.PublicKeyCredential === 'function' && !!navigator.credentials;
  }

  function safeRedirect(target) {
    return typeof target === 'string' && target.startsWith('/') && !target.startsWith('//') && !target.startsWith('/\\') ? target : null;
  }

  class PasskeyProblem extends Error {
    constructor(code, redirect) {
      super(code);
      this.code = code;
      this.redirect = redirect;
    }
  }

  async function fetchOptions(url, csrf, signal) {
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (csrf) headers['X-CSRF-Token'] = csrf;
    let response;
    try {
      response = await fetch(url, { method: 'POST', headers, body: '{}', credentials: 'same-origin', signal });
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      throw new PasskeyProblem('unavailable');
    }
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok || !body || !body.publicKey) {
      const code = body && typeof body.error === 'string' ? body.error : (response.status === 429 ? 'rate_limited' : 'unavailable');
      throw new PasskeyProblem(code, body ? safeRedirect(body.redirect) : null);
    }
    return body.publicKey;
  }

  function messageFor(error, mode) {
    if (error instanceof PasskeyProblem) return MESSAGES[error.code] || MESSAGES.unavailable;
    if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') return MESSAGES.cancelled;
    if (mode === 'register' && error?.name === 'InvalidStateError') return MESSAGES.duplicate;
    return MESSAGES.unavailable;
  }

  function formFor(element) {
    if (element instanceof HTMLFormElement) return element;
    return element.form || element.closest('form');
  }

  function statusFor(element) {
    const scope = element.closest('[data-passkey]') || formFor(element);
    return scope?.querySelector('[data-passkey-status]') || document.querySelector('[data-passkey-status]');
  }

  function say(element, text) {
    const status = statusFor(element);
    if (status) status.textContent = text;
  }

  function fieldFor(element, form) {
    const name = element.dataset.passkeyField;
    if (!name || !form) return null;
    return form.querySelector(`input[name="${CSS.escape(name)}"]`);
  }

  let conditional = null;
  let attempt = 0;
  let busy = false;
  let submitted = false;

  function abortConditional() {
    if (conditional) {
      conditional.abort();
      conditional = null;
    }
  }

  function optionalFields(form) {
    return Array.from(form.querySelectorAll('[data-passkey-optional]'));
  }

  function finish(element, form, field, credential) {
    field.value = JSON.stringify(credentialToJSON(credential));
    submitted = true;
    say(element, '');
    const optional = optionalFields(form);
    optional.forEach((input) => { input.disabled = true; });
    if (element.type === 'submit' || form.hasAttribute('data-passkey-login') || element === form) {
      form.submit();
    } else {
      form.requestSubmit();
    }
  }

  function release(element) {
    busy = false;
    if ('disabled' in element) element.disabled = false;
  }

  async function ceremony(element) {
    if (busy) return;
    const form = formFor(element);
    const field = fieldFor(element, form);
    const url = element.dataset.passkeyOptions;
    const mode = element.dataset.passkeyMode || 'authenticate';
    if (!form || !field || !url) return;
    abortConditional();
    attempt += 1;
    const current = attempt;
    field.value = '';
    busy = true;
    if ('disabled' in element) element.disabled = true;
    say(element, '');
    // A browser can leave the request pending forever. Allow a retry, but still
    // accept a late answer because a slow prompt may still be open.
    const stall = setTimeout(() => {
      if (current !== attempt) return;
      release(element);
      say(element, MESSAGES.stalled);
    }, STALL_MS);
    try {
      const json = await fetchOptions(url, element.dataset.csrf);
      if (current !== attempt) return;
      const credential = mode === 'register'
        ? await navigator.credentials.create({ publicKey: parseCreationOptions(json) })
        : await navigator.credentials.get({ publicKey: parseRequestOptions(json) });
      if (current !== attempt) return;
      if (!credential) throw new PasskeyProblem('unavailable');
      finish(element, form, field, credential);
    } catch (error) {
      if (current !== attempt) return;
      if (error instanceof PasskeyProblem && error.code === 'reauth_required' && error.redirect) {
        window.location.assign(error.redirect);
        return;
      }
      say(element, messageFor(error, mode));
    } finally {
      clearTimeout(stall);
      if (current === attempt) release(element);
    }
  }

  async function startConditional(element) {
    const form = formFor(element);
    const field = fieldFor(element, form);
    const url = element.dataset.passkeyOptions;
    if (!form || !field || !url) return;
    const check = window.PublicKeyCredential.isConditionalMediationAvailable;
    if (typeof check !== 'function') return;
    let available = false;
    try {
      available = await check.call(window.PublicKeyCredential);
    } catch {
      available = false;
    }
    if (available !== true) return;
    const controller = new AbortController();
    abortConditional();
    conditional = controller;
    try {
      const json = await fetchOptions(url, element.dataset.csrf, controller.signal);
      if (controller.signal.aborted) return;
      const credential = await navigator.credentials.get({
        mediation: 'conditional',
        signal: controller.signal,
        publicKey: parseRequestOptions(json),
      });
      if (controller.signal.aborted || !credential) return;
      conditional = null;
      finish(element, form, field, credential);
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') return;
      if (error instanceof PasskeyProblem && error.code === 'rate_limited') say(element, messageFor(error, 'conditional'));
    } finally {
      if (conditional === controller) conditional = null;
    }
  }

  function guardOptional(element, form) {
    const optional = optionalFields(form);
    if (!optional.length) return true;
    optional.forEach((input) => { input.disabled = true; });
    const valid = form.reportValidity();
    optional.forEach((input) => { input.disabled = false; });
    return valid;
  }

  function starters() {
    return document.querySelectorAll('[data-passkey-options][data-passkey-field]');
  }

  // Browsers can bring a page back with used responses and disabled controls.
  function restore(event) {
    if (event.persisted) {
      attempt += 1;
      busy = false;
      submitted = false;
      abortConditional();
    } else if (busy || submitted) {
      return;
    }
    starters().forEach((element) => {
      const form = formFor(element);
      const field = fieldFor(element, form);
      if (field) field.value = '';
      if (form) optionalFields(form).forEach((input) => { input.disabled = false; });
      if ('disabled' in element) element.disabled = false;
      say(element, '');
      if (event.persisted && element.dataset.passkeyMode === 'conditional') startConditional(element);
    });
  }

  function init() {
    if (!supported()) return;
    document.querySelectorAll('[data-passkey][hidden]').forEach((element) => element.removeAttribute('hidden'));
    window.addEventListener('pageshow', restore);
    starters().forEach((element) => {
      const mode = element.dataset.passkeyMode || 'authenticate';
      if (mode === 'conditional') {
        startConditional(element);
        return;
      }
      if (mode !== 'authenticate' && mode !== 'register') return;
      const form = formFor(element);
      if (!form) return;
      if (element.type === 'submit') {
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          ceremony(element);
        });
      } else {
        element.addEventListener('click', (event) => {
          event.preventDefault();
          if (!guardOptional(element, form)) return;
          ceremony(element);
        });
      }
    });
  }

  window.NPPasskeys = Object.freeze({
    base64urlEncode,
    base64urlDecode,
    decodeCreationOptions,
    decodeRequestOptions,
    parseCreationOptions,
    parseRequestOptions,
    serializeCredential,
    credentialToJSON,
    supported,
    messages: MESSAGES,
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
