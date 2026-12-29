import { describe, it, expect } from 'vitest'
// @ts-expect-error 扩展纯 JS ESM 模块直接导入测试
import { locateKeyframeInMp4, iterateBoxes, parseMoovVideoTrack } from '../bilibili-extension/src/content/core/mp4.js'

function u32(n: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n >>> 0, 0)
  return b
}

function box(type: string, payload: Buffer): Buffer {
  return Buffer.concat([u32(8 + payload.length), Buffer.from(type, 'ascii'), payload])
}

function fullBox(type: string, body: Buffer): Buffer {
  return box(type, Buffer.concat([Buffer.alloc(4), body]))
}

/** 构造最小可解析的 H.264 视频轨 moov（2 个样本） */
function buildMoovPayload(stszSampleCount = 2, sttsCount = 1): Buffer {
  // hdlr: contentStart 后依次是 version/flags(4) + predef(4) + 'vide'(4)，故 body 中 'vide' 在索引 4
  const hdlrBody = Buffer.alloc(12)
  Buffer.from('vide', 'ascii').copy(hdlrBody, 4)
  const hdlr = fullBox('hdlr', hdlrBody)

  // mdhd v0: timescale 位于 contentStart+12 → body 索引 8
  const mdhdBody = Buffer.alloc(12)
  mdhdBody.writeUInt32BE(1000, 8)
  const mdhd = fullBox('mdhd', mdhdBody)

  // avcC box（8 字节载荷，前 4 字节 codec config 用于拼 codec 串）
  const avcCPayload = Buffer.from([1, 0x42, 0xe0, 0x1e, 0xff, 0xe1, 0, 0])
  const avcC = box('avcC', avcCPayload)
  const avc1Content = Buffer.alloc(78) // VisualSampleEntry 固定 78 字节
  avc1Content.writeUInt16BE(1920, 24)
  avc1Content.writeUInt16BE(1080, 26)
  const avc1 = box('avc1', Buffer.concat([avc1Content, avcC]))
  const stsd = fullBox('stsd', Buffer.concat([u32(1), avc1]))

  const stts = fullBox('stts', Buffer.concat([u32(sttsCount), u32(2), u32(1000)]))
  const stsc = fullBox('stsc', Buffer.concat([u32(1), u32(1), u32(2), u32(1)]))
  const stsz = fullBox('stsz', Buffer.concat([
    u32(0), u32(stszSampleCount),
    Buffer.concat(Array.from({ length: 2 }, () => u32(10)))
  ]))
  const stco = fullBox('stco', Buffer.concat([u32(1), u32(24)])) // 样本在 ftyp(16) + mdat头(8) 之后 = 24

  const stbl = box('stbl', Buffer.concat([stsd, stts, stsc, stsz, stco]))
  const minf = box('minf', stbl)
  const mdia = box('mdia', Buffer.concat([hdlr, mdhd, minf]))
  const trak = box('trak', mdia)
  return box('moov', trak)
}

function makeFile(ftyp: Buffer, mdat: Buffer, moov: Buffer): Blob {
  return new Blob([ftyp, mdat, moov])
}

describe('mp4.js 边界与内存上限', () => {
  const ftyp = box('ftyp', Buffer.alloc(8))
  const sampleBytes = Buffer.alloc(20, 7)
  const mdat = box('mdat', sampleBytes)

  it('正常 faststart MP4 可解析关键帧样本', async () => {
    const moov = buildMoovPayload()
    const info = await locateKeyframeInMp4(makeFile(ftyp, mdat, moov), 0)
    expect(info.keyframeIndex).toBe(0)
    expect(info.sampleBuffer.byteLength).toBe(10)
    expect(info.codec).toMatch(/^avc1\./)
    // iterateBoxes 同时兼容 largesize 迭代
    const types: string[] = []
    for (const b of iterateBoxes(moov, 0, moov.length)) types.push(b.type)
    expect(types).toEqual(['moov'])
  })

  it('恶意小 stsz 声称 42 亿样本：在分配 TypedArray 前按 contentEnd 拒绝，绝不分配巨块内存', async () => {
    const evilMoov = buildMoovPayload(0xffffffff, 1)
    expect(() => parseMoovVideoTrack(evilMoov)).toThrow(/stsz/)
    await expect(locateKeyframeInMp4(makeFile(ftyp, mdat, evilMoov), 0)).rejects.toThrow(/moov/)
  })

  it('stts 行数声明超出 box 实际字节长度时立即拒绝', async () => {
    const evilMoov = buildMoovPayload(2, 0x10000000)
    expect(() => parseMoovVideoTrack(evilMoov)).toThrow(/stts/)
    await expect(locateKeyframeInMp4(makeFile(ftyp, mdat, evilMoov), 0)).rejects.toThrow(/moov/)
  })

  it('文件头 moov 声明大小超过 64MB 上限或超出实际文件大小时拒绝整块读取', async () => {
    const fakeMoovHeader = Buffer.alloc(8)
    fakeMoovHeader.writeUInt32BE(80 * 1024 * 1024, 0) // 80MB > 64MB
    fakeMoovHeader.write('moov', 4, 'ascii')
    const smallBlob = new Blob([fakeMoovHeader, Buffer.alloc(64)])
    await expect(locateKeyframeInMp4(smallBlob, 0)).rejects.toThrow(/moov/)

    // 声明 32MB（未超 64MB 但文件实际只有几百字节）：超出文件大小同样拒绝
    fakeMoovHeader.writeUInt32BE(32 * 1024 * 1024, 0)
    await expect(locateKeyframeInMp4(new Blob([fakeMoovHeader, Buffer.alloc(64)]), 0)).rejects.toThrow(/moov/)
  })

  it('完全没有 moov 时抛明确错误而非 null.length TypeError', async () => {
    const noMoov = new Blob([ftyp, mdat])
    await expect(locateKeyframeInMp4(noMoov, 0)).rejects.toThrow(/moov/)
    await expect(locateKeyframeInMp4(noMoov, 0)).rejects.not.toThrow(/reading 'length'/)
  })

  it('文件尾 64 位 largesize（size=1）moov 可通过尾部回扫找到并解析', async () => {
    const payloadMoov = buildMoovPayload()
    const moovPayloadBody = payloadMoov.subarray(8) // 去掉普通 8 字节 moov 头，只留内部 trak 内容
    const totalSize = 16 + moovPayloadBody.length
    const largeHeader = Buffer.alloc(16)
    largeHeader.writeUInt32BE(1, 0)
    largeHeader.write('moov', 4, 'ascii')
    largeHeader.writeBigUInt64BE(BigInt(totalSize), 8)
    const largeMoovBox = Buffer.concat([largeHeader, moovPayloadBody])

    const file = makeFile(ftyp, mdat, largeMoovBox)
    const info = await locateKeyframeInMp4(file, 0)
    expect(info.sampleBuffer.byteLength).toBe(10)
  })
})
