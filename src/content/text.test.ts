import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { hasText } from './text'

/**
 * 文案完整性（#41）：源码里 `t('...')` / `f('...')` 用到的静态 key 必须在 ui.json 里存在。
 * t() 找不到 key 会原样返回 key，界面上就会出现 `dry.next` 这种字面量——只有看图才能发现，
 * 所以这里用一条测试兜住。动态 key（模板字符串）不在扫描范围，仍靠各阶段的文案测试。
 */
function tsxFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) out.push(...tsxFiles(path))
    else if (name.endsWith('.tsx')) out.push(path)
  }
  return out
}

function staticKeys(): string[] {
  const srcDir = fileURLToPath(new URL('..', import.meta.url))
  const keys = new Set<string>()
  for (const file of tsxFiles(srcDir)) {
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/\bt\(\s*'([^']+)'\s*\)/g)) keys.add(match[1])
    for (const match of source.matchAll(/\bf\(\s*'([^']+)'/g)) keys.add(match[1])
  }
  return [...keys].sort()
}

describe('文案：源码里用到的 key 都在 ui.json 里', () => {
  it('没有缺失的 key（缺一个就会在界面上显示字面量）', () => {
    const keys = staticKeys()
    // 扫描本身要有效：源码里静态 key 少于 30 个说明正则或路径坏了
    expect(keys.length).toBeGreaterThan(30)
    expect(keys.filter((key) => !hasText(key))).toEqual([])
  })
})
