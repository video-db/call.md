'use strict';

/**
 * A promise with a time limit: settles as the promise does (a plain value resolves at once), or rejects after ms
 * with an Error that says message and has code 'timeout'. Its timer is cleared once either happens. unref: the
 * timer does not keep the process alive while it waits.
 *
 * The files that wait on the capture program, VideoDB and the recorder each keep a one-line wrapper that words
 * its own message.
 */
function deadline(promise, ms, message, { unref = false } = {}) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(message), { code: 'timeout' })), ms);
      if (unref && timer.unref) timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

module.exports = { deadline };
