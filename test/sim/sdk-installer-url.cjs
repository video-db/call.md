'use strict';

// How the videodb package's capture installer builds its download address from binaryConfig.
// url: the published installer (the version alone). urlPerPlatform: an installer that lets the
// package name a version per computer (platformVersions), falling back to the version.
const url = (config, key) => `${config.baseUrl}/v${config.version}/capture-${key}.tar.gz`;
const urlPerPlatform = (config, key) => `${config.baseUrl}/v${(config.platformVersions && config.platformVersions[key]) || config.version}/capture-${key}.tar.gz`;

module.exports = { url, urlPerPlatform };
