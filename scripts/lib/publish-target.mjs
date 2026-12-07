// The artifacts project a release build is made for, set by CALL_MD_PUBLISH_TO: call.md, where the
// app looks for updates, or call.md-v2 for 2.0.4 alone, the release that brings 2.0.0 to 2.0.3 across.
// File names and the feed's links follow it.
export const PROJECTS = ['call.md', 'call.md-v2'];
export const PUBLISH_PROJECT = process.env.CALL_MD_PUBLISH_TO || 'call.md';
if (!PROJECTS.includes(PUBLISH_PROJECT)) throw new Error(`CALL_MD_PUBLISH_TO is ${PUBLISH_PROJECT}; it can be ${PROJECTS.join(' or ')}`);
export const PUBLISH_BASE = `https://artifacts.videodb.io/${PUBLISH_PROJECT}`;
