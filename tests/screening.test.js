import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { trainingCapture } from '../capture/controller.js';
import { analyzeCapture, parseDocument } from '../screening/analyze.js';
import { readSchedule, assignEvents } from '../screening/schedule.js';
import { assessScreenings } from '../screening/assessment.js';
import { CoverageIndex } from '../screening/coverage.js';
import { triage } from '../screening/triage.js';

const symbols = await readFile(new URL('../fixtures/symbols.json', import.meta.url));
const plan = await readFile(new URL('../fixtures/schedule.json', import.meta.url));

function slot(other = {}) {
  return { id: 'matinee', venue: 'Training Hill Hall', device: 2, opensMs: 100,
    closesMs: 200, pictureDueMs: 135, assistDueMs: 155, assistRequired: true, ...other };
}

function schedule(...screenings) {
  return readSchedule({ version: 1, screenings });
}

function cue(cueName, wallMs, seq, other = {}) {
  return { symbol: { status: 'resolved', cue: cueName, loadOffset: 80, image: 1, generation: 1, imageName: 'control' },
    wallMs, epoch: 1, run: 0, seq, offset: 40 * seq, bootOffset: 0,
    clockOffsets: [40, 800], device: 2, value: 0, ...other };
}

function takeoverCue(cueName, wallMs, seq, other = {}) {
  return cue(cueName, wallMs, seq, {
    symbol: {
      status: 'resolved', cue: cueName, loadOffset: 80, image: 1, generation: 1, imageName: 'control-v2',
      takeoverImage: 2, takeoverGeneration: 2, takeoverOffset: 400
    },
    ...other
  });
}

function takeoverSpan(other = {}) {
  return {
    device: 2, epoch: 1, run: 0, bootOffset: 0, generation: 2, image: 2,
    imageName: 'control-v2', base: 0x1000, span: 4, offset: 400,
    startMs: 140, clockOffsets: [40, 800], revokeOffset: 440, endMs: 160,
    cues: ['assist'], underlying: { generation: 1, image: 1, imageName: 'control', loadOffset: 80 },
    ...other
  };
}

const assessTakeover = (events, takeovers, coverage = [span()], window = slot()) =>
  assessScreenings(schedule(window), { events, coverage, takeovers }).screenings[0];

function span(other = {}) {
  return { device: 2, epoch: 1, run: 0, bootOffset: 0,
    startMs: 100, endMs: 200, startOffset: 40, endOffset: 800, ...other };
}

const assess = (events = [], coverage = [span()], window = slot()) =>
  assessScreenings(schedule(window), { events, coverage }).screenings[0];

test('relocated cues across clocks become distinct, auditable screening outcomes', async () => {
  const report = await analyzeCapture(await trainingCapture('incident'), symbols, plan);
  const city = report.screenings.find(row => row.id === 'city-matinee');
  const hill = report.screenings.find(row => row.id === 'hill-matinee');
  assert.deepEqual(report.totals, { review: 1, clear: 1, insufficient: 0 });
  assert.equal(city.coverage, 'complete');
  assert.equal(city.picture.delayMs, 5);
  assert.equal(hill.picture.state, 'on-time');
  assert.equal(city.assist.state, 'on-time');
  assert.equal(city.interruptions[0].state, 'restored');
  assert.equal(city.interruptions[0].reasonCode, 7);
  assert.equal(city.interruptions[0].durationMs, 22);
  assert.notEqual(city.request.evidence[0].loadOffset, hill.request.evidence[0].loadOffset);
  assert.equal(city.picture.evidence[0].clockOffsets.length, 2);
  const diagnostic = triage(report, city.id);
  assert.equal(diagnostic.diagnostics.length, 0);
  assert.ok(diagnostic.evidence.some(entry => entry.purposes.includes('coverage-start')));
  assert.ok(diagnostic.checks.some(entry => entry.kind === 'signal-interruption'));
});

test('a lost record in one device does not taint another device or create an absence', async () => {
  const report = await analyzeCapture(await trainingCapture('incomplete'), symbols, plan);
  const city = report.screenings.find(row => row.id === 'city-matinee');
  const hill = report.screenings.find(row => row.id === 'hill-matinee');
  assert.equal(city.assist.state, 'undetermined');
  assert.equal(city.picture.state, 'undetermined');
  assert.equal(city.disposition, 'insufficient');
  assert.equal(hill.disposition, 'clear');
  assert.equal(report.reconstruction.gaps, 1);
  const detail = triage(report, city.id);
  assert.equal(detail.checks[0].kind, 'coverage-unconfirmed');
  assert.ok(detail.diagnostics.some(issue => issue.code === 'sequence-gap'));
  assert.ok(!triage(report, hill.id).diagnostics.length);
});

