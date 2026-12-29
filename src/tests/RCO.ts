import { type TestLogger } from '@paperback/types'
import { TestSuite, registerDefaultTests } from './suite.js'
import { RCO } from '../RCO/main.js'
import sourceInfo from '../RCO/pbconfig.js'

export async function runTests(logger: TestLogger) {
  const suite = new TestSuite('RCO tests', logger)
  registerDefaultTests(suite, RCO, sourceInfo, {
    searchResultsProviding: {
      getSearchResults: [{ title: 'batman' }, undefined],
    },
    chapterProviding: {
      getChapters: false,
      getChapterDetails: false,
    },
  })

  suite.test('getChapters', async () => {
    const sourceManga = suite.state['MangaProviding.getMangaDetails'] as
      | Awaited<ReturnType<typeof RCO.getMangaDetails>>
      | undefined
    if (!sourceManga) throw new Error('getMangaDetails must pass first')
    const chapters = await RCO.getChapters(sourceManga)
    if (!chapters.length) throw new Error('Expected at least one chapter')
    suite.state['ChapterProviding.getChapters'] = chapters
  })

  suite.test('getChapterDetails', async () => {
    const sourceManga = suite.state['MangaProviding.getMangaDetails'] as
      | Awaited<ReturnType<typeof RCO.getMangaDetails>>
      | undefined
    const chapters = suite.state['ChapterProviding.getChapters'] as
      | Awaited<ReturnType<typeof RCO.getChapters>>
      | undefined
    if (!sourceManga || !chapters?.length) throw new Error('previous tests must pass first')
    const details = await RCO.getChapterDetails(chapters[0])
    if (!details.pages.length) throw new Error('Expected at least one page')
    if (!details.pages[0].startsWith('http')) throw new Error(`Invalid page URL: ${details.pages[0]}`)
  })

  await suite.run()
}
