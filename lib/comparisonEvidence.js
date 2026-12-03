const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { createGunzip } = require('node:zlib');

// The public JSON contract stays intact. Only the requested archive is read;
// decompressed comparison data is never assembled into a JS object/string.
async function sendComparisonEvidence(res, envelope, archive) {
  if (archive == null) return res.json(envelope);
  const { comparison, ...metadata } = envelope;
  const prefix = JSON.stringify(metadata);
  res.type('application/json');
  async function* body() {
    yield prefix.slice(0, -1) + (prefix.length > 2 ? ',' : '') + '"comparison":';
    const input = Readable.from([archive]);
    const decoder = input.pipe(createGunzip());
    try {
      for await (const chunk of decoder) yield chunk;
      yield '}';
    } finally {
      input.destroy();
      decoder.destroy();
    }
  }
  await pipeline(Readable.from(body()), res);
}

module.exports = { sendComparisonEvidence };
