'use strict';
// Preloaded into isolated test workers and spawned Node children before
// lib/fleet/vl-roots.js is imported. Seeds require.cache for
// lib/fleet/vl-claim-pin-manifest.json with the host's actual flock binary
// while preserving the release manifest's version and helper sha256.
// Fail-safe and silent: never throws, never writes to disk or stdio.
const { installaPreloadManifestHost } = require('./vl-host-pin.js');

installaPreloadManifestHost();
