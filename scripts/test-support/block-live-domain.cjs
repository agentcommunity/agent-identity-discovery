// Test-only preload (node --require). Logs and refuses every attempt to reach agentcommunity.org
// through DNS (callback, promise and Resolver forms, and raw UDP packets), fetch, http(s) or a socket.
// Attempts are appended to the file named by BLOCK_LOG, one "<kind> <target>" per line.
const fs = require('node:fs');
const dns = require('node:dns');
const dgram = require('node:dgram');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const blockedDomain = 'agentcommunity.org';

// The domain itself and its subdomains, never a look-alike such as notagentcommunity.org or
// agentcommunity.org.example.com.
function isBlockedHost(host) {
  const name = String(host ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  return name === blockedDomain || name.endsWith(`.${blockedDomain}`);
}

function hostOfUrl(text) {
  try {
    return new URL(String(text)).hostname;
  } catch {
    return '';
  }
}

// DNS wire form: length-prefixed labels, so "agentcommunity.org" is 0x0e "agentcommunity" 0x03 "org".
// The length byte before the label stops "notagentcommunity.org" matching, and the name must end
// there (root label or a compression pointer), so "agentcommunity.org.example.com" does not match.
const blockedWire = /\x0eagentcommunity\x03org(?:\x00|[\xc0-\xff]|$)/i;

function log(kind, target) {
  fs.appendFileSync(process.env.BLOCK_LOG, `${kind} ${String(target).slice(0, 200)}\n`);
}

function refuse(kind, target) {
  log(kind, target);
  return Object.assign(new Error(`blocked ${kind} ${target}`), { code: 'ENOTFOUND' });
}

function wrapNameMethods(holder, label, promiseForm) {
  const names = ['lookup', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname', 'resolveMx', 'resolveNs', 'resolveSrv', 'resolveTxt'];
  for (const name of names) {
    const original = holder[name];
    if (typeof original !== 'function') continue;
    holder[name] = function (host, ...rest) {
      if (!isBlockedHost(host)) return original.call(this, host, ...rest);
      const error = refuse(`${label}.${name}`, host);
      if (promiseForm) return Promise.reject(error);
      const callback = rest[rest.length - 1];
      if (typeof callback === 'function') process.nextTick(callback, error);
      return undefined;
    };
  }
}

wrapNameMethods(dns, 'dns', false);
wrapNameMethods(dns.promises, 'dns.promises', true);
wrapNameMethods(dns.Resolver.prototype, 'Resolver', false);
wrapNameMethods(dns.promises.Resolver.prototype, 'promises.Resolver', true);

const send = dgram.Socket.prototype.send;
dgram.Socket.prototype.send = function (message, ...rest) {
  const chunks = Array.isArray(message) ? message : [message];
  const text = chunks.map((chunk) => (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('latin1'))).join('');
  if (blockedWire.test(text)) {
    throw refuse('dgram.send', blockedDomain);
  }
  return send.call(this, message, ...rest);
};

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // net.connect() hands over normalized arguments: [options, callback].
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (options && typeof options === 'object' && isBlockedHost(options.host)) {
    throw refuse('net.connect', options.host);
  }
  return connect.apply(this, args);
};

// The SDK's dns-query library reaches public resolvers over DNS-over-HTTPS (not UDP): the DNS packet
// travels in the request body (POST) or base64url in the "dns" query parameter (GET).
function packetInPath(path) {
  const match = /[?&]dns=([A-Za-z0-9_-]+)/.exec(String(path ?? ''));
  return match ? Buffer.from(match[1], 'base64url').toString('latin1') : '';
}

for (const [label, module] of [['http', http], ['https', https]]) {
  for (const name of ['request', 'get']) {
    const original = module[name];
    module[name] = function (input, ...rest) {
      const isText = typeof input === 'string' || input instanceof URL;
      const path = isText ? String(input) : (input?.path ?? '');
      const host = isText ? hostOfUrl(path) : (input?.hostname ?? input?.host ?? '');
      const target = isText ? path : `${host}${path}`;
      // request(url, options, callback): the options may name the host instead.
      const override = isText && rest[0] && typeof rest[0] === 'object' ? (rest[0].hostname ?? rest[0].host) : undefined;
      if (isBlockedHost(host) || isBlockedHost(override) || blockedWire.test(packetInPath(path))) {
        throw refuse(`${label}.${name}`, target);
      }
      return original.call(this, input, ...rest);
    };
  }
}

for (const method of ['write', 'end']) {
  const original = http.ClientRequest.prototype[method];
  http.ClientRequest.prototype[method] = function (chunk, ...rest) {
    if (chunk && typeof chunk !== 'function' && blockedWire.test(Buffer.from(chunk).toString('latin1'))) {
      const error = refuse(`http.ClientRequest.${method}`, `dns-packet for ${blockedDomain}`);
      this.destroy(error);
      return false;
    }
    return original.call(this, chunk, ...rest);
  };
}

const realFetch = globalThis.fetch;
globalThis.fetch = function (input, ...rest) {
  const url = typeof input === 'string' ? input : (input?.url ?? String(input));
  if (isBlockedHost(hostOfUrl(url))) return Promise.reject(refuse('fetch', url));
  return realFetch.call(this, input, ...rest);
};
