# What's new content

One file per version, `<version>.json`, read by `lib/education.js` and bundled with the app. The release owner fills it at freeze; feature owners check each item's wording, target and platforms.

- `items`: at most three, each `{ "id", "title", "body", "target" }`. `target` must be a key of `TARGETS` in `lib/education.js`; any other target is dropped. No links or markup.
- `notes`: plain lines for the release notes on the What's new page.
- An empty `items` list is a quiet release: no card after the update and no dot in the sidebar.
