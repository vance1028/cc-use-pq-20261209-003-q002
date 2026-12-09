import { assignEvents } from './schedule.js';
import { CoverageIndex, lane } from './coverage.js';

function evidence(event) {
  const row = {
    wallMs: event.wallMs, seq: event.seq, offset: event.offset, device: event.device,
    epoch: event.epoch, bootOffset: event.bootOffset, run: event.run, pc: event.pc,
    loadOffset: event.symbol.loadOffset,
    clockOffsets: event.clockOffsets
  };
  if (event.symbol.takeoverOffset !== undefined) row.takeoverOffset = event.symbol.takeoverOffset;
  return row;
}

function attribution(event) {
  const symbol = event.symbol;
  if (!symbol || symbol.status !== 'resolved') return null;
  if (symbol.takeoverGeneration !== undefined) {
    return {
      source: 'takeover', image: symbol.takeoverImage ?? null,
      generation: symbol.takeoverGeneration, imageName: symbol.imageName ?? null
    };
  }
  return {
    source: 'load', image: symbol.image ?? null,
    generation: symbol.generation ?? null, imageName: symbol.imageName ?? null
  };
}

function result(state, entries = [], details = {}) {
  return { state, evidence: entries.map(evidence), ...details };
}

function milestone(event, deadline, complete, blocked) {
  if (event) return result(event.wallMs <= deadline ? 'on-time' : 'late', [event],
    { delayMs: Math.max(0, event.wallMs - deadline) });
  return result(complete && !blocked ? 'missing' : 'undetermined');
}

function coded(outcome, event) {
  return { ...outcome, code: event ? attribution(event) : null };
}

class CueFlow {
  request;
  picture;
  assist;
  stop;
  assistReceipts = [];
  unsettled = false;
  notices = [];
  interruptions = [];
  #pending;
  #assistKeys = new Set();

  observe(event) {
    const { symbol } = event;
    if (symbol.status !== 'resolved') {
      this.unsettled = true;
      this.#notice('unresolved-cue', event);
      return;
    }
    const kind = symbol.cue;
    if (kind === 'request') {
      if (this.request) {
        this.#notice('repeated-request', event);
        this.unsettled = true;
      } else {
        this.request = event;
      }
      return;
    }
    if (!this.request) {
      this.#notice('cue-before-request', event);
      return;
    }
    if (lane(this.request) !== lane(event)) {
      this.#notice('cue-outside-request-run', event);
      this.unsettled = true;
      return;
    }
    if (this.stop) {
      this.#notice('cue-after-stop', event);
      return;
    }
    switch (kind) {
      case 'picture':
        this.#milestone('picture', event);
        break;
      case 'assist':
        this.#assist(event);
        break;
      case 'underrun':
        if (!this.picture) {
          this.#notice('underrun-before-picture', event);
        } else if (this.#pending) {
          this.#notice('repeated-underrun', event);
        } else {
          this.#pending = event;
        }
        break;
      case 'restore':
        if (this.#pending) this.#interruptEnd('restored', event);
        else this.#notice('restore-without-underrun', event);
        break;
      case 'stop':
        this.stop = event;
        if (this.#pending) this.#interruptEnd('stopped-before-restore', event);
        break;
    }
  }

  #milestone(key, event) {
    if (!this[key]) this[key] = event;
    else this.#notice(`repeated-${key}`, event);
  }

  #assist(event) {
    const code = attribution(event);
    const key = code ? `${code.source}:${code.generation}` : 'unattributed';
    if (this.#assistKeys.has(key)) {
      this.#notice('repeated-assist', event);
    } else {
      this.#assistKeys.add(key);
      this.assistReceipts.push(event);
    }
    this.assist ??= event;
  }

