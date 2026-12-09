import assert from 'node:assert/strict';
import test from 'node:test';
import { calibrateRun } from '../reconstruct/clock.js';
import { partitionEpochs } from '../reconstruct/epochs.js';
import { AddressSpace, readSymbols } from '../reconstruct/symbols.js';
import { reconstruct } from '../reconstruct/timeline.js';

function record(kind, seq, tick, extras = {}) {
  return { kind, seq, tick, device: 3, offset: 40 * seq, ...extras };
}

const clock = (seq, tick, wallMs) => record('clock', seq, tick, { elapsed: tick, wallMs });
const boot = (seq, tick, epoch = 1) => record('boot', seq, tick, { epoch });
const load = (seq, tick, extra = {}) => record('load', seq, tick,
  { image: 9, base: 100, span: 16, generation: 1, ...extra });
const sample = (seq, tick, pc = 104) => record('sample', seq, tick, { pc, value: 0 });

const symbols = () => readSymbols({
  version: 1,
  images: [{
    id: 9, name: 'control',
    ranges: [{ start: 4, span: 2, cue: 'picture' }, { start: 0, span: 4, cue: 'request' }]
  }]
});

const symbolsV2 = () => readSymbols({
  version: 1,
  images: [
    {
      id: 9, name: 'control',
      ranges: [{ start: 4, span: 2, cue: 'picture' }, { start: 0, span: 4, cue: 'request' }]
    },
    { id: 10, name: 'control-v2', ranges: [{ start: 0, span: 2, cue: 'picture' }] }
  ]
});

const takeover = (seq, tick, extra = {}) => record('takeover', seq, tick,
  { image: 10, base: 104, span: 2, generation: 2, ...extra });
const revoke = (seq, tick, extra = {}) => record('revoke', seq, tick, { generation: 2, ...extra });

test('interpolation covers only intervals bracketed by self-consistent clock anchors', () => {
  const rows = [clock(1, 50, 1000), clock(2, 150, 1101), clock(3, 250, 1202)];
  const measured = calibrateRun(rows);
  assert.equal(measured.wallAt(49), null);
  assert.equal(measured.wallAt(50), 1000);
  assert.equal(measured.wallAt(75), 1025);
  assert.equal(measured.wallAt(149), 1100);
  assert.equal(measured.wallAt(200), 1152);
  assert.equal(measured.wallAt(250), 1202);
  assert.equal(measured.wallAt(251), null);
  assert.deepEqual(measured.coverage, [{ startMs: 1000, endMs: 1202, startOffset: 40, endOffset: 120 }]);
  assert.deepEqual(measured.witnessAt(50), [40]);
  assert.deepEqual(measured.witnessAt(149), [40, 80]);
  assert.deepEqual(measured.issues, []);
});

test('contradictory same-tick anchors invalidate dependent intervals', () => {
  const rows = [clock(1, 0, 100), clock(2, 10, 110), clock(3, 10, 111), clock(4, 20, 121)];
  const measured = calibrateRun(rows);
  assert.equal(measured.wallAt(10), null);
  assert.equal(measured.wallAt(15), null);
  assert.equal(measured.wallAt(20), 121);
  assert.deepEqual(measured.coverage, []);
  assert.equal(measured.issues[0].earlierOffset, 80);
});

test('wall time regressions are visible and preclude misleading ordered windows', () => {
  const rows = [clock(1, 0, 200), clock(2, 12, 212), clock(3, 20, 180), clock(4, 30, 190)];
  const measured = calibrateRun(rows);
  assert.equal(measured.wallAt(5), null);
  assert.equal(measured.wallAt(30), null);
  assert.equal(measured.coverage.length, 0);
  assert.equal(measured.issues[0].code, 'inconsistent-clock');
});

test('stark rate disagreement keeps the exact evidence but cannot prove an interval', () => {
  const measured = calibrateRun([clock(1, 0, 200), clock(2, 100, 330), clock(3, 200, 430)]);
  assert.equal(measured.wallAt(50), null);
  assert.equal(measured.wallAt(100), 330);
  assert.equal(measured.wallAt(125), 355);
  assert.deepEqual(measured.coverage, [{ startMs: 330, endMs: 430, startOffset: 80, endOffset: 120 }]);
  assert.equal(measured.issues.length, 1);
});

test('tick wrap is measured modulo 32 bits while a regression partitions a lane', () => {
  const lanes = partitionEpochs([boot(0, 0xfffffffe), sample(1, 3), sample(2, 2), sample(3, 5)]);
  assert.equal(lanes.epochs[0].runs[0].rows[1].elapsed, 5);
  assert.deepEqual(lanes.epochs[0].runs[1].rows.map(row => row.elapsed), [0, 3]);
  assert.equal(lanes.epochs[0].runs[1].reason, 'tick-discontinuity');
  assert.deepEqual(lanes.issues.map(item => item.code), ['tick-discontinuity']);
});

