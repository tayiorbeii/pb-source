import { type TestLogger } from '@paperback/types'
import { TestSuite, registerDefaultTests } from './suite.js'
import { BC } from '../BC/main.js'
import sourceInfo from '../BC/pbconfig.js'

export async function runTests(logger: TestLogger) {
  const suite = new TestSuite('BC tests', logger)
  registerDefaultTests(suite, BC, sourceInfo, {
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
      | Awaited<ReturnType<typeof BC.getMangaDetails>>
      | undefined
    if (!sourceManga) throw new Error('getMangaDetails must pass first')
    const chapters = await BC.getChapters(sourceManga)
    if (!chapters.length) throw new Error('Expected at least one chapter')
    suite.state['ChapterProviding.getChapters'] = chapters
  })

  suite.test('getChapterDetails', async () => {
    const sourceManga = suite.state['MangaProviding.getMangaDetails'] as
      | Awaited<ReturnType<typeof BC.getMangaDetails>>
      | undefined
    const chapters = suite.state['ChapterProviding.getChapters'] as
      | Awaited<ReturnType<typeof BC.getChapters>>
      | undefined
    if (!sourceManga || !chapters?.length) throw new Error('previous tests must pass first')
    const details = await BC.getChapterDetails(chapters[0])
    if (!details.pages.length) throw new Error('Expected at least one page')
    if (!details.pages[0].startsWith('http')) throw new Error(`Invalid page URL: ${details.pages[0]}`)
  })

  await suite.run()
}