  #notice(code, event) {
    this.notices.push({ code, ...evidence(event) });
  }

  #interruptEnd(state, event) {
    this.interruptions.push(result(state, [this.#pending, event], {
      durationMs: event.wallMs - this.#pending.wallMs,
      reasonCode: this.#pending.value
    }));
    this.#pending = null;
  }

  finish(complete) {
    if (this.#pending) {
      this.interruptions.push(result(complete && !this.unsettled ? 'unrestored' : 'end-undetermined',
        [this.#pending], { durationMs: null, reasonCode: this.#pending.value }));
      this.#pending = null;
    }
  }
}

function promiseEntry(code) {
  return {
    source: code.source, image: code.image ?? null, generation: code.generation ?? null,
    imageName: code.imageName ?? null, state: 'open', evidence: []
  };
}

function assistPromises(flow, assistTakeovers) {
  const promises = [];
  const byKey = new Map();
  const ensure = code => {
    const key = `${code.source}:${code.generation}`;
    let entry = byKey.get(key);
    if (!entry) {
      entry = promiseEntry(code);
      byKey.set(key, entry);
      promises.push(entry);
    }
    return entry;
  };
  const firstReceipt = flow.assistReceipts.length ? attribution(flow.assistReceipts[0]) : null;
  const requestCode = flow.request ? attribution(flow.request) : null;
  const underlying = assistTakeovers.find(takeover => takeover.underlying)?.underlying ?? null;
  const oldCode = underlying ?
    { source: 'load', image: underlying.image, generation: underlying.generation,
      imageName: underlying.imageName } :
    firstReceipt?.source === 'load' ? firstReceipt :
      requestCode?.source === 'load' ? requestCode : null;
  if (oldCode) ensure(oldCode);
  for (const takeover of assistTakeovers) {
    ensure({ source: 'takeover', image: takeover.image,
      generation: takeover.generation, imageName: takeover.imageName });
  }
  for (const receipt of flow.assistReceipts) {
    const code = attribution(receipt);
    if (!code) continue;
    const entry = ensure(code);
    if (entry.state === 'open') {
      entry.state = 'fulfilled';
      entry.evidence = [evidence(receipt)];
    }
  }
  return promises;
}

function handoverFor(slot, events, flow, takeovers) {
  const relevant = new Map();
  for (const takeover of takeovers) {
    if (takeover.device !== slot.device || takeover.startMs === null) continue;
    if (takeover.startMs < slot.closesMs && (takeover.endMs ?? Infinity) > slot.opensMs) {
      relevant.set(takeover.offset, takeover);
    }
  }
  for (const event of events) {
    const offset = event.symbol?.takeoverOffset;
    if (offset === undefined) continue;
    const takeover = takeovers.find(row => row.device === slot.device && row.offset === offset);
    if (takeover) relevant.set(takeover.offset, takeover);
  }
  if (!relevant.size) return null;
  const list = [...relevant.values()].sort((a, b) => a.offset - b.offset);
  const assistTakeovers = list.filter(takeover => takeover.cues.includes('assist') ||
    flow.assistReceipts.some(receipt => receipt.symbol.takeoverOffset === takeover.offset));
  return {
    takeovers: list.map(takeover => ({
      generation: takeover.generation, image: takeover.image, imageName: takeover.imageName,
      base: takeover.base, span: takeover.span, offset: takeover.offset,
      revokeOffset: takeover.revokeOffset, startMs: takeover.startMs, endMs: takeover.endMs,
      cues: takeover.cues, underlying: takeover.underlying
    })),
    promises: flow.request && assistTakeovers.length ? assistPromises(flow, assistTakeovers) : []
  };
}

function assessSlot(slot, events, coverage, takeovers) {
  const { complete, distinctRuns, spans } = coverage.inspect(slot);
  const flow = new CueFlow();
  if (distinctRuns > 1 || new Set(events.map(lane)).size > 1) flow.unsettled = true;
  for (const event of events) flow.observe(event);
  flow.finish(complete);
  const reliableAbsence = complete && !flow.unsettled;
  const request = coded(flow.request ? result('observed', [flow.request]) :
    result(reliableAbsence ? 'missing' : 'undetermined'), flow.request);
  const picture = coded(milestone(flow.picture, slot.pictureDueMs, reliableAbsence, !flow.request),
    flow.picture);
  const assist = slot.assistRequired ?
    coded(milestone(flow.assist, slot.assistDueMs, reliableAbsence, !flow.request), flow.assist) :
    coded(result('not-required', flow.assist ? [flow.assist] : []), flow.assist);
  const stop = coded(flow.stop ? result('observed', [flow.stop]) :
    result(reliableAbsence && flow.request ? 'missing' : 'undetermined'), flow.stop);
  const states = [request.state, picture.state, assist.state, stop.state];
  let disposition;
  if (states.some(state => state === 'late' || state === 'missing') || flow.interruptions.length) {
    disposition = 'review';
  } else if (!reliableAbsence || states.includes('undetermined')) {
    disposition = 'insufficient';
  } else {
    disposition = 'clear';
  }
  return {
    id: slot.id, venue: slot.venue, device: slot.device,
    window: { opensMs: slot.opensMs, closesMs: slot.closesMs },
    coverage: complete ? 'complete' : spans.length ? 'partial' : 'unconfirmed',
    request, picture, assist, stop,
    disposition, interruptions: flow.interruptions, notices: flow.notices,
    handover: handoverFor(slot, events, flow, takeovers)
  };
}

export function assessScreenings(schedule, timeline) {
  const { byScreening, unattached } = assignEvents(schedule, timeline.events);
  const coverage = new CoverageIndex(timeline.coverage);
  const takeovers = timeline.takeovers ?? [];
  const screenings = [];
  for (const slots of schedule.values()) {
    for (const slot of slots) {
      screenings.push(assessSlot(slot, byScreening.get(slot.id) ?? [], coverage, takeovers));
    }
  }
  screenings.sort((a, b) => a.window.opensMs - b.window.opensMs || a.id.localeCompare(b.id, 'en'));
  const totals = { clear: 0, review: 0, insufficient: 0 };
  for (const screening of screenings) totals[screening.disposition]++;
  return { screenings, totals, unattached };
}
