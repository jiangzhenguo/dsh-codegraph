// Relation responses also include targets describing the input symbol.
const RESULT_LISTS = [
  'files', 'hits', 'projects', 'results', 'callers', 'callees', 'affected',
  'affectedTests', 'targets', 'members', 'items'
]

export function fitJson(payload, maxChars = 200000) {
  const text = JSON.stringify(payload)
  if (text.length <= maxChars) return text
  const notice = '{"truncated":true}'
  if (notice.length > maxChars) throw new RangeError('JSON budget cannot fit a truncation notice')

  const array = Array.isArray(payload)
  const data = array ? { items: payload } : payload
  const field = RESULT_LISTS.find(key => Array.isArray(data[key]) && data[key].length)
  if (field) {
    const rows = data[field]
    // Count the marker itself in each candidate, including changes in digit width.
    const render = kept => {
      const truncated = { kept, dropped: rows.length - kept }
      if (!array) truncated.field = field
      if (data.truncated !== undefined) truncated.upstream = data.truncated
      return JSON.stringify({ ...data, [field]: rows.slice(0, kept), truncated })
    }
    let best = render(0)
    if (best.length <= maxChars) {
      let low = 1
      let high = rows.length - 1
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        const candidate = render(mid)
        if (candidate.length <= maxChars) {
          best = candidate
          low = mid + 1
        } else high = mid - 1
      }
      return best
    }
  }

  // Even the metadata alone can exceed the budget in a large workspace.
  if (data.errors?.length) {
    const errors = JSON.stringify({ truncated: true, errors: data.errors })
    if (errors.length <= maxChars) return errors
    const count = JSON.stringify({ truncated: true, errorCount: data.errors.length })
    if (count.length <= maxChars) return count
  }
  return notice
}
