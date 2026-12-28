'use strict';

const fs = require('fs');

/**
 * Another program holds a file: its reads are refused, times times (or until release()), as an antivirus scan does on
 * Windows. Returns { refused() how many were, release() }; it ends with the test.
 */
function holdReads(t, file, { times = Infinity, code = 'EBUSY' } = {}) {
  const read = fs.readFileSync;
  let left = times;
  let refused = 0;
  const release = () => { left = 0; };
  fs.readFileSync = (target, ...rest) => {
    if (left > 0 && String(target) === String(file)) {
      left -= 1;
      refused += 1;
      throw Object.assign(new Error(`${code}: resource busy or locked`), { code, syscall: 'open' });
    }
    return read(target, ...rest);
  };
  t.after(() => { fs.readFileSync = read; });
  return { refused: () => refused, release };
}

module.exports = { holdReads };
