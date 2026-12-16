'use strict';

const crypto = require('crypto');

// Meeting IDs can contain titles. Use an opaque identifier in notification history.
function identifier(id) {
  return 'call-page-' + crypto.createHash('sha256').update(id).digest('hex');
}

function options(platform, row, title, body) {
  if (!row) return {};
  const id = identifier(row);
  if (platform === 'darwin') return { id };
  if (platform !== 'win32') return {};
  const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return { toastXml: `<toast launch="${id}"><visual><binding template="ToastGeneric"><text>${escape(title)}</text><text>${escape(body)}</text></binding></visual></toast>` };
}

// Electron passes a notification identifier on macOS and the toast launch argument on Windows.
function listen({ app, Notification, platform, list, open, report }) {
  let launchId;
  if (platform === 'darwin') app.once('ready', (_, launch) => { launchId = launch?.identifier; });
  const activate = token => {
    if (typeof token !== 'string' || !/^call-page-[0-9a-f]{64}$/.test(token)) return;
    const id = list().find(row => identifier(row) === token);
    if (id) open(id);
  };
  return async () => {
    try {
      if (platform === 'win32') Notification.handleActivation?.(details => activate(details.arguments));
      if (platform === 'darwin') {
        activate(launchId);
        const history = await Notification.getHistory?.();
        for (const notice of history || []) {
          if (notice.id.startsWith('call-page-')) notice.on('click', () => activate(notice.id));
        }
      }
    } catch (error) {
      report(error);
    }
  };
}

module.exports = { options, listen };
