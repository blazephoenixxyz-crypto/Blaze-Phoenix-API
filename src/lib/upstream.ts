// Reading an upstream answer (RPC node, DexScreener, the static facts.json) with a byte ceiling.
// `res.json()` buffers whatever the other side sends; a hostile or broken endpoint can stream
// without end. This reader counts bytes as they arrive and, past the ceiling, cancels the
// stream and throws, so every caller's existing catch moves on to the next endpoint.

/** Largest upstream answer read, in bytes: the same ceiling the Hermes plugin reads (bp.py _http). */
export const MAX_UPSTREAM_BYTES = 4_000_000;

/** Upstream fetches never follow a redirect: a 3xx comes back as itself (not ok) and is skipped.
 *  ('manual', not 'error': Workers without the fetch_redirect_error flag throw on 'error'.) */
export const UPSTREAM_REDIRECT = 'manual' as const;

/** A body read past its ceiling: the stream was cancelled at the first chunk over it. */
export class BodyOverCap extends Error {
  constructor(readonly cap: number) { super(`body over ${cap} bytes`); }
}

/** The one byte-counting reader, for upstream answers and inbound requests alike: counts bytes as
 *  they arrive and, past `cap`, cancels the stream and throws BodyOverCap (a read failure throws
 *  as it is). The ceiling has no default: each caller names its own (inbound and upstream bodies
 *  are different questions). A null stream is an empty body. */
export async function readBytesCapped(body: ReadableStream<Uint8Array> | null, cap: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (body) {
    const reader = body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > cap) {
        await reader.cancel().catch(() => {});
        throw new BodyOverCap(cap);
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) { bytes.set(c, at); at += c.byteLength; }
  return bytes;
}

export async function readJsonCapped(res: Response, cap: number = MAX_UPSTREAM_BYTES): Promise<unknown> {
  if (!res.body) throw new Error('upstream answer has no body');
  return JSON.parse(new TextDecoder().decode(await readBytesCapped(res.body, cap)));
}