test('absence requires an uninterrupted covering run and a prior request where applicable', () => {
  const missingRequest = assess();
  assert.equal(missingRequest.request.state, 'missing');
  assert.equal(missingRequest.picture.state, 'undetermined');
  const request = cue('request', 110, 3);
  const blocked = assess([request], [span({ endMs: 165 }), span({ startMs: 166, run: 1 })]);
  assert.equal(blocked.coverage, 'partial');
  assert.equal(blocked.assist.state, 'undetermined');
  const absent = assess([request]);
  assert.equal(absent.picture.state, 'missing');
  assert.equal(absent.assist.state, 'missing');
  assert.equal(absent.disposition, 'review');
});

test('windows are half open, adjacent slots can share a boundary, and untimed cues stay unassigned', () => {
  const matrix = schedule(slot(), slot({ id: 'evening', opensMs: 200, closesMs: 300,
    pictureDueMs: 235, assistDueMs: 255 }));
  const first = cue('request', 100, 3);
  const second = cue('request', 200, 4);
  const failedBoundary = cue('stop', 300, 5);
  const other = cue('stop', 175, 6, { device: 4 });
  const noClock = cue('assist', null, 7);
  const assignment = assignEvents(matrix, [first, second, failedBoundary, other, noClock]);
  assert.deepEqual(assignment.byScreening.get('matinee'), [first]);
  assert.deepEqual(assignment.byScreening.get('evening'), [second]);
  assert.deepEqual(assignment.unattached, { unplannedDevice: 1, outsideWindow: 1, unknownTime: 1 });
  assert.throws(() => schedule(slot(), slot({ id: 'second', opensMs: 125 })), /overlapping/);
});

test('ambiguous cues block an absence claim without hiding an observed deadline violation', () => {
  const report = assess([
    cue('request', 120, 3), cue('picture', 140, 4),
    cue('assist', 150, 5, { symbol: { status: 'unknown-image' } }), cue('stop', 180, 6)
  ]);
  assert.equal(report.picture.state, 'late');
  assert.equal(report.picture.delayMs, 5);
  assert.equal(report.assist.state, 'undetermined');
  assert.equal(report.notices[0].code, 'unresolved-cue');
  assert.equal(report.disposition, 'review');
});

test('a reboot cannot silently complete a prior request', () => {
  const later = { bootOffset: 180, epoch: 2 };
  const report = assess([
    cue('request', 110, 3),
    cue('picture', 128, 7, later), cue('stop', 160, 8, later)
  ], [span(), span({ startMs: 125, ...later })]);
  assert.equal(report.request.state, 'observed');
  assert.equal(report.picture.state, 'undetermined');
  assert.equal(report.stop.state, 'undetermined');
  assert.equal(report.coverage, 'partial');
  assert.deepEqual(report.notices.map(item => item.code), ['cue-outside-request-run', 'cue-outside-request-run']);
});

test('stop closes an open interruption without manufacturing a restore', () => {
  const base = [cue('request', 102, 3), cue('picture', 125, 4), cue('underrun', 149, 5, { value: 17 })];
  const ended = assess([...base, cue('stop', 180, 6), cue('restore', 185, 7)]);
  const open = assess(base, [span({ endMs: 170 })]);
  assert.equal(ended.interruptions[0].state, 'stopped-before-restore');
  assert.equal(ended.interruptions[0].durationMs, 31);
  assert.equal(ended.interruptions[0].reasonCode, 17);
  assert.equal(ended.notices[0].code, 'cue-after-stop');
  assert.equal(open.interruptions[0].state, 'end-undetermined');
  assert.equal(open.interruptions[0].durationMs, null);
});

test('optional auxiliary audio does not change an otherwise satisfied screening', () => {
  const cues = [cue('request', 103, 3), cue('picture', 135, 4), cue('stop', 193, 5)];
  const optional = assess(cues, [span()], slot({ assistRequired: false }));
  assert.equal(optional.picture.state, 'on-time');
  assert.equal(optional.assist.state, 'not-required');
  assert.equal(optional.disposition, 'clear');
  assert.equal(assess(cues).assist.state, 'missing');
});