test('a repeated physical record is idempotent while a conflicting copy taints the epoch', () => {
  const start = boot(0, 10);
  const same = sample(1, 30);
  const records = [start, same, { ...same, offset: 80 }, { ...same, offset: 120, pc: 105 }];
  const lanes = partitionEpochs(records);
  assert.equal(lanes.stats.duplicates, 1);
  assert.equal(lanes.epochs[0].runs[0].rows.length, 2);
  assert.equal(lanes.epochs[0].conflicted, true);
  assert.deepEqual(lanes.issues[0], { code: 'sequence-conflict', device: 3, seq: 1, offset: 120, earlierOffset: 40 });
});

test('a later acknowledged boot clears old mappings and an old boot cannot reopen a cycle', () => {
  const records = [boot(0, 0), clock(1, 0, 100), load(2, 2), sample(3, 4),
    clock(4, 10, 110), boot(0, 0, 2), clock(1, 0, 200), sample(2, 4), clock(3, 10, 210),
    { ...boot(0, 0), offset: 360 }];
  const timeline = reconstruct({ records }, symbols());
  assert.equal(timeline.stats.epochs, 2);
  assert.equal(timeline.stats.ignored, 1);
  assert.equal(timeline.events[0].symbol.status, 'resolved');
  assert.equal(timeline.events[1].symbol.status, 'unmapped');
  assert.equal(timeline.events[1].wallMs, 204);
  assert.ok(timeline.issues.some(issue => issue.code === 'old-boot'));
});

test('gaps reset mappings and prohibit bridging clocks, followed by observable recovery', () => {
  const records = [boot(0, 0), clock(1, 0, 100), load(2, 1), sample(3, 2),
    clock(4, 10, 110), clock(7, 12, 112), sample(8, 13),
    load(9, 14, { generation: 2 }), sample(10, 15), clock(11, 30, 130)];
  const timeline = reconstruct({ records }, symbols());
  assert.equal(timeline.stats.gaps, 1);
  assert.deepEqual(timeline.coverage.map(row => [row.run, row.startMs, row.endMs]), [[0, 100, 110], [1, 112, 130]]);
  assert.deepEqual(timeline.events.map(row => [row.wallMs, row.symbol.status]),
    [[102, 'resolved'], [113, 'map-coverage-lost'], [115, 'resolved']]);
  assert.equal(timeline.events[2].symbol.loadOffset, 360);
  assert.ok(timeline.issues.some(row => row.code === 'sequence-gap' && row.first === 5 && row.last === 6));
});

test('overlapping mapping ambiguity resolves only after unloading the competing map', () => {
  const space = new AddressSpace(symbols());
  assert.equal(space.load(load(1, 0)), null);
  assert.equal(space.lookup(104).cue, 'picture');
  assert.equal(space.lookup(105).cue, 'picture');
  assert.equal(space.lookup(106).status, 'unknown-offset');
  assert.equal(space.lookup(116).status, 'unmapped');
  assert.equal(space.load(load(2, 1, { generation: 2, image: 77 })), null);
  assert.equal(space.lookup(104).status, 'overlapping-maps');
  assert.equal(space.unload(record('unload', 3, 1, { generation: 1 })), null);
  assert.equal(space.lookup(104).status, 'unknown-image');
  assert.equal(space.unload(record('unload', 4, 1, { generation: 2 })), null);
  assert.equal(space.load(load(5, 2, { generation: 2 })), 'generation-reused');
  assert.equal(space.lookup(104).status, 'unmapped');
});

test('symbol documents reject ambiguity independently of manifest order', () => {
  const bad = { version: 1, images: [{ id: 7, name: 'control', ranges: [
    { start: 52, span: 8, cue: 'picture' }, { start: 48, span: 8, cue: 'assist' }
  ] }] };
  assert.throws(() => readSymbols(bad), /overlapping/);
  bad.images[0].ranges[1].span = 4;
  assert.equal(readSymbols(bad).get(7).ranges[0].cue, 'assist');
  bad.images.push(bad.images[0]);
  assert.throws(() => readSymbols(bad), /duplicate/);
});

