// groupFilter.ts - 前端列表筛选纯函数（脱离组件库可直接单测）

export function filterByTitleOrDate<T extends { title: string; date: string }>(list: T[], searchText: string): T[] {
  const kw = searchText.trim().toLowerCase()
  if (!kw) return list
  return list.filter((f) => f.title.toLowerCase().includes(kw) || f.date.toLowerCase().includes(kw))
}
