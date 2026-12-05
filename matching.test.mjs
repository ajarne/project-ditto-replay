import test from 'node:test';
import assert from 'node:assert/strict';
import { matchFill } from './matching.ts';

const fill = { timestamp: 100, side: 'BUY', asset: 'A', conditionId: 'event' };
const make = (timestamp, overrides={}) => ({
  address: 'example', trade: { timestamp, side: 'BUY', asset: 'A', conditionId: 'event', bot: true, ...overrides }
});
test('nearest compatible order wins, not a different asset or side', () => {
  const best = make(98);
  assert.equal(matchFill([make(99,{asset:'B'}), make(99,{side:'SELL'}), make(75), best],fill), best);
});
test('ignore fully accounted buys and expired candidates', () => {
  assert.equal(matchFill([make(95,{botCopyUsd:5,myBoughtUsd:5}), make(-100000)], fill), undefined);
});
test('a later partial fill may still have a remaining candidate', () => {
  const partial = make(91,{botCopyUsd:5,myBoughtUsd:2});
  assert.equal(matchFill([partial],fill), partial);
});
test('ignore an already accounted immediate echo', () => {
  assert.equal(matchFill([make(99,{botPlacedAtMs:99000,botCopyUsd:5,myBoughtUsd:2})],fill),undefined);
});
