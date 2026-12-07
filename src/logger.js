const { logging, jwtSecret, db, factory, metrics } = require('./config.js');

const enabled = Boolean(logging?.endpointUrl && logging.accountId && logging.apiKey);
const secrets = [logging?.apiKey, metrics?.apiKey, jwtSecret, db?.connection?.password, factory?.apiKey]
  .filter((value) => typeof value === 'string' && value.length > 0);
const confidential = /password|passwd|passphrase|token|secret|authorization|cookie|apikey|privatekey|credential|email|(^|_)jwt($|_)|^name$|^stack$|^config$|^example$/i;
const maxQueuedEntries = 500;
const queue = [];

function cleanText(value) {
  for (const secret of secrets) {
    value = value.replaceAll(secret, '[redacted]');
  }
  return value
    .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/gi, '[redacted]')
    .replace(/\b(?:glc_|glsa_|gh[pousr]_)[\w-]+/g, '[redacted]')
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+\b/g, '[redacted]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[redacted]')
    .replace(/(https?:\/\/[^\s"'?#]+)[?#][^\s"']+/gi, '$1')
    .slice(0, 1000);
}

function sanitizeField(key, value, depth) {
  if (confidential.test(key.replace(/[-_]/g, ''))) {
    return '[redacted]';
  }
  return sanitize(value, depth + 1);
}

function sanitize(value, depth = 0) {
  if (typeof value === 'string') {
    return cleanText(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth >= 6) {
    return '[truncated]';
  }
  if (Array.isArray(value)) {
    return value.slice(0, 30).map((item) => sanitize(item, depth + 1));
  }
  return Object.fromEntries(Object.entries(value).slice(0, 40).map(([key, item]) => [
    cleanText(key),
    key === 'hasAuthorization' && typeof item === 'boolean' ? item : sanitizeField(key, item, depth),
  ]));
}

function log(type, fields, level = 'info') {
  if (!enabled || queue.length >= maxQueuedEntries) {
    return;
  }
  const line = JSON.stringify(sanitize(fields));
  const timestamp = String(BigInt(Date.now()) * 1_000_000n);
  queue.push({ type, level, value: [timestamp, line.length <= 16_000 ? line : JSON.stringify({ truncated: true })] });
}

function parseResponse(body) {
  if (typeof body === 'string') {
    try {
      return JSON.parse(body);
    } catch {
      return '[non-JSON response]';
    }
  }
  return Buffer.isBuffer(body) ? '[binary response]' : body;
}

function httpLogger(req, res, next) {
  if (!enabled) {
    return next();
  }
  let responseBody;
  const send = res.send;
  res.send = function (body) {
    responseBody = parseResponse(body);
    return send.apply(this, arguments);
  };
  res.once('finish', () => {
    if (res.statusCode >= 500 && responseBody && typeof responseBody === 'object') {
      responseBody = { ...responseBody, message: '[redacted]' };
    }
    log('http-req', {
      method: req.method,
      path: req.originalUrl.split('?')[0],
      statusCode: res.statusCode,
      hasAuthorization: Boolean(req.headers.authorization),
      userId: req.user?.id ?? null,
      requestBody: req.body ?? null,
      responseBody: responseBody ?? null,
    }, res.statusCode >= 500 ? 'error' : res.statusCode >= 400 ? 'warn' : 'info');
  });
  next();
}

function logSql(sql) {
  log('db-query', { sql: sql.replace(/'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*"/g, '?') });
}

function logException(error, context) {
  log('exception', { context, errorType: error?.name, code: error?.code, statusCode: error?.statusCode ?? 500 }, 'error');
}

function startLogReporter() {
  if (!enabled) {
    return;
  }
  let sending = false;
  const timer = setInterval(async () => {
    if (sending || !queue.length) {
      return;
    }
    sending = true;
    const streams = new Map();
    for (const { type, level, value } of queue.splice(0, 100)) {
      const key = `${type}:${level}`;
      if (!streams.has(key)) {
        streams.set(key, { stream: { component: 'jwt-pizza-service', source: logging.source, type, level }, values: [] });
      }
      streams.get(key).values.push(value);
    }
    try {
      const response = await fetch(logging.endpointUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${logging.accountId}:${logging.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ streams: [...streams.values()] }),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        console.error(`Loki log request failed with HTTP ${response.status}`);
      }
      await response.body?.cancel();
    } catch {
      console.error('Could not send logs to Loki');
    } finally {
      sending = false;
    }
  }, 3_000);
  timer.unref();
}

module.exports = { log, logSql, logException, httpLogger, startLogReporter };
