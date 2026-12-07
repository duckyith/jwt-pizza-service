const os = require('node:os');
const { performance } = require('node:perf_hooks');
const { metrics: config } = require('./config.js');

const reportInterval = 15_000;
const activeWindow = 60_000;
const startedAt = unixNano();
const methods = ['GET', 'PUT', 'POST', 'DELETE'];
const requests = new Map(methods.map((method) => [method, 0]));
const authAttempts = { success: 0, failure: 0 };
const activeUsers = new Map();
const serviceLatency = { count: 0, milliseconds: 0 };
const factoryLatency = { count: 0, milliseconds: 0 };
let requestTotal = 0;
let pizzasSold = 0;
let pizzaFailures = 0;
let revenue = 0;

function unixNano() {
  return String(BigInt(Date.now()) * 1_000_000n);
}

function recordLatency(latency, start) {
  latency.count += 1;
  latency.milliseconds += performance.now() - start;
}

function trackRequest(req, res, next) {
  const start = performance.now();
  res.once('finish', () => {
    requestTotal += 1;
    if (requests.has(req.method)) {
      requests.set(req.method, requests.get(req.method) + 1);
    }
    if (req.user?.id != null) {
      activeUsers.set(req.user.id, Date.now());
    }
    recordLatency(serviceLatency, start);
  });
  next();
}

function trackAuthentication(req, res, next) {
  res.once('finish', () => {
    const outcome = res.statusCode < 400 ? 'success' : 'failure';
    authAttempts[outcome] += 1;
  });
  next();
}

function recordPizzaCreation(start, success, items = []) {
  recordLatency(factoryLatency, start);
  if (!success) {
    pizzaFailures += 1;
    return;
  }
  pizzasSold += items.length;
  for (const item of items) {
    const price = Number(item.price);
    if (Number.isFinite(price) && price >= 0) {
      revenue += price;
    }
  }
}

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    idle += cpu.times.idle;
    total += Object.values(cpu.times).reduce((sum, time) => sum + time, 0);
  }
  return { idle, total };
}

function buildPayload(cpuPercent) {
  const now = Date.now();
  for (const [id, lastSeen] of activeUsers) {
    if (now - lastSeen >= activeWindow) {
      activeUsers.delete(id);
    }
  }

  const timeUnixNano = unixNano();
  function metric(name, unit, values, cumulative = true) {
    const dataPoints = values.map(([value, labels = {}]) => ({
      attributes: Object.entries({ source: config.source, ...labels }).map(([key, stringValue]) => ({ key, value: { stringValue } })),
      timeUnixNano,
      asDouble: value,
      ...(cumulative ? { startTimeUnixNano: startedAt } : {}),
    }));
    if (!cumulative) {
      return { name, unit, gauge: { dataPoints } };
    }
    return { name, unit, sum: { aggregationTemporality: 2, isMonotonic: true, dataPoints } };
  }

  const totalMemory = os.totalmem();
  const memoryPercent = 100 * (totalMemory - os.freemem()) / totalMemory;
  const metrics = [
    metric('http_requests', '1', [[requestTotal]]),
    metric('http_requests_by_method', '1', [...requests].map(([method, count]) => [count, { method }])),
    metric('auth_attempts', '1', Object.entries(authAttempts).map(([outcome, count]) => [count, { outcome }])),
    metric('active_users', '1', [[activeUsers.size]], false),
    metric('cpu', '%', [[cpuPercent]], false),
    metric('memory', '%', [[memoryPercent]], false),
    metric('pizzas_sold', '1', [[pizzasSold]]),
    metric('pizza_creation_failures', '1', [[pizzaFailures]]),
    metric('pizza_revenue', '1', [[revenue]]),
    metric('service_latency_milliseconds', '1', [[serviceLatency.milliseconds]]),
    metric('service_latency_samples', '1', [[serviceLatency.count]]),
    metric('pizza_creation_latency_milliseconds', '1', [[factoryLatency.milliseconds]]),
    metric('pizza_creation_latency_samples', '1', [[factoryLatency.count]]),
  ];
  return { resourceMetrics: [{ scopeMetrics: [{ scope: { name: 'jwt-pizza-service' }, metrics }] }] };
}

function startMetricsReporter() {
  if (!config?.endpointUrl || !config.accountId || !config.apiKey) {
    return;
  }
  let previous = cpuTimes();
  const timer = setInterval(async () => {
    const current = cpuTimes();
    const elapsed = current.total - previous.total;
    const cpuPercent = elapsed > 0 ? 100 * (1 - (current.idle - previous.idle) / elapsed) : 0;
    previous = current;

    try {
      const response = await fetch(config.endpointUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.accountId}:${config.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildPayload(cpuPercent)),
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) {
        console.error(`Grafana metrics request failed with HTTP ${response.status}`);
      }
      await response.body?.cancel();
    } catch {
      console.error('Could not send metrics to Grafana');
    }
  }, reportInterval);
  timer.unref();
}

module.exports = { trackRequest, trackAuthentication, recordPizzaCreation, startMetricsReporter };
