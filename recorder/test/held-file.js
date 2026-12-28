'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Another program holds a file: its reads are refused, times times (or until release()), as an antivirus scan does on
 * Windows. Returns { refused() how many were, release() }; it ends with the test.
 */
function holdReads(t, file, { times = Infinity, code = 'EBUSY' } = {}) {
  const read = fs.readFileSync;
  const { realpathSync } = fs;
  // The page and the call's own steps name the same file by different paths where the temp folder is a link.
  const same = target => String(target) === String(file) || (path.basename(String(target)) === path.basename(file) &&
    realpathSync(path.dirname(String(target))) === realpathSync(path.dirname(file)));
  let left = times;
  let refused = 0;
  const release = () => { left = 0; };
  fs.readFileSync = (target, ...rest) => {
    if (left > 0 && same(target)) {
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
