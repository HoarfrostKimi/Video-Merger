import { describe, expect, it } from 'vitest'
import { getInputFolders, normalizeInputFolders } from '../src/shared/inputFolders'

describe('inputFolders', () => {
  it('为空或非法输入返回空列表', () => {
    expect(normalizeInputFolders([])).toEqual([])
    expect(normalizeInputFolders(['', '   ', null, undefined, 42])).toEqual([])
  })

  it('保留顺序、去空去重并统一大小写/斜杠差异', () => {
    expect(
      normalizeInputFolders([
        '  D:/Recordings/Bilibili  ',
        'E:\\Recordings\\Douyin',
        'd:/recordings/bilibili',
        'E:/Recordings/Douyin/'
      ])
    ).toEqual(['D:/Recordings/Bilibili', 'E:\\Recordings\\Douyin'])
  })

  it('优先使用 inputFolders，并兼容旧 inputFolder/inputFolder2', () => {
    expect(
      getInputFolders({
        inputFolders: ['D:/B站', 'E:/抖音'],
        inputFolder: 'D:/旧目录',
        inputFolder2: 'E:/旧目录2'
      })
    ).toEqual(['D:/B站', 'E:/抖音'])

    expect(
      getInputFolders({
        inputFolders: [],
        inputFolder: 'D:/B站',
        inputFolder2: 'E:/抖音'
      })
    ).toEqual(['D:/B站', 'E:/抖音'])
  })
})