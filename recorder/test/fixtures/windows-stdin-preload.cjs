// For acp.test.js. // As Electron's utility process on Windows (lib/common/init.ts): process.stdin fixed as a stream already at its end.
const { Readable } = require('stream');
const EventEmitter = require('events');
const fs = require('fs');
const readline = require('readline');
const ended = new Readable();
ended.push(null);
Object.defineProperty(process, 'stdin', { configurable: false, enumerable: true, get() { return ended; } });
// And a parentPort, fed from fd 3 (the main process's postMessage).
const port = new EventEmitter();
process.parentPort = port;
readline.createInterface({ input: fs.createReadStream(null, { fd: 3 }) }).on('line', (l) => port.emit('message', { data: `${l}\n` }));
