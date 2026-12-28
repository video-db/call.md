'use strict';

/**
 * VideoDB's live transcription as it behaves today, for the fake SDK of helpers.js: put(state) takes over the starts,
 * stops, stored lines and status of the two streams.
 *
 *   - A side is transcribed and its lines are stored for as long as its transcript runs, whether or not anyone gets them.
 *   - Lines go to the connection named at the start. gone(side) switches that off for good: the connection stays open
 *     and its pings are answered, and only a stop and a start bring lines again.
 *   - A start while the transcript runs is answered "already running", and its new connection is not used. Without credit
 *     a start is refused before that, and the transcript that runs goes on.
 *   - Stored lines come from the time asked for on, the first ones only, and the page asked for is ignored. When the store
 *     fails, the answer is an empty list. totalCount is the number of lines in the answer.
 *   - A stop loses the sentence being said, and a start can be answered as usual with nothing transcribed (deafStarts).
 */
class FakeTranscripts {
  constructor(state) {
    this.state = state;
    this.sides = { me: this.side('rts-mic'), them: this.side('rts-sys') };
    this.noCredit = false; // every start is refused
    this.quietStarts = false; // a start works and transcript_started never comes
    this.deafStarts = false; // a start is answered as usual, and nothing is transcribed
    this.refuseAfterStop = false; // a stopped transcript does not start again
    this.lateStops = 0; // this many stops are not answered, and take effect only when settle() is called
    this.offline = false; // no request gets an answer
    this.broken = false; // reads answer with an error
    this.emptyStore = false; // reads answer with no lines, though there are some
    this.cap = 500; // lines in one answer at most, whatever is asked for
    this.sizes = []; // the next answers have only so many lines (the store ends an answer by its size too)
    this.more = 'full'; // nextPage: true after a full answer too, even if it was the last one; 'none': left out; 'never': false though there is more
    this.answers = []; // what each start was answered
    this.waiting = [];
    state.startTranscriptOn = async (id, body = {}) => this.start(id, body);
    state.stopTranscriptOn = async (id) => this.stop(id);
    state.getTranscriptOn = async (id, cfg) => this.read(id, cfg);
    state.transcriptStatusOn = async (id) => this.status(id);
  }

  static put(state) {
    return new FakeTranscripts(state);
  }

  side(id) {
    return { id, running: false, stopped: null, reason: '', to: null, lines: [], open: null, starts: 0, stops: 0 };
  }

  of(id) {
    return Object.values(this.sides).find((s) => s.id === id) || (this.sides[id] = this.side(id));
  }

  net() {
    if (this.offline) throw new Error('VideoDB Error: Request failed: getaddrinfo ENOTFOUND api.example');
  }

  start(id, body) {
    this.net();
    const s = this.of(id);
    s.starts += 1;
    const refuse = (status, message) => Object.assign(new Error(message), { response: { status, data: { success: false, message } } });
    if (this.noCredit) throw refuse(402, 'Insufficient credit');
    if (s.running) return this.answer({ status: 'running', message: 'Transcription already running' });
    if (this.refuseAfterStop && s.stops) throw refuse(500, 'Failed to update transcription status');
    Object.assign(s, { running: true, deaf: this.deafStarts, stopped: null, reason: '', to: body.ws_connection_id });
    this.state.transcripts.push({ id, wsId: body.ws_connection_id });
    if (!this.quietStarts && !s.deaf) this.send(s, { channel: 'rtstream', rtstream_id: id, data: { type: 'transcript_started' } });
    return this.answer({ status: 'running', start: new Date().toISOString() });
  }

  answer(a) {
    this.answers.push(a);
    return a;
  }

  async stop(id) {
    this.net();
    const s = this.of(id);
    s.stops += 1;
    this.state.transcriptStops.push({ id });
    const end = () => this.halt(s);
    if (this.lateStops > 0) {
      this.lateStops -= 1;
      this.waiting.push(end);
      return new Promise(() => {});
    }
    end();
    return { status: 'stopped' };
  }

  halt(s, reason = '') {
    Object.assign(s, { running: false, stopped: Date.now(), reason, to: null, open: null });
  }

  /** The stops that were not answered take effect now. */
  settle() {
    for (const end of this.waiting.splice(0)) end();
  }

  status(id) {
    this.net();
    const s = this.of(id);
    if (!s.starts) return { status: 'not_configured' };
    return { status: s.running ? 'running' : 'stopped', end: s.stopped ? new Date(s.stopped).toISOString() : null, ...(s.reason ? { stoppedReason: s.reason } : {}) };
  }

  read(id, { start = 0, end = Infinity, page = 1, pageSize = 100 } = {}) {
    this.net();
    if (this.broken) throw Object.assign(new Error('Error 500'), { response: { status: 500, data: { success: false } } });
    const answer = (part, more) => ({ transcriptionRecords: part, ...(this.more === 'none' ? {} : { nextPage: more && this.more !== 'never' }), totalCount: part.length, page, pageSize });
    if (this.emptyStore) return answer([], false);
    const lines = this.of(id).lines.filter((l) => l.start >= start && l.start <= end).sort((a, b) => a.start - b.start);
    const part = lines.slice(0, Math.min(pageSize, this.cap, this.sizes.shift() ?? Infinity));
    return answer(part, part.length < lines.length || part.length === pageSize);
  }

  send(s, msg) {
    const socket = this.state.sockets.find((w) => w.connectionId === s.to);
    if (!socket || socket.closed) s.to = null; // nobody there: never tried again
    else socket.push(msg);
  }

  /** VideoDB takes the side's connection for gone, though it is open. */
  gone(side) {
    this.sides[side].to = null;
  }

  /** VideoDB begins the side's session again by itself: the speakers' letters begin again. */
  beginAgain(side) {
    const s = this.sides[side];
    if (s.to) this.send(s, { channel: 'rtstream', rtstream_id: s.id, data: { type: 'transcript_started' } });
  }

  /** A sentence said `ago` ms before now. Without a running transcript nobody writes it down. */
  say(side, text, ago = 0, speaker = null) {
    const s = this.sides[side];
    if (!s.running || s.deaf) return;
    const end = Date.now() - ago;
    const line = { text, start: (end - 5) / 1000, end: end / 1000, ...(speaker ? { speaker } : {}) };
    s.lines.push(line);
    if (s.to) this.send(s, { channel: 'transcript', data: { text, is_final: true, start: end - 5, end, ...(speaker ? { speaker } : {}) } });
  }
}

module.exports = { FakeTranscripts };
