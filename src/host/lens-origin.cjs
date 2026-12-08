// Preloaded into this invocation's pinned Lens browser bridge only.
const http = require('node:http');
const net = require('node:net');

const approvedPort = Number(process.env.KUJO_OPENCLAW_LENS_PORT);
const originalConnect = net.Socket.prototype.connect;
const originalRequest = http.request;
function allowed(options) {
  return options && !options.path && !options.socketPath &&
    (options.hostname ?? options.host) === '127.0.0.1' &&
    Number(options.port) === approvedPort;
}

net.Socket.prototype.connect = function scopedConnect(...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (!allowed(options)) {
    queueMicrotask(() => this.destroy(new Error('Connection outside the approved Lens origin')));
    return this;
  }
  return originalConnect.apply(this, args);
};
net.connect = () => {
  const refused = new net.Socket();
  queueMicrotask(() => refused.destroy(new Error('Lens capture does not permit CONNECT or websocket tunnels')));
  return refused;
};
http.request = function scopedRequest(options, ...args) {
  const permitted = options && !options.socketPath &&
    (options.hostname ?? options.host) === '127.0.0.1' &&
    Number(options.port) === approvedPort &&
    ['GET', 'HEAD'].includes(String(options.method ?? 'GET').toUpperCase()) &&
    !options.headers?.upgrade;
  if (!permitted) {
    const refused = originalRequest({ hostname: '127.0.0.1', port: 1, path: '/', agent: false }, ...args);
    // The socket guard denies even this fallback before any connection opens.
    return refused;
  }
  return originalRequest.call(this, options, ...args);
};

// The browser proxy admits HTTP traffic. Disable transports that can use
// direct UDP sockets without passing through that proxy.
const { chromium } = require('playwright-core');
const launch = chromium.launch.bind(chromium);
chromium.launch = (options = {}) => launch({ ...options, args: [
  ...(options.args ?? []), '--disable-quic',
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
] });
