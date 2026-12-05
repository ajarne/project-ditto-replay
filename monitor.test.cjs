const test = require('node:test');
const assert = require('node:assert/strict');
const read = require('./dist/utils/fetchData').default;
const {getTradeMultiplier} = require('./dist/config/copyStrategy');
test('rejects a different API origin without making a request', async () => {
    await assert.rejects(read('https://example.test/activity'), /Unexpected/);
});
test('filters structured fields before they can become database filters', async t => {
    const row = {asset: 'sample', conditionId: 'race', size: 2, price: 0.4, usdcSize: 0.8,
                 timestamp: 100, transactionHash: 'fill-1', side: 'BUY'};
    t.mock.method(global, 'fetch', async () => Response.json([row, {...row, asset: {$ne: null}}]));
    assert.deepEqual(await read('https://data-api.polymarket.com/activity'), [row]);
});
test('a configured multiplier applies when there are no tiers', () => {
    assert.equal(getTradeMultiplier({tradeMultiplier: 0.5}, 10), 0.5);
});
test('the real reconciler accounts for a buy once across repeated reports', async t => {
    const wallet = '0x' + '1'.repeat(40);
    process.env.USER_ADDRESSES = wallet;
    process.env.PROXY_WALLET = wallet;
    const {reconcileFill} = require('./dist/services/fillReconciler');
    const fills = require('./dist/models/copyFills').getCopyFillModel();
    const activity = require('./dist/models/userHistory').getUserActivityModel(wallet);
    let stored;
    t.mock.method(fills, 'findOne', () => ({exec: async () => stored}));
    t.mock.method(fills, 'create', async f => {stored = f;});
    t.mock.method(activity, 'find', () => ({exec: async () => [{
        _id: 'order', asset: 'A', conditionId: 'C', side: 'BUY', bot: true, timestamp: 100
    }]}));
    const update = t.mock.method(activity, 'updateOne', async () => {});
    const fill = {asset: 'A', conditionId: 'C', side: 'BUY', transactionHash: 'fill-1',
                  timestamp: 101, price: 0.4, size: 2, usdcSize: 0.8};
    await reconcileFill(fill);
    await reconcileFill(fill);
    assert.equal(stored.matched, true);
    assert.equal(update.mock.callCount(), 1);
    assert.deepEqual(update.mock.calls[0].arguments[1].$inc, {myBoughtSize: 2, myBoughtUsd: 0.8});
});
