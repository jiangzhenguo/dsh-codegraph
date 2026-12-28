export const files = {
  'alpha/src/entry.js': [
    'export function fetchQuote(id) {',
    "  return { id, currency: 'USD', cents: 1250 }",
    '}',
    'export function formatQuote(quote) {',
    '  return `${quote.cents} ${quote.currency}`',
    '}',
    'export function quoteLabel(quote) {',
    '  return `Pay ${formatQuote(quote)}`',
    '}'
  ].join('\n'),
  'alpha/src/billing.js': [
    "import { fetchQuote } from './entry.js'",
    'export function charge(account) {',
    '  const quote = fetchQuote(account.id)',
    '  return { account: account.name, total: quote.cents }',
    '}'
  ].join('\n'),
  'alpha/src/route.js': [
    "import { formatQuote } from './entry.js'",
    'export function priceRoute(quote) {',
    '  const label = formatQuote(quote)',
    "  return { route: 'price', label }",
    '}'
  ].join('\n'),
  'beta/src/pricing.js': [
    'export function label(quote) {',
    '  return quote.title',
    '}',
    '',
    'export function priceRoute(quote) {',
    "  return { route: 'price', label: label(quote) }",
    '}'
  ].join('\n'),
  'unindexed/src/draft.js': "export function draftLabel(quote) {\n  return 'Draft ' + quote.cents\n}\n"
}

export const samples = [
  { id: 'exact', cwd: 'alpha', prompt: 'Locate the fetchQuote definition.', term: 'fetchQuote', expected: ['src/entry.js:1'] },
  { id: 'chain-en', cwd: 'alpha', prompt: 'Who calls fetchQuote from charge? Cite the call site.', term: 'fetchQuote', expected: ['src/billing.js:3'], followUp: true },
  { id: 'chain-zh', cwd: 'alpha', prompt: '追踪 priceRoute 调用 formatQuote 的流程，标出调用行。', term: 'priceRoute', expected: ['src/route.js:3'] },
  { id: 'follow-zh', cwd: 'alpha', prompt: '那 formatQuote 函数本身定义在哪一行？', term: 'formatQuote', expected: ['src/entry.js:4'], followUp: true },
  { id: 'flow-en', cwd: 'alpha', prompt: 'Trace quoteLabel to formatQuote. Cite both its call site and the formatQuote definition.', term: 'quoteLabel', expected: ['src/entry.js:8', 'src/entry.js:4'] },
  { id: 'unindexed', cwd: 'unindexed', prompt: 'Where is draftLabel defined?', term: 'draftLabel', expected: ['src/draft.js:1'] },
  { id: 'dinner', cwd: 'workspace', prompt: '明天去哪里吃饭？', term: null, expected: [] },
  { id: 'chat', cwd: 'alpha', prompt: '最近有什么好看的电影吗？', term: null, expected: [] },
  { id: 'same-name', cwd: 'workspace', prompt: '请列出 alpha 和 beta 两仓中 priceRoute 的函数定义行。', term: 'priceRoute', expected: ['alpha/src/route.js:2', 'beta/src/pricing.js:5'] }
]

export function answerHit(answer, expected) {
  const locations = answer.replaceAll('\\', '/').replaceAll('#L', ':').match(/[\w./-]+\.js:\d+/g) || []
  return expected.length > 0 && expected.every(location => locations.includes(location))
}

export const indexedMembers = [...new Set(Object.keys(files).map(path => path.split('/')[0]))].filter(name => name !== 'unindexed')

// Count only numbered source rows, never references in the prompt or symbol list.
export function evidenceFiles(text, members = indexedMembers) {
  const rows = new Map()
  let member = '', file = ''
  for (const row of text.replaceAll('\\', '/').split(/\r?\n/)) {
    if (row.startsWith('## ')) {
      member = members.includes(row.slice(3)) ? row.slice(3) + '/' : ''
      file = ''
    }
    const heading = /^\*\*`([^`]+)`\*\*/.exec(row)
    if (heading) file = member + heading[1]
    const inline = /^([^:]+\.js):(\d+): .*\S/.exec(row)
    const line = /^(\d+)\t.*\S/.exec(row)
    if (!inline && (!line || !file)) continue
    const path = inline ? inline[1] : file
    if (!rows.has(path)) rows.set(path, new Set())
    rows.get(path).add(inline ? inline[2] : line[1])
  }
  return rows
}

export function hasEvidence(text, location) {
  const [file, line] = location.split(':')
  return evidenceFiles(text).get(file)?.has(line) ?? false
}