test('an interval starting at close or ending at open cannot taint a fully covered slot', () => {
  const index = new CoverageIndex([span({ run: 4, startMs: 200, endMs: 203 }),
    span(), span({ run: 3, startMs: 90, endMs: 100 }), span({ startMs: 50, endMs: 900, device: 3 })]);
  const result = index.inspect(slot());
  assert.ok(result.complete);
  assert.equal(result.distinctRuns, 1);
  assert.equal(result.spans.length, 1);
  assert.equal(index.inspect(slot({ opensMs: 201, closesMs: 204 })).complete, false);
});

test('malformed public inputs are distinguished from unconfirmed evidence', async () => {
  assert.throws(() => parseDocument(Buffer.from([0xff]), 'schedule'), /invalid schedule JSON/);
  assert.throws(() => schedule(slot({ assistDueMs: 130 })), /invalid screening window/);
  assert.throws(() => schedule(slot({ venue: 'unsafe\nname' })), /invalid or duplicate screening/);
  await assert.rejects(() => analyzeCapture([], symbols, Buffer.from('{}')), /schedule must contain/);
  const empty = await analyzeCapture([], symbols, plan);
  assert.deepEqual(empty.totals, { review: 0, clear: 0, insufficient: 2 });
  assert.equal(empty.capture.frames, 0);
});

test('a partial assist-code takeover keeps the screening clear and attributes each cue', async () => {
  const report = await analyzeCapture(await trainingCapture('takeover'), symbols, plan);
  const city = report.screenings.find(row => row.id === 'city-matinee');
  const hill = report.screenings.find(row => row.id === 'hill-matinee');
  assert.deepEqual(report.totals, { clear: 2, review: 0, insufficient: 0 });
  assert.equal(city.disposition, 'clear');
  assert.equal(city.assist.state, 'on-time');
  assert.deepEqual(city.assist.code,
    { source: 'takeover', image: 2, generation: 2, imageName: 'training-controller-assist-v2' });
  assert.deepEqual(city.stop.code,
    { source: 'load', image: 1, generation: 1, imageName: 'training-controller' });
  assert.deepEqual(city.request.code,
    { source: 'load', image: 1, generation: 1, imageName: 'training-controller' });
  assert.equal(hill.handover, null);
  assert.equal(city.handover.takeovers.length, 1);
  const [entry] = city.handover.takeovers;
  assert.deepEqual(entry.cues, ['assist']);
  assert.notEqual(entry.revokeOffset, null);
  assert.ok(entry.startMs < city.assist.evidence[0].wallMs);
  const [oldPromise, newPromise] = city.handover.promises;
  assert.equal(oldPromise.source, 'load');
  assert.equal(oldPromise.state, 'open');
  assert.equal(oldPromise.evidence.length, 0);
  assert.equal(newPromise.source, 'takeover');
  assert.equal(newPromise.state, 'fulfilled');
  assert.equal(newPromise.evidence.length, 1);
  assert.equal(newPromise.evidence[0].offset, city.assist.evidence[0].offset);
  assert.equal(newPromise.evidence[0].takeoverOffset, entry.offset);
  const detail = triage(report, city.id);
  assert.ok(detail.evidence.some(row => row.purposes.includes('takeover')));
  assert.ok(detail.evidence.some(row => row.purposes.includes('revoke')));
  assert.ok(detail.checks.some(row => row.kind === 'handover-promise' && row.detail.source === 'load'));
});

test('receipts adjacent to the boundary each settle only their own code promise', () => {
  const report = assessTakeover([
    cue('request', 110, 3),
    cue('assist', 139, 4),
    takeoverCue('assist', 141, 5),
    cue('stop', 180, 6)
  ], [takeoverSpan()]);
  assert.equal(report.assist.state, 'on-time');
  assert.equal(report.assist.evidence[0].offset, 160);
  assert.deepEqual(report.assist.code,
    { source: 'load', image: 1, generation: 1, imageName: 'control' });
  assert.ok(!report.notices.some(row => row.code === 'repeated-assist'));
  const [oldPromise, newPromise] = report.handover.promises;
  assert.equal(oldPromise.state, 'fulfilled');
  assert.equal(oldPromise.evidence[0].offset, 160);
  assert.equal(newPromise.state, 'fulfilled');
  assert.equal(newPromise.evidence[0].offset, 200);
  const offsets = report.handover.promises.flatMap(row => row.evidence.map(entry => entry.offset));
  assert.equal(new Set(offsets).size, offsets.length);
});

