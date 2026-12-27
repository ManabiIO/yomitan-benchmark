const filters = document.querySelector('[data-filters]')

if (filters) {
  const datasetSelect = document.getElementById('dataset-filter')
  const runSelect = document.getElementById('run-filter')
  const sortSelect = document.getElementById('sort-filter')
  const allOptions = [...runSelect.options].map(option => option.cloneNode(true))
  const datasetOptions = [...datasetSelect.options]
  const defaultDataset = datasetOptions[0].value
  const panels = [...document.querySelectorAll('[data-run-id]')]
  const defaultRows = new Map(panels.map(panel => [panel, [...panel.querySelectorAll('.result-row')]]))
  const emptyState = document.querySelector('[data-empty-state]')
  const status = document.querySelector('[data-filter-status]')

  function restoreSelection() {
    const parameters = new URLSearchParams(location.search)
    const fragmentRun = location.hash.startsWith('#run-') ? location.hash.slice(5) : null
    const requestedRun = parameters.get('run') ?? fragmentRun
    const run = allOptions.find(option => option.value === requestedRun)
    const dataset = datasetOptions.find(option => option.value === parameters.get('dataset'))
    datasetSelect.value = run?.dataset.datasetKey || dataset?.value || defaultDataset
    const sort = parameters.get('sort')
    sortSelect.value = [...sortSelect.options].some(option => option.value === sort) ? sort : 'total'
    updateRuns(run?.value)
  }

  function updateRuns(preferredRun, updateUrl = false) {
    const matching = allOptions.filter(option => option.dataset.datasetKey === datasetSelect.value)
    runSelect.replaceChildren(...matching.map(option => option.cloneNode(true)))
    runSelect.disabled = matching.length === 0
    if (matching.some(option => option.value === preferredRun)) runSelect.value = preferredRun
    if (!matching.length) {
      const option = document.createElement('option')
      option.textContent = 'No published runs'
      option.value = ''
      runSelect.append(option)
    }
    updateVisible(updateUrl)
  }

  function sortRows(panel) {
    const sort = sortSelect.value
    const rows = defaultRows.get(panel).map(row => {
      const median = (metric, attribute) => Number(row.querySelector(`[data-metric="${metric}"]`).dataset[attribute] ?? Infinity)
      return {
        row,
        total: median('importAndFirstLookupMs', 'medianMs'),
        import: median('durationMs', 'medianMs'),
        lookup: median('firstLookupMs', 'medianMs'),
        storage: median('storageBytes', 'medianBytes'),
      }
    })
    rows.sort((a, b) => a[sort] - b[sort] || (sort === 'storage' ? a.total - b.total : 0)
      || a.import - b.import || a.row.dataset.project.localeCompare(b.row.dataset.project))
    panel.querySelector('.result-list').append(...rows.map(item => item.row))
    const totalMeasured = rows.some(item => Number.isFinite(item.total))
    const totalDescription = totalMeasured ? 'Sorted by import + first lookup time.' : 'First lookup not measured; showing import order.'
    let description = totalDescription
    if (sort === 'import') description = 'Sorted by import time.'
    if (sort === 'lookup') {
      description = rows.some(item => Number.isFinite(item.lookup)) ? 'Sorted by first lookup time.' : 'First lookup not measured; showing import order.'
    }
    if (sort === 'storage') {
      description = rows.some(item => Number.isFinite(item.storage)) ? 'Sorted by dictionary storage.'
        : `Dictionary storage ${panel.hasAttribute('data-storage-protocol') ? 'unavailable' : 'not measured'}. ${totalDescription}`
    }
    panel.querySelector('[data-sort-note]').textContent = description
    return description
  }

  function updateVisible(updateUrl = true) {
    let visible
    for (const panel of panels) {
      const matches = panel.dataset.runId === runSelect.value && panel.dataset.datasetKey === datasetSelect.value
      panel.hidden = !matches
      if (matches) visible = panel
    }
    emptyState.hidden = Boolean(visible)
    sortSelect.disabled = !visible
    const description = visible ? sortRows(visible) : ''
    status.textContent = visible ? `${visible.querySelector('h3').textContent}. ${visible.querySelector('[data-completion]').textContent}. ${description}` : 'No published runs for this dictionary.'
    if (updateUrl) {
      const url = new URL(location.href)
      url.searchParams.set('dataset', datasetSelect.value)
      if (runSelect.value) url.searchParams.set('run', runSelect.value)
      else url.searchParams.delete('run')
      if (sortSelect.value !== 'total') url.searchParams.set('sort', sortSelect.value)
      else url.searchParams.delete('sort')
      url.hash = ''
      if (url.href !== location.href) history.pushState(null, '', url)
    }
  }

  datasetSelect.addEventListener('change', () => {
    updateRuns(runSelect.value, true)
  })
  runSelect.addEventListener('change', () => updateVisible())
  sortSelect.addEventListener('change', () => updateVisible())
  window.addEventListener('popstate', restoreSelection)
  window.addEventListener('hashchange', restoreSelection)
  restoreSelection()
  filters.hidden = false
}
