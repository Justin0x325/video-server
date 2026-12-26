// SPDX-License-Identifier: GPL-3.0-only
'use strict';

const { requestContext, throwIfAborted, RATE_LIMITED } = require('./request-signal');

// Each list is an ordered allowlist. A checkpoint pins the original provider.
const PRIORITY = {
  playback: ['openhongguo', 'app', 'web'],
  search: ['openhongguoAll', 'openhongguo', 'app', 'web'],
  category: ['openhongguo', 'app', 'web'],
  ranking: ['web'],
  directory: ['openhongguo', 'app', 'web'],
  episode: ['openhongguo', 'web'],
  recommendations: ['web', 'openhongguo'],
  danmaku: ['openhongguo', 'app'],
  comments: ['app'],
};
for (const order of Object.values(PRIORITY)) Object.freeze(order);
Object.freeze(PRIORITY);
const SOURCE_IDS = PRIORITY.playback;

// Inputs here are normalized by each adapter. Unknown or empty values never mask a real value.
const SERIES_FIELDS = {
  title: ['openhongguo', 'app', 'web'],
  description: ['openhongguo', 'app', 'web'],
  cover_url: ['openhongguo', 'web', 'app'],
  like_count: ['openhongguo', 'web'],
  play_count: ['openhongguo'],
  heat: ['web'], rating: ['web'], rating_count: ['web'], favorite_count: ['web'],
  cast: ['web'], reviews: ['web'], record_number: ['web'], published_at: ['web'],
};

function seriesFields(directory, web, coverUrl) {
  const data = { web };
  if (['app', 'openhongguo'].includes(directory?.source)) {
    data[directory.source] = {
      title: directory.series_title === '未命名短剧' ? null : directory.series_title,
      description: directory.description, cover_url: coverUrl(directory.cover),
      like_count: directory.like_count, play_count: directory.play_count,
    };
  }
  const fields = {};
  for (const [field, order] of Object.entries(SERIES_FIELDS)) {
    for (const provider of order) {
      const value = data[provider]?.[field];
      if (value == null || typeof value === 'string' && !value.trim()) continue;
      fields[field] = value;
      break;
    }
  }
  return fields;
}

function canFallback(error) {
  if (['BUSINESS_REJECTED', 'HTTP_401', 'HTTP_403', 'HTTP_429'].includes(error?.registrationFailure)) return false;
  return error?.retryable !== false && !requestContext()?.deferred && ![401, 403, 429].includes(error?.response?.status ?? error?.status)
    && ![RATE_LIMITED, 'RATE_LIMITED', 'HTTP_429', 'HTTP_401', 'HTTP_403', 'SECURITY_BLOCKED',
      'ERR_CANCELED', 'APP_CANCELLED', 'AUTHENTICATION_REQUIRED', 'BUSINESS_REJECTED',
      'DEVICE_REJECTED', 'APP_BUSINESS', 'VIDEO_DETAIL_EPISODE_MISMATCH', 'INVALID_CATALOG'].includes(error?.code);
}

async function fromSources(scene, providers, { signal = requestContext()?.signal, pinned, prefer } = {}) {
  const order = PRIORITY[scene];
  const choices = prefer && order.includes(prefer) ? [prefer, ...order.filter(id => id !== prefer)] : order;
  let failure;
  let emptySearch;
  for (const id of choices) {
    if ((pinned && pinned !== id) || !providers[id]) continue;
    // An anonymous App restriction must not be retried via another App implementation.
    if (failure?.code === 'ANONYMOUS_LIMITED' && id !== 'web') continue;
    throwIfAborted(signal);
    try {
      const result = await providers[id]();
      throwIfAborted(signal);
      if (scene === 'search' && result?.partial === false && result.results?.length === 0) {
        emptySearch = result;
        continue;
      }
      return result;
    } catch (error) {
      throwIfAborted(signal);
      if (!canFallback(error)) throw requestContext()?.deferred || error;
      failure = error;
    }
  }
  // An unavailable channel may still have matches. Don't cache a failed search as a miss.
  if (emptySearch && !failure) return emptySearch;
  throw failure || new Error('没有适用的红果来源');
}
let activeOrder = [...SOURCE_IDS];

function normalizeSourceOrder(input) {
  const requested = Array.isArray(input) ? input.map(String) : [];
  const order = [];
  for (const id of requested) {
    if (SOURCE_IDS.includes(id) && !order.includes(id)) order.push(id);
  }
  for (const id of SOURCE_IDS) if (!order.includes(id)) order.push(id);
  return order;
}

function setSourceOrder(value) {
  activeOrder = normalizeSourceOrder(value);
  return [...activeOrder];
}

function getSourceOrder() {
  return [...activeOrder];
}

module.exports = { PRIORITY, seriesFields, fromSources, canFallback, SOURCE_IDS, normalizeSourceOrder, setSourceOrder, getSourceOrder };
