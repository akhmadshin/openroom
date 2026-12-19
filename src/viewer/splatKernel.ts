/** SPZ flag bit: the cloud was trained with Mip-Splatting anti-aliasing. */
export const SPZ_ANTIALIAS_FLAG = 0x01

/**
 * Classic 3DGS screen filter, in px². Widens the splat and leaves opacity alone.
 * Spark adds this as preBlurAmount.
 */
export const CLASSIC_PRE_BLUR = 0.3

/**
 * Same filter with the opacity scale Spark applies for anti-aliased training.
 * Spark adds this as blurAmount.
 */
export const ANTIALIAS_BLUR = 0.3

const NGSP = [0x4e, 0x47, 0x53, 0x50] as const
const FLAGS_OFFSET = 14

export type SplatKernel = {
  blurAmount: number
  preBlurAmount: number
}

/**
 * SuperSplat's default Min Splat Size, in pixels of major-axis diameter
 * `2 * sqrt(2 * λ)`.
 */
export const SUPERSPLAT_MIN_SPLAT_SIZE = 2

/**
 * SuperSplat floors the minor eigenvalue here, in px², after the size test.
 * The classic 0.3 px² dilation already keeps that axis above this, so the
 * floor only binds when the screen filter is smaller.
 */
export const MINOR_EIGEN_FLOOR = 0.1

/**
 * Spark `minPixelRadius` that drops the same splats as SuperSplat's major-axis
 * test. Spark compares `maxStdDev * sqrt(λ)` and culls only when both axes are
 * under the uniform. The minor axis is never the larger one, so the test is
 * the major axis. For a diameter of 2 px the variance cut is λ < 1/2, and the
 * uniform is `maxStdDev * sqrt(1/2)`, not 2.
 */
export function sparkMinPixelRadius(
  maxStdDev: number,
  minSplatSize = SUPERSPLAT_MIN_SPLAT_SIZE,
): number {
  const sigma = minSplatSize / (2 * Math.SQRT2)
  return maxStdDev * sigma
}

const SIZE_CULL = `    float scale1 = min(maxPixelRadius, adjustedStdDev * sqrt(eigen1));
    float scale2 = min(maxPixelRadius, adjustedStdDev * sqrt(eigen2));
    if (scale1 < minPixelRadius && scale2 < minPixelRadius) {
        return;
    }`

/**
 * Floor the minor axis after Spark's size test, matching the SuperSplat
 * projector. Flooring first would let an inflated minor axis keep a splat
 * the major-axis test should drop.
 */
export function floorMinorEigenvalue(vertexShader: string): string {
  const floored = `${SIZE_CULL}

    eigen2 = max(eigen2, ${MINOR_EIGEN_FLOOR.toFixed(1)});
    scale2 = min(maxPixelRadius, adjustedStdDev * sqrt(eigen2));`
  const found = vertexShader.split(SIZE_CULL).length - 1
  if (found !== 1) {
    throw new Error(
      `Spark splat vertex shader has ${found} size-cull sites; expected 1`,
    )
  }
  return vertexShader.replace(SIZE_CULL, floored)
}

/** SuperSplat Auto: compensate only when the file says it was trained that way. */
export function splatKernel(flags: number): SplatKernel {
  if ((flags & SPZ_ANTIALIAS_FLAG) !== 0) {
    return { blurAmount: ANTIALIAS_BLUR, preBlurAmount: 0 }
  }
  return { blurAmount: 0, preBlurAmount: CLASSIC_PRE_BLUR }
}

/**
 * Flags from an NGSP header. Byte 14 is the flag field in versions 2–4.
 * Anything that is not an NGSP header, including gzip SPZ, reads as classic.
 */
export function spzFlags(bytes: Uint8Array): number {
  if (bytes.length <= FLAGS_OFFSET) return 0
  if (
    bytes[0] !== NGSP[0] ||
    bytes[1] !== NGSP[1] ||
    bytes[2] !== NGSP[2] ||
    bytes[3] !== NGSP[3]
  ) {
    return 0
  }
  return bytes[FLAGS_OFFSET]
}

/**
 * The probe must not use the splat URL. A cached 206 for that URL is replayed
 * as the whole file, and Spark then reports a truncated SPZ v4 stream.
 */
function headerProbeUrl(url: string): string {
  const hashAt = url.indexOf('#')
  const bare = hashAt === -1 ? url : url.slice(0, hashAt)
  const hash = hashAt === -1 ? '' : url.slice(hashAt)
  const join = bare.includes('?') ? '&' : '?'
  return `${bare}${join}probe=header${hash}`
}

/**
 * First 32 bytes only. A full-body response is cancelled so a room file is not
 * downloaded twice. `no-store` keeps that 206 out of the HTTP cache.
 */
export async function readSpzFlags(
  url: string,
  signal?: AbortSignal,
): Promise<number> {
  const response = await fetch(headerProbeUrl(url), {
    headers: { Range: 'bytes=0-31' },
    cache: 'no-store',
    signal,
  })
  if (response.status !== 206) {
    await response.body?.cancel()
    return 0
  }
  const bytes = new Uint8Array(await response.arrayBuffer())
  return spzFlags(bytes)
}

/**
 * Second download after a short body. `reload` replaces a cached 206 of `url`
 * with the full response, so the next visit does not hit the same entry.
 */
export async function reloadSplatBytes(
  url: string,
  signal: AbortSignal | undefined,
  onProgress: (loaded: number, total: number | null) => void,
): Promise<Uint8Array> {
  const response = await fetch(url, { cache: 'reload', signal })
  if (!response.ok || !response.body) {
    throw new Error(`Failed to load splat (${response.status})`)
  }
  const totalHeader = Number(response.headers.get('content-length'))
  const total =
    Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : null
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.byteLength
    onProgress(loaded, total)
  }
  const bytes = new Uint8Array(loaded)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}
