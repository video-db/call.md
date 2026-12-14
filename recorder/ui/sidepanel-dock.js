'use strict';

/*
 * The popped-out transcript's bottom (sidepanel.html .foot): suggested questions, Stop and Ask. Stop stops the
 * recording as the bar's Stop does. A suggestion, or a question typed in Ask, opens the assistant Ask uses
 * (sidepanel-rules.js askWith, its mark in the field) with that question about this call; main.js checks the question
 * and cuts it to length. Suggestions that do not fit scroll sideways, and the row fades where there are more.
 */
window.CallmdSideDock = {
  mount({ $, store, send, rules: R, keys }) {
    const input = $('ask');
    const chips = $('chips');
    let markOf;

    function showAssistant(app) {
      // Signed out there is no account for Claude or ChatGPT to read: no Ask, and no suggestions for it.
      const out = !(app && app.signedIn);
      $('ask-box').hidden = out;
      chips.hidden = out;
      const { id, name } = R.askWith(app);
      if (markOf === id) return;
      markOf = id;
      $('ask-mark').innerHTML = MARKS[id] || ''; // marks.js (loaded first): the assistants' own marks, as on the bar
      input.placeholder = name ? `Ask ${name} about this call` : 'Ask about this call';
      input.setAttribute('aria-label', input.placeholder);
    }
    store.on((s, changed) => {
      if (changed.has('app')) showAssistant(s.app);
    });

    const ask = (question) => {
      if (question.trim()) send({ type: 'ask', question: question.trim() });
    };
    for (const s of R.SUGGESTIONS) {
      const chip = Object.assign(document.createElement('button'), { type: 'button', className: 'chip', textContent: s });
      chip.addEventListener('click', (e) => {
        e.stopPropagation();
        ask(s);
      });
      chips.append(chip);
    }
    function chipEdges() {
      chips.classList.toggle('more-start', chips.scrollLeft > 1);
      chips.classList.toggle('more-end', chips.scrollLeft + chips.clientWidth < chips.scrollWidth - 1);
    }
    chips.addEventListener('scroll', chipEdges, { passive: true });
    // A wheel turned on the suggestions scrolls them sideways.
    chips.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      chips.scrollLeft += e.deltaY;
      e.preventDefault();
    }, { passive: false });
    window.addEventListener('resize', chipEdges);
    document.fonts.ready.then(chipEdges);

    $('stop').addEventListener('click', (e) => {
      e.stopPropagation();
      send({ type: 'stop' });
    });

    const done = () => {
      input.value = '';
      $('send').disabled = true;
      input.blur();
    };
    const askTyped = () => {
      if (!input.value.trim()) return;
      ask(input.value);
      done();
    };
    input.addEventListener('pointerdown', () => keys.want(input));
    $('ask-box').addEventListener('pointerdown', (e) => {
      if (!e.target.closest('button')) keys.want(input);
    });
    input.addEventListener('input', () => {
      $('send').disabled = !input.value.trim();
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        askTyped();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        done();
      }
    });
    input.addEventListener('blur', keys.done);
    $('send').addEventListener('pointerdown', (e) => e.preventDefault()); // the keyboard stays in the field
    $('send').addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      askTyped();
    });
    showAssistant(store.get().app);
    return {};
  },
};
