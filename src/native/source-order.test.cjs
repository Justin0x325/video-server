const assert = require('node:assert/strict');
const { test } = require('node:test');
const order = require('./source-order');

test('playback source order drops the retired SDK, unknowns and duplicates', () => {
  assert.deepEqual(order.getSourceOrder(), ['openhongguo', 'app', 'web']);
  assert.deepEqual(order.normalizeSourceOrder(['sdk', 'bad', 'app', 'app']), ['app', 'openhongguo', 'web']);
  assert.deepEqual(order.normalizeSourceOrder(['openhongguo', 'sdk', 'app', 'web']), ['openhongguo', 'app', 'web']);
  assert.deepEqual(order.normalizeSourceOrder([]), ['openhongguo', 'app', 'web']);
  assert.deepEqual(order.setSourceOrder(['web', 'sdk']), ['web', 'openhongguo', 'app']);
  assert.deepEqual(order.getSourceOrder(), ['web', 'openhongguo', 'app']);
  order.setSourceOrder([]);
});
