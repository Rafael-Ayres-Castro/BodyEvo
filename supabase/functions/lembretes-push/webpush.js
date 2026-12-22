/* Web Push (RFC 8030, 8291 e 8292) só com WebCrypto: roda igual no Deno (Edge Function) e no Node 20+.
   cifrar() monta o corpo aes128gcm; vapid() assina o cabeçalho Authorization; enviarPush() junta os dois. */

const te = new TextEncoder();

export function b64uEnc(bytes) {
  let s = '';
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64uDec(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(s + '==='.slice((s.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function juntar(...partes) {
  const out = new Uint8Array(partes.reduce((t, p) => t + p.length, 0));
  let i = 0;
  for (const p of partes) { out.set(p, i); i += p.length; }
  return out;
}

async function hkdf(salt, ikm, info, bytes) {
  const chave = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, chave, bytes * 8));
}

/** Corpo cifrado (Content-Encoding: aes128gcm) para a inscrição p256dh/auth do navegador. */
export async function cifrar(conteudo, p256dh, auth) {
  // Um registro de 4096 bytes: cabe o conteúdo + 1 byte de delimitador + 16 da etiqueta do GCM.
  if (conteudo.length > 4096 - 17) throw new Error('Mensagem grande demais para uma notificação');
  const uaPub = b64uDec(p256dh);
  const segredo = b64uDec(auth);
  const meu = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', meu.publicKey));
  const dele = await crypto.subtle.importKey('raw', uaPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: dele }, meu.privateKey, 256));
  const ikm = await hkdf(segredo, ecdh, juntar(te.encode('WebPush: info\0'), uaPub, asPub), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, te.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, te.encode('Content-Encoding: nonce\0'), 12);
  const chave = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // Um registro só: conteúdo + delimitador 0x02 (último registro).
  const cifrado = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, chave, juntar(conteudo, new Uint8Array([2]))));
  const cab = new Uint8Array(21);
  cab.set(salt, 0);
  new DataView(cab.buffer).setUint32(16, 4096);
  cab[20] = asPub.length;
  return juntar(cab, asPub, cifrado);
}

/** Cabeçalho Authorization com o JWT VAPID (ES256) para a origem do serviço de push. */
export async function vapid(endpoint, chaves, contato) {
  const cab = b64uEnc(te.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const corpo = b64uEnc(te.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: contato,
  })));
  const priv = await crypto.subtle.importKey('jwk', chaves.privateJwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const assinatura = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, priv, te.encode(`${cab}.${corpo}`)));
  return `vapid t=${cab}.${corpo}.${b64uEnc(assinatura)}, k=${chaves.publicKey}`;
}

/** Envia uma notificação. Devolve { status, texto }: 404/410 = inscrição morta (apagar). */
export async function enviarPush(inscricao, mensagem, chaves, { contato, ttl = 120, urgencia = 'high' } = {}) {
  const corpo = await cifrar(te.encode(JSON.stringify(mensagem)), inscricao.p256dh, inscricao.auth);
  const r = await fetch(inscricao.endpoint, {
    method: 'POST',
    headers: {
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(ttl),
      Urgency: urgencia,
      Authorization: await vapid(inscricao.endpoint, chaves, contato),
    },
    body: corpo,
  });
  return { status: r.status, texto: r.ok ? '' : (await r.text()).slice(0, 300) };
}