test('a takeover shadows only its range and revocation restores the previous mapping', () => {
  const space = new AddressSpace(symbolsV2());
  assert.equal(space.load(load(1, 0)), null);
  assert.equal(space.lookup(104).imageName, 'control');
  assert.equal(space.takeover(takeover(2, 1)), null);
  const shadowed = space.lookup(104);
  assert.equal(shadowed.status, 'resolved');
  assert.equal(shadowed.cue, 'picture');
  assert.equal(shadowed.imageName, 'control-v2');
  assert.equal(shadowed.takeoverGeneration, 2);
  assert.equal(shadowed.takeoverOffset, 80);
  assert.equal(shadowed.generation, 1);
  assert.equal(shadowed.loadOffset, 40);
  assert.equal(space.lookup(100).cue, 'request');
  assert.equal(space.lookup(100).takeoverGeneration, undefined);
  assert.equal(space.revoke(revoke(3, 2)), null);
  const restored = space.lookup(104);
  assert.equal(restored.imageName, 'control');
  assert.equal(restored.takeoverGeneration, undefined);
  assert.equal(space.revoke(revoke(4, 3)), 'unmatched-revoke');
});

test('overlapping takeovers keep the contested address unresolved', () => {
  const space = new AddressSpace(symbolsV2());
  space.load(load(1, 0));
  assert.equal(space.takeover(takeover(2, 1)), null);
  assert.equal(space.takeover(takeover(3, 2, { base: 105, span: 2, generation: 3 })), null);
  assert.equal(space.lookup(105).status, 'overlapping-maps');
  assert.equal(space.lookup(104).status, 'resolved');
  assert.equal(space.lookup(100).status, 'resolved');
});

test('takeover resolution failures stay attributed to the takeover generation', () => {
  const space = new AddressSpace(symbolsV2());
  space.load(load(1, 0));
  assert.equal(space.takeover(takeover(2, 1, { image: 77 })), null);
  const unknown = space.lookup(104);
  assert.equal(unknown.status, 'unknown-image');
  assert.equal(unknown.takeoverGeneration, 2);
  assert.equal(unknown.generation, 1);
  assert.equal(space.takeover(takeover(3, 2, { generation: 2 })), 'generation-reused');
  assert.equal(space.lookup(104).imageName, 'control');
  assert.equal(space.takeover(takeover(4, 3, { base: 104, span: 4, generation: 3 })), null);
  const outside = space.lookup(106);
  assert.equal(outside.status, 'unknown-offset');
  assert.equal(outside.takeoverGeneration, 3);
});

test('takeover intervals reconstruct with wall times, shadowed cues and per-sample attribution', () => {
  const records = [
    boot(0, 0), clock(1, 0, 1000), load(2, 1), sample(3, 2),
    takeover(4, 3), sample(5, 4), revoke(6, 5), sample(7, 6), clock(8, 10, 1010)
  ];
  const timeline = reconstruct({ records }, symbolsV2());
  assert.deepEqual(timeline.events.map(row => [row.wallMs, row.symbol.takeoverGeneration ?? null]),
    [[1002, null], [1004, 2], [1006, null]]);
  assert.equal(timeline.events[1].symbol.imageName, 'control-v2');
  assert.equal(timeline.events[1].symbol.loadOffset, 80);
  assert.equal(timeline.events[1].symbol.takeoverOffset, 160);
  assert.equal(timeline.takeovers.length, 1);
  const [entry] = timeline.takeovers;
  assert.equal(entry.startMs, 1003);
  assert.equal(entry.endMs, 1005);
  assert.equal(entry.offset, 160);
  assert.equal(entry.revokeOffset, 240);
  assert.deepEqual(entry.cues, ['picture']);
  assert.deepEqual(entry.underlying,
    { generation: 1, image: 9, imageName: 'control', loadOffset: 80 });
  assert.deepEqual(entry.clockOffsets, [40, 320]);
});

test('a sequence gap retires takeovers alongside the mappings they shadow', () => {
  const records = [
    boot(0, 0), clock(1, 0, 1000), load(2, 1), takeover(3, 2), sample(4, 3),
    clock(7, 10, 1010), sample(8, 11), load(9, 12, { generation: 2 }), sample(10, 13),
    clock(11, 20, 1020)
  ];
  const timeline = reconstruct({ records }, symbolsV2());
  assert.deepEqual(timeline.events.map(row => [row.seq, row.symbol.status]),
    [[8, 'map-coverage-lost'], [10, 'resolved'], [4, 'resolved']]);
  assert.equal(timeline.events[2].symbol.takeoverGeneration, 2);
  assert.equal(timeline.events[1].symbol.takeoverGeneration, undefined);
  assert.equal(timeline.takeovers.length, 1);
  assert.equal(timeline.takeovers[0].endMs, null);
  assert.equal(timeline.takeovers[0].revokeOffset, null);
});
