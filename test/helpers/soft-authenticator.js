import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
function head(major, length) {
  if (length < 24) return Buffer.from([(major << 5) | length]);
  if (length < 0x100) return Buffer.from([(major << 5) | 24, length]);
  if (length < 0x10000) {
    const buf = Buffer.alloc(3);
    buf[0] = (major << 5) | 25;
    buf.writeUInt16BE(length, 1);
    return buf;
  }
  const buf = Buffer.alloc(5);
  buf[0] = (major << 5) | 26;
  buf.writeUInt32BE(length, 1);
  return buf;
}
export function cborEncode(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new Error('only integers are supported');
    return value >= 0 ? head(0, value) : head(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value, 'utf8');
    return Buffer.concat([head(3, bytes.length), bytes]);
  }
  if (value instanceof Uint8Array) {
    const bytes = Buffer.from(value);
    return Buffer.concat([head(2, bytes.length), bytes]);
  }
  if (Array.isArray(value)) {
    return Buffer.concat([head(4, value.length), ...value.map(cborEncode)]);
  }
  if (value instanceof Map) {
    const parts = [head(5, value.size)];
    for (const [k, v] of value) parts.push(cborEncode(k), cborEncode(v));
    return Buffer.concat(parts);
  }
  if (value && typeof value === 'object') return cborEncode(new Map(Object.entries(value)));
  throw new Error(`cannot encode ${typeof value}`);
}
const sha256 = (data) => createHash('sha256').update(data).digest();
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_BE = 0x08;
const FLAG_BS = 0x10;
const FLAG_AT = 0x40;
function flagsByte({ up = true, uv = true, be = false, bs = false, at = false }) {
  return (up ? FLAG_UP : 0) | (uv ? FLAG_UV : 0) | (be ? FLAG_BE : 0) | (bs ? FLAG_BS : 0) | (at ? FLAG_AT : 0);
}
function counterBytes(n) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32BE(n >>> 0, 0);
  return buf;
}
function coseKey(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  return cborEncode(new Map([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, Buffer.from(jwk.x, 'base64url')],
    [-3, Buffer.from(jwk.y, 'base64url')],
  ]));
}
export function createSoftAuthenticator({ origin, rpID, backupEligible = false, backupState = false, transports = ['internal', 'hybrid'] } = {}) {
  const credentials = new Map();
  const aaguid = Buffer.alloc(16);
  function register(optionsJSON, overrides = {}) {
    const effectiveRpID = overrides.rpID ?? optionsJSON.rp?.id ?? rpID;
    const exclude = new Set((optionsJSON.excludeCredentials || []).map((c) => c.id));
    let cred;
    if (overrides.reuseCredentialId) {
      cred = credentials.get(overrides.reuseCredentialId);
      if (!cred) throw new Error('unknown credential to reuse');
    } else {
      for (const id of exclude) {
        if (credentials.has(id)) throw new Error('InvalidStateError: credential already registered');
      }
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const rawId = randomBytes(16);
      cred = {
        id: b64u(rawId),
        rawId,
        privateKey,
        publicKey,
        rpID: effectiveRpID,
        userHandle: optionsJSON.user.id,
        counter: 0,
        backupEligible: overrides.backupEligible ?? backupEligible,
        backupState: overrides.backupState ?? backupState,
      };
      credentials.set(cred.id, cred);
    }
    const authData = Buffer.concat([
      sha256(effectiveRpID),
      Buffer.from([flagsByte({
        up: overrides.up ?? true,
        uv: overrides.uv ?? true,
        be: cred.backupEligible,
        bs: cred.backupState,
        at: true,
      })]),
      counterBytes(overrides.counter ?? cred.counter),
      aaguid,
      Buffer.from([cred.rawId.length >> 8, cred.rawId.length & 0xff]),
      cred.rawId,
      coseKey(cred.publicKey),
    ]);
    const clientData = Buffer.from(JSON.stringify({
      type: overrides.type ?? 'webauthn.create',
      challenge: overrides.challenge ?? optionsJSON.challenge,
      origin: overrides.origin ?? origin,
      crossOrigin: false,
    }), 'utf8');
    const attestationObject = cborEncode(new Map([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ]));
    return {
      id: cred.id,
      rawId: cred.id,
      type: 'public-key',
      response: {
        clientDataJSON: b64u(clientData),
        attestationObject: b64u(attestationObject),
        transports: [...transports],
      },
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }
  function pick(optionsJSON, credentialId) {
    if (credentialId) {
      const cred = credentials.get(credentialId);
      if (!cred) throw new Error('unknown credential');
      return cred;
    }
    const allowed = (optionsJSON.allowCredentials || []).map((c) => c.id);
    if (allowed.length) {
      const match = allowed.find((id) => credentials.has(id));
      if (!match) throw new Error('NotAllowedError: no matching credential');
      return credentials.get(match);
    }
    const effectiveRpID = optionsJSON.rpId ?? rpID;
    const match = [...credentials.values()].find((c) => c.rpID === effectiveRpID);
    if (!match) throw new Error('NotAllowedError: no discoverable credential');
    return match;
  }
  function assert(optionsJSON, overrides = {}) {
    const cred = pick(optionsJSON, overrides.credentialId);
    if (overrides.counter != null) cred.counter = overrides.counter;
    else cred.counter += 1;
    const authData = Buffer.concat([
      sha256(overrides.rpID ?? cred.rpID),
      Buffer.from([flagsByte({
        up: overrides.up ?? true,
        uv: overrides.uv ?? true,
        be: cred.backupEligible,
        bs: cred.backupState,
      })]),
      counterBytes(cred.counter),
    ]);
    const clientData = Buffer.from(JSON.stringify({
      type: overrides.type ?? 'webauthn.get',
      challenge: overrides.challenge ?? optionsJSON.challenge,
      origin: overrides.origin ?? origin,
      crossOrigin: false,
    }), 'utf8');
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), cred.privateKey);
    const userHandle = overrides.userHandle === undefined ? cred.userHandle : overrides.userHandle;
    const response = {
      clientDataJSON: b64u(clientData),
      authenticatorData: b64u(authData),
      signature: b64u(signature),
    };
    if (userHandle != null) response.userHandle = userHandle;
    return {
      id: cred.id,
      rawId: cred.id,
      type: 'public-key',
      response,
      clientExtensionResults: {},
      authenticatorAttachment: 'platform',
    };
  }
  function setCounter(id, n) {
    const cred = credentials.get(id);
    if (!cred) throw new Error('unknown credential');
    cred.counter = n;
  }
  return { register, assert, setCounter, credentials };
}
