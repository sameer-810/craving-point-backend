'use strict';

const net = require('net');

/** Use Express's proxy-aware IP. Do not parse the leftmost forwarded header directly. */
function clientIp(req) {
  const ip = String(req.ip || '');
  if (net.isIP(ip)) return ip;

  const remoteAddress = String(req.socket?.remoteAddress || '');
  return net.isIP(remoteAddress) ? remoteAddress : 'unknown';
}

module.exports = clientIp;
