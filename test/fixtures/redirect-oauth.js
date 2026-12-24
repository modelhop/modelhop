// Preloaded into the proxy under test: sends OAuth refreshes to a local server.
const http = require('http');
const https = require('https');

const realRequest = https.request;
https.request = (options, callback) => {
  if (options.hostname !== 'platform.claude.com') return realRequest(options, callback);
  return http.request({ ...options, hostname: '127.0.0.1', port: process.env.FAKE_OAUTH_PORT }, callback);
};