test('repeated receipts from one code generation remain a notice', () => {
  const report = assessTakeover([
    cue('request', 110, 3),
    takeoverCue('assist', 141, 5),
    takeoverCue('assist', 142, 6),
    cue('stop', 180, 7)
  ], [takeoverSpan()]);
  assert.ok(report.notices.some(row => row.code === 'repeated-assist'));
  const [, newPromise] = report.handover.promises;
  assert.equal(newPromise.state, 'fulfilled');
  assert.equal(newPromise.evidence.length, 1);
});

test('one receipt cannot settle both the old and the new code promise', () => {
  const report = assessTakeover([
    cue('request', 110, 3),
    takeoverCue('assist', 150, 5),
    cue('stop', 180, 6)
  ], [takeoverSpan()]);
  assert.equal(report.assist.state, 'on-time');
  const [oldPromise, newPromise] = report.handover.promises;
  assert.equal(oldPromise.state, 'open');
  assert.equal(oldPromise.evidence.length, 0);
  assert.equal(newPromise.state, 'fulfilled');
  assert.equal(newPromise.evidence.length, 1);
});

test('a boundary receipt with two possible readings settles neither promise', () => {
  const report = assessTakeover([
    cue('request', 110, 3),
    cue('assist', 150, 5, { symbol: { status: 'overlapping-maps' } }),
    cue('stop', 180, 6)
  ], [takeoverSpan()]);
  assert.equal(report.assist.state, 'undetermined');
  assert.ok(report.notices.some(row => row.code === 'unresolved-cue'));
  assert.equal(report.handover.promises.length, 2);
  for (const promise of report.handover.promises) {
    assert.equal(promise.state, 'open');
    assert.equal(promise.evidence.length, 0);
  }
});

test('a check dispatched before the switch may complete under the old code', () => {
  const report = assessTakeover([
    cue('request', 110, 3),
    cue('picture', 125, 4),
    cue('stop', 180, 6)
  ], [takeoverSpan()]);
  assert.equal(report.request.state, 'observed');
  assert.equal(report.stop.state, 'observed');
  assert.deepEqual(report.stop.code,
    { source: 'load', image: 1, generation: 1, imageName: 'control' });
  assert.equal(report.assist.state, 'missing');
  assert.equal(report.disposition, 'review');
  const [oldPromise, newPromise] = report.handover.promises;
  assert.equal(oldPromise.state, 'open');
  assert.equal(newPromise.state, 'open');
});

test('samples after revocation belong to the original code again', () => {
  const report = assessTakeover([
    cue('request', 110, 3),
    cue('assist', 170, 5),
    cue('stop', 180, 6)
  ], [takeoverSpan()]);
  assert.equal(report.assist.state, 'late');
  assert.deepEqual(report.assist.code,
    { source: 'load', image: 1, generation: 1, imageName: 'control' });
  const [oldPromise, newPromise] = report.handover.promises;
  assert.equal(oldPromise.state, 'fulfilled');
  assert.equal(newPromise.state, 'open');
  assert.equal(newPromise.evidence.length, 0);
});

test('a takeover outside the window leaves the screening without a handover', () => {
  const report = assessTakeover([
    cue('request', 110, 3), cue('assist', 150, 4), cue('stop', 180, 5)
  ], [takeoverSpan({ startMs: 500, endMs: 520, offset: 900 })]);
  assert.equal(report.handover, null);
});

test('a takeover without reconstructed time still surfaces through its receipts', () => {
  const report = assessTakeover([
    cue('request', 110, 3),
    takeoverCue('assist', 150, 5),
    cue('stop', 180, 6)
  ], [takeoverSpan({ startMs: null, endMs: null, revokeOffset: null })]);
  assert.notEqual(report.handover, null);
  assert.equal(report.handover.takeovers[0].startMs, null);
  assert.equal(report.handover.takeovers[0].revokeOffset, null);
  const [, newPromise] = report.handover.promises;
  assert.equal(newPromise.state, 'fulfilled');
});

test('captures without a takeover reach their original conclusions and carry no handover', async () => {
  const report = await analyzeCapture(await trainingCapture('incident'), symbols, plan);
  assert.deepEqual(report.totals, { review: 1, clear: 1, insufficient: 0 });
  assert.deepEqual(report.reconstruction.takeovers, []);
  assert.ok(report.screenings.every(row => row.handover === null));
  const city = report.screenings.find(row => row.id === 'city-matinee');
  assert.equal(city.picture.delayMs, 5);
  assert.equal(city.interruptions[0].durationMs, 22);
});
