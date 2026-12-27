import assert from 'node:assert/strict';
import * as d from '../src/media/domain';
assert(d.accepts('image/jpeg',10n,90n,100n));
assert(!d.accepts('image/png',11n,90n,100n));
assert(!d.accepts('image/gif',10n,90n,100n));
assert(!d.CHAT_IMAGE_TYPES.includes('video/mp4'));
assert(!d.accepts('image/svg+xml',1n,0n,10n));
assert(!d.manages('MEMBER'));
