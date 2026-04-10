import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib'
import { OPS } from 'pdfjs-dist'
import { pdfjs } from 'react-pdf'

import type { ProcessDocumentSection } from '../types/editor'
import type {
  PDFDocumentProxy,
  PDFPageProxy,
  TextItem,
} from 'pdfjs-dist/types/src/display/api'

export type ReconstructedAlignment = 'left' | 'center' | 'right' | 'justify'
export type ReconstructedPageSource = 'pdf-text' | 'ocr' | 'empty'

export type ReconstructionProgress = {
  stage: 'reading-page-text' | 'preparing-ocr' | 'running-ocr'
  pageNumber: number
  pageCount: number
}

export type ReconstructPdfForEditingOptions = {
  onProgress?: (progress: ReconstructionProgress) => void
}

export type ReconstructedTextBlock = {
  id: string
  lines: ReconstructedLine[]
  pageNumber: number
  x: number
  y: number
  width: number
  height: number
  align: ReconstructedAlignment
}

export type ReconstructedLine = {
  id: string
  spans: ReconstructedSpan[]
  y: number
  lineHeight: number
}

export type ReconstructedSpan = {
  id: string
  text: string
  fontSize: number
  fontName: string
  isBold: boolean
  isItalic: boolean
  color: string
  backgroundColor: string | null
  x: number
  y: number
  width: number
  height: number
}

export type ReconstructedPage = {
  pageNumber: number
  width: number
  height: number
  blocks: ReconstructedTextBlock[]
  source: ReconstructedPageSource
}

type NormalizedItem = {
  id: string
  text: string
  fontSize: number
  fontName: string
  isBold: boolean
  isItalic: boolean
  color: string
  backgroundColor: string | null
  x: number
  y: number
  width: number
  height: number
}

type TextDrawStyle = {
  text: string
  color: string
  fontName: string
  fontSize: number
}

const LINE_Y_TOLERANCE = 2
const BLOCK_GAP_THRESHOLD = 14
const SPAN_GAP_THRESHOLD_FACTOR = 0.48
const DEFAULT_RECONSTRUCTED_TEXT_COLOR = '#1a1a1a'
const DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR = '#ffffff'
const BACKGROUND_SAMPLE_RENDER_SCALE = 2
const EXPORT_BACKGROUND_SAMPLE_RENDER_SCALE = 2
const EDITED_TEXT_HORIZONTAL_NUDGE_PT = 0.8
const SPAN_BACKGROUND_LEFT_PADDING_PT = 0
const SPAN_BACKGROUND_RIGHT_PADDING_PT = 1.2
const CHROMATIC_BACKGROUND_LEFT_PADDING_FACTOR = 0.82
const RECONSTRUCTED_PAGE_SECTION_PREFIX = '__DOCFLOW_RECONSTRUCT_PAGE__:'
const OCR_RENDER_SCALE = 2
const OCR_FONT_SIZE_RATIO = 0.82
const OCR_LANGUAGE = 'por'

type TesseractProgressMessage = {
  progress: number
  status: string
}

type TesseractOutputFlags = {
  text?: boolean
  blocks?: boolean
  layoutBlocks?: boolean
}

type TesseractBoundingBox = {
  x0: number
  y0: number
  x1: number
  y1: number
}

type TesseractWord = {
  text: string
  bbox: TesseractBoundingBox
  font_name?: string
}

type TesseractLine = {
  words: TesseractWord[]
}

type TesseractParagraph = {
  lines: TesseractLine[]
}

type TesseractBlock = {
  paragraphs: TesseractParagraph[]
}

type TesseractRecognizeResult = {
  data: {
    blocks: TesseractBlock[] | null
  }
}

type TesseractWorker = {
  setParameters: (params: Record<string, string>) => Promise<unknown>
  recognize: (
    image: HTMLCanvasElement | OffscreenCanvas,
    options?: Record<string, unknown>,
    output?: TesseractOutputFlags,
  ) => Promise<TesseractRecognizeResult>
}

type TesseractModule = {
  createWorker: (
    langs?: string | string[],
    oem?: unknown,
    options?: {
      errorHandler?: (error: unknown) => void
      logger?: (message: TesseractProgressMessage) => void
    },
    config?: unknown,
  ) => Promise<TesseractWorker>
  PSM?: {
    SPARSE_TEXT?: string
  }
}

let sharedOcrWorkerPromise: Promise<TesseractWorker> | null = null

export async function reconstructPdfForEditing(
  pdfDocument: PDFDocumentProxy,
  options: ReconstructPdfForEditingOptions = {},
) {
  const reconstructedPages: ReconstructedPage[] = []

  for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
    reconstructedPages.push(
      await reconstructPageForEditing(pdfDocument, pageNumber, {
        ...options,
        pageCount: pdfDocument.numPages,
      }),
    )
  }

  return reconstructedPages
}

export async function reconstructPageForEditing(
  pdfDocument: PDFDocumentProxy,
  pageNumber: number,
  options: ReconstructPdfForEditingOptions & {
    pageCount?: number
  } = {},
): Promise<ReconstructedPage> {
  const page: PDFPageProxy = await pdfDocument.getPage(pageNumber)
  const viewport = page.getViewport({ scale: 1 })
  options.onProgress?.({
    stage: 'reading-page-text',
    pageNumber,
    pageCount: options.pageCount ?? pdfDocument.numPages,
  })
  const textContent = await page.getTextContent()
  const visibleTextItems = textContent.items.filter(
    (item): item is TextItem => 'str' in item && item.str.trim().length > 0,
  )
  const textDrawStyles =
    visibleTextItems.length > 0 ? await extractTextDrawStyles(page) : []
  const rawItems = normalizeVisibleTextItems(
    visibleTextItems,
    viewport.height,
    textDrawStyles,
  )
  const normalizedItems =
    rawItems.length > 0
      ? await enrichItemsWithBackgroundColor(page, rawItems)
      : await collectOcrItemsForPage(page, pageNumber, options.pageCount ?? pdfDocument.numPages, options)

  const lines = groupIntoLines(normalizedItems)
  const blocks = groupLinesIntoBlocks(lines, pageNumber, viewport.width)

  return {
    pageNumber,
    width: viewport.width,
    height: viewport.height,
    blocks,
    source: normalizedItems.length > 0 ? (rawItems.length > 0 ? 'pdf-text' : 'ocr') : 'empty',
  }
}

export async function exportReconstructedPagesToPdf({
  pages,
  title,
  originalPdfBytes = null,
  baselinePages = [],
}: {
  pages: ReconstructedPage[]
  title: string
  originalPdfBytes?: Uint8Array | null
  baselinePages?: ReconstructedPage[]
}): Promise<Blob> {
  const pdfDocument = originalPdfBytes
    ? await PDFDocument.load(originalPdfBytes)
    : await PDFDocument.create()
  const fonts = await embedPdfFonts(pdfDocument)
  const baselineLineMap = createBaselineLineMap(baselinePages)
  const sourcePdfDocument = originalPdfBytes
    ? await loadPdfDocumentForVisualSampling(originalPdfBytes)
    : null
  const renderedPageEntries = new Map<number, RenderedPdfPageEntry>()

  try {
    for (const [pageIndex, page] of pages.entries()) {
      const pdfPage =
        pdfDocument.getPageCount() > pageIndex
          ? pdfDocument.getPage(pageIndex)
          : pdfDocument.addPage([page.width, page.height])
      const renderedPageEntry = sourcePdfDocument
        ? await getRenderedPdfPageEntry(
            renderedPageEntries,
            sourcePdfDocument,
            page.pageNumber,
            EXPORT_BACKGROUND_SAMPLE_RENDER_SCALE,
          )
        : null

      for (const block of page.blocks) {
        for (const line of block.lines) {
          const baselineLine = baselineLineMap.get(
            createLineKey(page.pageNumber, block.id, line.id),
          )

          if (baselineLine && areReconstructedLinesEquivalent(baselineLine, line)) {
            continue
          }

          for (const [spanIndex, span] of line.spans.entries()) {
            const baselineSpan = baselineLine?.spans[spanIndex]
            const isChangedSpan = isReconstructedSpanChanged(span, baselineSpan)

            if (!isChangedSpan) {
              continue
            }

            const spanBounds = resolveSpanBackgroundFillBounds({
              pageWidth: page.width,
              pageHeight: page.height,
              currentLine: line,
              baselineLine,
              currentSpan: span,
              baselineSpan,
            })
            const referenceBounds = resolveReconstructedSpanBounds(
              page.height,
              span,
              baselineSpan,
            )
            const effectiveSpanBounds = resolveEffectiveExportFillBounds(
              spanBounds,
              referenceBounds,
            )

            if (effectiveSpanBounds) {
              const exportBandVisualStyle = renderedPageEntry
                ? resolveExportBandVisualStyleFromRenderedPage({
                    canvas: renderedPageEntry.canvas,
                    renderScale: renderedPageEntry.renderScale,
                    pageHeight: page.height,
                    fillBounds: effectiveSpanBounds,
                    referenceBounds,
                    textColor: span.color ?? baselineSpan?.color,
                  })
                : null
              const fillSegments = renderedPageEntry
                ? exportBandVisualStyle
                  ? [
                      {
                        bounds: effectiveSpanBounds,
                        color: exportBandVisualStyle.backgroundColor,
                      },
                    ]
                  : resolveExportBackgroundFillSegmentsFromRenderedPage({
                    canvas: renderedPageEntry.canvas,
                    renderScale: renderedPageEntry.renderScale,
                    pageHeight: page.height,
                    fillBounds: effectiveSpanBounds,
                    referenceBounds,
                    textColor: span.color ?? baselineSpan?.color,
                    preferredBackgroundColor:
                      span.backgroundColor ?? baselineSpan?.backgroundColor ?? null,
                  })
                : [
                    {
                      bounds: effectiveSpanBounds,
                      color: resolveSafeReconstructedBackgroundColor(
                        span.backgroundColor ?? DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR,
                        span.color,
                      ),
                    },
                  ]

              for (const fillSegment of fillSegments) {
                pdfPage.drawRectangle({
                  x: fillSegment.bounds.x,
                  y: fillSegment.bounds.y,
                  width: fillSegment.bounds.width,
                  height: fillSegment.bounds.height,
                  color: resolvePdfColor(fillSegment.color),
                })
              }
            }
          }

          for (const [spanIndex, span] of line.spans.entries()) {
            const baselineSpan = baselineLine?.spans[spanIndex]

            if (!isReconstructedSpanChanged(span, baselineSpan)) {
              continue
            }

            if (!span.text) {
              continue
            }

            const font = resolvePdfFont(fonts, span)
            const drawX = resolveSpanDrawX(page.width, span, baselineSpan)
            const drawY = resolveSpanDrawY(page.height, span, baselineSpan)
            const spanBounds = resolveSpanBackgroundFillBounds({
              pageWidth: page.width,
              pageHeight: page.height,
              currentLine: line,
              baselineLine,
              currentSpan: span,
              baselineSpan,
            })
            const referenceBounds = resolveReconstructedSpanBounds(
              page.height,
              span,
              baselineSpan,
            )
            const effectiveSpanBounds = resolveEffectiveExportFillBounds(
              spanBounds,
              referenceBounds,
            )
            const exportBandVisualStyle =
              renderedPageEntry && effectiveSpanBounds
                ? resolveExportBandVisualStyleFromRenderedPage({
                    canvas: renderedPageEntry.canvas,
                    renderScale: renderedPageEntry.renderScale,
                    pageHeight: page.height,
                    fillBounds: effectiveSpanBounds,
                    referenceBounds,
                    textColor: span.color ?? baselineSpan?.color,
                  })
                : null

            pdfPage.drawText(span.text, {
              x: drawX,
              y: Math.max(drawY, 0),
              size: span.fontSize,
              font,
              color: resolvePdfColor(
                exportBandVisualStyle
                  ? resolveSafeReconstructedTextColor(
                      exportBandVisualStyle.textColor,
                      exportBandVisualStyle.backgroundColor,
                    )
                  : resolveSafeReconstructedTextColor(span.color, span.backgroundColor),
              ),
            })
          }
        }
      }
    }
  } finally {
    for (const renderedPageEntry of renderedPageEntries.values()) {
      renderedPageEntry.canvas.width = 0
      renderedPageEntry.canvas.height = 0
    }

    if (sourcePdfDocument) {
      await sourcePdfDocument.destroy()
    }
  }

  pdfDocument.setTitle(title)
  pdfDocument.setAuthor('DocFlow')
  pdfDocument.setCreator('DocFlow')
  pdfDocument.setProducer('DocFlow')
  pdfDocument.setSubject('Documento reconstruido para edicao visual no DocFlow')

  return new Blob([createArrayBufferFromBytes(await pdfDocument.save())], {
    type: 'application/pdf',
  })
}

type RenderedPdfPageEntry = {
  canvas: HTMLCanvasElement
  renderScale: number
}

type ExportBackgroundFillSegment = {
  bounds: {
    x: number
    y: number
    width: number
    height: number
  }
  color: string
}

async function loadPdfDocumentForVisualSampling(originalPdfBytes: Uint8Array) {
  pdfjs.GlobalWorkerOptions.workerSrc ||= new URL(
    'pdfjs-dist/build/pdf.worker.min.mjs',
    import.meta.url,
  ).toString()

  return (await pdfjs.getDocument({ data: originalPdfBytes.slice() }).promise) as PDFDocumentProxy
}

async function getRenderedPdfPageEntry(
  renderedPageEntries: Map<number, RenderedPdfPageEntry>,
  pdfDocument: PDFDocumentProxy,
  pageNumber: number,
  renderScale: number,
) {
  const cachedEntry = renderedPageEntries.get(pageNumber)

  if (cachedEntry) {
    return cachedEntry
  }

  const sourcePage = await pdfDocument.getPage(pageNumber)
  const renderedPage = await renderPdfPageToCanvas(sourcePage, renderScale)
  const renderedPageEntry = {
    canvas: renderedPage.canvas,
    renderScale,
  }
  renderedPageEntries.set(pageNumber, renderedPageEntry)
  return renderedPageEntry
}

function resolveExportBackgroundFillSegmentsFromRenderedPage({
  canvas,
  renderScale,
  pageHeight,
  fillBounds,
  referenceBounds,
  textColor,
  preferredBackgroundColor,
}: {
  canvas: HTMLCanvasElement | OffscreenCanvas
  renderScale: number
  pageHeight: number
  fillBounds: {
    x: number
    y: number
    width: number
    height: number
  }
  referenceBounds?: {
    x: number
    y: number
    width: number
    height: number
  } | null
  textColor?: string
  preferredBackgroundColor?: string | null
}): ExportBackgroundFillSegment[] {
  const context = canvas.getContext('2d')

  if (!context) {
    return []
  }

  const preferredBackground = preferredBackgroundColor
    ? resolveSafeReconstructedBackgroundColor(preferredBackgroundColor, textColor)
    : null
  const pixelRect = resolvePixelRectFromPageBounds(fillBounds, pageHeight, renderScale)
  const referencePixelRect = resolvePixelRectFromPageBounds(
    referenceBounds ?? fillBounds,
    pageHeight,
    renderScale,
  )
  const topBannerVisualStyle = isTopBannerCandidateBounds(referenceBounds ?? fillBounds)
    ? resolveTopBannerVisualStyleFromRenderedRect({
        context,
        canvas,
        referencePixelRect,
        textColor,
      })
    : null

  if (topBannerVisualStyle) {
    return [
      {
        bounds: fillBounds,
        color: topBannerVisualStyle.backgroundColor,
      },
    ]
  }

  const stripSize = Math.max(Math.round(renderScale * 3), 3)
  const referenceAverageProfile = pickBestBackgroundSampleProfile(
    buildPreferredBackgroundCandidateRects(referencePixelRect)
      .map((rect) =>
        sampleCanvasRectAverageColor(context, canvas, rect, {
          ignoredColors: [textColor],
          preferLighterPixels: shouldPreferLighterBackgroundSampling(textColor),
        }),
      )
      .filter((profile): profile is ColorSampleProfile => Boolean(profile)),
    shouldPreferLighterBackgroundSampling(textColor),
  )
  const referenceAverageColor = referenceAverageProfile
    ? resolveSafeReconstructedBackgroundColor(referenceAverageProfile.color, textColor)
    : null
  const referenceOuterColor = resolveDominantBackgroundColorForSamplingRects(
    context,
    canvas,
    buildBackgroundSamplingStripRects(referencePixelRect, stripSize),
    [textColor],
  )
  const fillOuterColor =
    referenceBounds &&
    (Math.abs(referenceBounds.x - fillBounds.x) > 0.5 ||
      Math.abs(referenceBounds.y - fillBounds.y) > 0.5 ||
      Math.abs(referenceBounds.width - fillBounds.width) > 0.5 ||
      Math.abs(referenceBounds.height - fillBounds.height) > 0.5)
      ? resolveDominantBackgroundColorForSamplingRects(
          context,
          canvas,
          buildBackgroundSamplingStripRects(pixelRect, stripSize),
          [textColor],
        )
      : null
  const extendedBandColor = resolveDominantBackgroundColorForSamplingRects(
    context,
    canvas,
    buildBackgroundSamplingStripRects(
      referencePixelRect,
      Math.max(stripSize * 4, Math.round(Math.max(referencePixelRect.height, 18))),
    ),
    [textColor],
  )
  const resolvedBackgroundColor = resolvePreferredExportBackgroundColor({
    preferredBackgroundColor: preferredBackground,
    referenceAverageColor,
    referenceOuterColor,
    fillOuterColor,
    textColor,
  })

  if (!resolvedBackgroundColor) {
    return []
  }

  const splitFillPlan = resolveExtendedBackgroundFillPlan({
    fillBounds,
    referenceBounds,
    baseColor: resolvedBackgroundColor,
    extendedBandColor,
    textColor,
  })

  if (splitFillPlan) {
    return splitFillPlan
  }

  return [
    {
      bounds: fillBounds,
      color: resolvedBackgroundColor,
    },
  ]
}

function resolveExportBandVisualStyleFromRenderedPage({
  canvas,
  renderScale,
  pageHeight,
  fillBounds,
  referenceBounds,
  textColor,
}: {
  canvas: HTMLCanvasElement | OffscreenCanvas
  renderScale: number
  pageHeight: number
  fillBounds: {
    x: number
    y: number
    width: number
    height: number
  }
  referenceBounds?: {
    x: number
    y: number
    width: number
    height: number
  } | null
  textColor?: string
}) {
  const context = canvas.getContext('2d')

  if (!context) {
    return null
  }

  const referencePixelRect = resolvePixelRectFromPageBounds(
    referenceBounds ?? fillBounds,
    pageHeight,
    renderScale,
  )
  const topBannerVisualStyle = isTopBannerCandidateBounds(referenceBounds ?? fillBounds)
    ? resolveTopBannerVisualStyleFromRenderedRect({
        context,
        canvas,
        referencePixelRect,
        textColor,
      })
    : null

  if (topBannerVisualStyle) {
    return topBannerVisualStyle
  }

  const bandStripSize = Math.max(Math.round(renderScale * 3), 3)
  const bandColor = resolveRawDominantColorForSamplingRects(
    context,
    canvas,
    [
      {
        x: referencePixelRect.x - bandStripSize,
        y: referencePixelRect.y + Math.max(Math.round(referencePixelRect.height * 0.22), 1),
        width: bandStripSize,
        height: Math.max(Math.round(referencePixelRect.height * 0.56), 1),
      },
      {
        x: referencePixelRect.x + referencePixelRect.width,
        y: referencePixelRect.y + Math.max(Math.round(referencePixelRect.height * 0.22), 1),
        width: bandStripSize,
        height: Math.max(Math.round(referencePixelRect.height * 0.56), 1),
      },
      {
        x: referencePixelRect.x,
        y: referencePixelRect.y + referencePixelRect.height,
        width: referencePixelRect.width,
        height: bandStripSize * 2,
      },
    ],
  )
  const lightTextProfile = sampleCanvasRectInkColor(
    context,
    canvas,
    referencePixelRect,
    null,
    true,
  )
  const lightTextColor = lightTextProfile?.color ?? null

  if (!shouldInferExportBandStyle(textColor, bandColor, lightTextColor)) {
    return null
  }

  return {
    backgroundColor: resolveSafeReconstructedBackgroundColor(bandColor, lightTextColor ?? undefined),
    textColor: resolveSafeReconstructedTextColor(lightTextColor ?? undefined, bandColor),
  }
}

function resolvePixelRectFromPageBounds(
  bounds: {
    x: number
    y: number
    width: number
    height: number
  },
  pageHeight: number,
  renderScale: number,
) {
  return {
    x: bounds.x * renderScale,
    y: (pageHeight - bounds.y - bounds.height) * renderScale,
    width: bounds.width * renderScale,
    height: bounds.height * renderScale,
  }
}

function isTopBannerCandidateBounds(bounds: {
  x: number
  y: number
  width: number
  height: number
}) {
  return bounds.x <= 120 && bounds.y <= 60 && bounds.width >= 120 && bounds.height >= 10
}

function buildTopBannerBackgroundCandidateRects(rect: {
  x: number
  y: number
  width: number
  height: number
}) {
  const insetX = Math.max(Math.round(rect.width * 0.06), 2)
  const insetY = Math.max(Math.round(rect.height * 0.12), 1)
  const expandX = Math.max(Math.round(rect.height * 0.35), 3)
  const middleBandHeight = Math.max(Math.round(rect.height * 0.3), 1)

  return [
    rect,
    {
      x: rect.x + insetX,
      y: rect.y + insetY,
      width: Math.max(rect.width - insetX * 2, 1),
      height: Math.max(rect.height - insetY * 2, 1),
    },
    {
      x: Math.max(rect.x - expandX, 0),
      y: rect.y + insetY,
      width: rect.width + expandX * 2,
      height: Math.max(rect.height - insetY * 2, 1),
    },
    {
      x: rect.x + insetX,
      y: rect.y + Math.max(Math.round(rect.height * 0.35), 0),
      width: Math.max(rect.width - insetX * 2, 1),
      height: middleBandHeight,
    },
  ]
}

function resolveTopBannerVisualStyleFromRenderedRect({
  context,
  canvas,
  referencePixelRect,
  textColor,
}: {
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D
  canvas: HTMLCanvasElement | OffscreenCanvas
  referencePixelRect: {
    x: number
    y: number
    width: number
    height: number
  }
  textColor?: string
}) {
  const lightTextProfile = sampleCanvasRectInkColor(
    context,
    canvas,
    referencePixelRect,
    null,
    true,
  )
  const lightTextColor = lightTextProfile?.color ?? null
  const bandColor = resolveDominantBackgroundColorForSamplingRects(
    context,
    canvas,
    buildTopBannerBackgroundCandidateRects(referencePixelRect),
    [textColor, lightTextColor],
    {
      minimumShare: 0.08,
      preferChromatic: true,
    },
  )

  if (!shouldInferTopBannerVisualStyle(bandColor, lightTextColor)) {
    return null
  }

  return {
    backgroundColor: resolveSafeReconstructedBackgroundColor(bandColor, lightTextColor ?? undefined),
    textColor: resolveSafeReconstructedTextColor(lightTextColor ?? undefined, bandColor),
  }
}

function resolveEffectiveExportFillBounds(
  fillBounds: {
    x: number
    y: number
    width: number
    height: number
  } | null,
  referenceBounds?: {
    x: number
    y: number
    width: number
    height: number
  } | null,
) {
  if (!fillBounds) {
    return null
  }

  if (!referenceBounds) {
    return fillBounds
  }

  const extendsLeft = fillBounds.x + 0.5 < referenceBounds.x
  const extendsRight =
    fillBounds.x + fillBounds.width > referenceBounds.x + referenceBounds.width + 0.5
  const extendsTop = fillBounds.y + 0.5 < referenceBounds.y
  const extendsBottom =
    fillBounds.y + fillBounds.height > referenceBounds.y + referenceBounds.height + 0.5

  if (!extendsLeft && !extendsRight && !extendsTop && !extendsBottom) {
    return fillBounds
  }

  return referenceBounds
}

function buildBackgroundSamplingStripRects(
  pixelRect: {
    x: number
    y: number
    width: number
    height: number
  },
  stripSize: number,
) {
  return [
    {
      x: pixelRect.x - stripSize,
      y: pixelRect.y,
      width: stripSize,
      height: pixelRect.height,
    },
    {
      x: pixelRect.x + pixelRect.width,
      y: pixelRect.y,
      width: stripSize,
      height: pixelRect.height,
    },
    {
      x: pixelRect.x,
      y: pixelRect.y - stripSize,
      width: pixelRect.width,
      height: stripSize,
    },
    {
      x: pixelRect.x,
      y: pixelRect.y + pixelRect.height,
      width: pixelRect.width,
      height: stripSize,
    },
    {
      x: pixelRect.x - stripSize * 2,
      y: pixelRect.y - stripSize,
      width: pixelRect.width + stripSize * 4,
      height: stripSize,
    },
    {
      x: pixelRect.x - stripSize * 2,
      y: pixelRect.y + pixelRect.height,
      width: pixelRect.width + stripSize * 4,
      height: stripSize,
    },
  ]
}

function resolveDominantBackgroundColorForSamplingRects(
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  canvas: HTMLCanvasElement | OffscreenCanvas,
  rects: Array<{
    x: number
    y: number
    width: number
    height: number
  }>,
  ignoredColors: Array<string | null | undefined> = [],
  options: {
    minimumShare?: number
    preferChromatic?: boolean
  } = {},
) {
  const sampledColors = rects.flatMap((rect) =>
    sampleCanvasRectColors(context, canvas, rect, {
      ignoredColors,
    }),
  )

  if (sampledColors.length === 0) {
    return null
  }

  const referenceTextColor = ignoredColors.find(
    (colorValue): colorValue is string => typeof colorValue === 'string',
  )
  const colorFrequencyMap = new Map<string, number>()

  for (const colorSample of sampledColors) {
    colorFrequencyMap.set(colorSample, (colorFrequencyMap.get(colorSample) ?? 0) + 1)
  }

  const sortedCandidates = [...colorFrequencyMap.entries()].sort((left, right) => {
    if (right[1] !== left[1]) {
      return right[1] - left[1]
    }

    return computeColorLuminance(right[0]) - computeColorLuminance(left[0])
  })
  const chromaticCandidate = resolveChromaticBackgroundCandidate(
    sortedCandidates,
    sampledColors.length,
    referenceTextColor,
  )

  if (options.preferChromatic && chromaticCandidate) {
    return chromaticCandidate
  }

  const sampledBackgroundColor = selectDominantHexColor(sampledColors, referenceTextColor, {
    minimumShare: options.minimumShare ?? 0.14,
  })

  return sampledBackgroundColor || chromaticCandidate || null
}

function resolveRawDominantColorForSamplingRects(
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  canvas: HTMLCanvasElement | OffscreenCanvas,
  rects: Array<{
    x: number
    y: number
    width: number
    height: number
  }>,
) {
  const sampledColors = rects.flatMap((rect) => sampleCanvasRectColors(context, canvas, rect))
  return selectRawDominantHexColor(sampledColors, 0.14)
}

function resolvePreferredExportBackgroundColor({
  preferredBackgroundColor,
  referenceAverageColor,
  referenceOuterColor,
  fillOuterColor,
  textColor,
}: {
  preferredBackgroundColor?: string | null
  referenceAverageColor?: string | null
  referenceOuterColor?: string | null
  fillOuterColor?: string | null
  textColor?: string
}) {
  const sampledCandidates = [referenceAverageColor, referenceOuterColor, fillOuterColor]
    .map((colorValue) =>
      colorValue ? resolveSafeReconstructedBackgroundColor(colorValue, textColor) : null,
    )
    .filter((colorValue): colorValue is string => Boolean(colorValue))
  const safePreferredBackgroundColor = preferredBackgroundColor
    ? resolveSafeReconstructedBackgroundColor(preferredBackgroundColor, textColor)
    : null

  if (
    safePreferredBackgroundColor &&
    safePreferredBackgroundColor !== DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR
  ) {
    const compatibleCandidate = sampledCandidates.find((candidateColor) =>
      isCompatibleBackgroundColorCandidate(candidateColor, safePreferredBackgroundColor),
    )

    if (compatibleCandidate) {
      return compatibleCandidate
    }

    return safePreferredBackgroundColor
  }

  const vividCandidate = sampledCandidates.find(
    (candidateColor) =>
      computeColorChroma(candidateColor) >= 24 && computeColorLuminance(candidateColor) <= 236,
  )

  return vividCandidate ?? sampledCandidates[0] ?? safePreferredBackgroundColor ?? null
}

function isCompatibleBackgroundColorCandidate(
  candidateColor: string,
  referenceColor: string,
) {
  const colorDistance = computeColorComponentDistance(
    parseHexColorComponents(candidateColor),
    parseHexColorComponents(referenceColor),
  )

  if (colorDistance <= 40) {
    return true
  }

  const referenceChroma = computeColorChroma(referenceColor)
  const candidateChroma = computeColorChroma(candidateColor)

  if (referenceChroma >= 24) {
    return (
      candidateChroma >= 18 &&
      computeColorLuminance(candidateColor) <= 244 &&
      colorDistance <= 82
    )
  }

  return colorDistance <= 56
}

function shouldInferExportBandStyle(
  textColor: string | undefined,
  bandColor: string | null,
  lightTextColor: string | null,
) {
  const normalizedTextColor = typeof textColor === 'string' ? normalizeHexColor(textColor) : null
  const normalizedBandColor = typeof bandColor === 'string' ? normalizeHexColor(bandColor) : null
  const normalizedLightTextColor =
    typeof lightTextColor === 'string' ? normalizeHexColor(lightTextColor) : null

  if (!normalizedTextColor || !normalizedBandColor || !normalizedLightTextColor) {
    return false
  }

  const textToBandDistance = computeColorComponentDistance(
    parseHexColorComponents(normalizedTextColor),
    parseHexColorComponents(normalizedBandColor),
  )
  const lightToBandDistance = computeColorComponentDistance(
    parseHexColorComponents(normalizedLightTextColor),
    parseHexColorComponents(normalizedBandColor),
  )

  return (
    computeColorChroma(normalizedBandColor) >= 34 &&
    computeColorLuminance(normalizedBandColor) <= 214 &&
    computeColorLuminance(normalizedLightTextColor) >= 236 &&
    textToBandDistance <= 48 &&
    lightToBandDistance >= 120
  )
}

function shouldInferTopBannerVisualStyle(
  bandColor: string | null,
  lightTextColor: string | null,
) {
  const normalizedBandColor = typeof bandColor === 'string' ? normalizeHexColor(bandColor) : null
  const normalizedLightTextColor =
    typeof lightTextColor === 'string' ? normalizeHexColor(lightTextColor) : null

  if (!normalizedBandColor || !normalizedLightTextColor) {
    return false
  }

  return (
    computeColorChroma(normalizedBandColor) >= 36 &&
    computeColorLuminance(normalizedBandColor) <= 228 &&
    computeColorLuminance(normalizedLightTextColor) >= 228 &&
    computeContrastRatio(
      computeColorLuminance(normalizedLightTextColor),
      computeColorLuminance(normalizedBandColor),
    ) >= 2.4
  )
}

function resolveExtendedBackgroundFillPlan({
  fillBounds,
  referenceBounds,
  baseColor,
  extendedBandColor,
  textColor,
}: {
  fillBounds: {
    x: number
    y: number
    width: number
    height: number
  }
  referenceBounds?: {
    x: number
    y: number
    width: number
    height: number
  } | null
  baseColor: string
  extendedBandColor?: string | null
  textColor?: string
}) {
  if (!referenceBounds) {
    return null
  }

  const bandColor = extendedBandColor
    ? resolveSafeReconstructedBackgroundColor(extendedBandColor, textColor)
    : null

  if (
    !bandColor ||
    !shouldSplitExtendedBackgroundFill({
      fillBounds,
      referenceBounds,
      baseColor,
      bandColor,
    })
  ) {
    return null
  }

  const overlapBounds = intersectRectBounds(fillBounds, referenceBounds)

  if (!overlapBounds) {
    return null
  }

  return [
    {
      bounds: fillBounds,
      color: bandColor,
    },
    {
      bounds: overlapBounds,
      color: baseColor,
    },
  ] satisfies ExportBackgroundFillSegment[]
}

function shouldSplitExtendedBackgroundFill({
  fillBounds,
  referenceBounds,
  baseColor,
  bandColor,
}: {
  fillBounds: {
    x: number
    y: number
    width: number
    height: number
  }
  referenceBounds: {
    x: number
    y: number
    width: number
    height: number
  }
  baseColor: string
  bandColor: string
}) {
  const extensionLeft = Math.max(referenceBounds.x - fillBounds.x, 0)
  const extensionRight = Math.max(
    fillBounds.x + fillBounds.width - (referenceBounds.x + referenceBounds.width),
    0,
  )
  const extensionTop = Math.max(referenceBounds.y - fillBounds.y, 0)
  const extensionBottom = Math.max(
    fillBounds.y + fillBounds.height - (referenceBounds.y + referenceBounds.height),
    0,
  )
  const maxExtension = Math.max(extensionLeft, extensionRight, extensionTop, extensionBottom)

  if (maxExtension < 2) {
    return false
  }

  const baseLuminance = computeColorLuminance(baseColor)
  const bandLuminance = computeColorLuminance(bandColor)
  const bandChroma = computeColorChroma(bandColor)
  const colorDistance = computeColorComponentDistance(
    parseHexColorComponents(baseColor),
    parseHexColorComponents(bandColor),
  )

  return baseLuminance >= 232 && bandLuminance <= 242 && bandChroma >= 42 && colorDistance >= 48
}

function intersectRectBounds(
  left: {
    x: number
    y: number
    width: number
    height: number
  },
  right: {
    x: number
    y: number
    width: number
    height: number
  },
) {
  const x = Math.max(left.x, right.x)
  const y = Math.max(left.y, right.y)
  const rightEdge = Math.min(left.x + left.width, right.x + right.width)
  const bottomEdge = Math.min(left.y + left.height, right.y + right.height)

  if (rightEdge <= x || bottomEdge <= y) {
    return null
  }

  return {
    x,
    y,
    width: rightEdge - x,
    height: bottomEdge - y,
  }
}

export function serializeReconstructedPagesToSections(
  pages: ReconstructedPage[],
): ProcessDocumentSection[] {
  return pages.map((page) => ({
    title: `${RECONSTRUCTED_PAGE_SECTION_PREFIX}${page.pageNumber}`,
    content: JSON.stringify(page),
  }))
}

export function parseSerializedReconstructedSections(
  sections: ProcessDocumentSection[],
): ReconstructedPage[] {
  return sections
    .filter((section) => section.title.startsWith(RECONSTRUCTED_PAGE_SECTION_PREFIX))
    .map((section) => {
      try {
        return hydrateReconstructedPage(JSON.parse(section.content) as ReconstructedPage)
      } catch {
        return null
      }
    })
    .filter((page): page is ReconstructedPage => Boolean(page))
    .sort((left, right) => left.pageNumber - right.pageNumber)
}

export function cloneReconstructedPages(pages: ReconstructedPage[]) {
  return pages.map((page) => ({
    ...page,
    blocks: page.blocks.map((block) => ({
      ...block,
      lines: block.lines.map((line) => ({
        ...line,
        spans: line.spans.map((span) => ({ ...span })),
      })),
    })),
  }))
}

export function refreshReconstructedPagesVisualStyles(
  pages: ReconstructedPage[],
  visualPages: ReconstructedPage[],
) {
  const visualPageMap = new Map(visualPages.map((page) => [page.pageNumber, page]))

  return pages.map((page) => {
    const visualPage = visualPageMap.get(page.pageNumber)

    if (!visualPage) {
      return page
    }

    const visualSpanEntries = flattenReconstructedPageSpans(visualPage)
    const consumedVisualSpanKeys = new Set<string>()

    return {
      ...page,
      blocks: page.blocks.map((block, blockIndex) => ({
        ...block,
        lines: block.lines.map((line, lineIndex) => ({
          ...line,
          spans: line.spans.map((span, spanIndex) => {
            const indexedVisualSpan =
              visualPage.blocks[blockIndex]?.lines[lineIndex]?.spans[spanIndex]
            const matchedVisualSpan = isCompatibleVisualSpanMatch(span, indexedVisualSpan)
              ? indexedVisualSpan
              : findClosestVisualSpanMatch(span, visualSpanEntries, consumedVisualSpanKeys)

            if (!matchedVisualSpan) {
              return span
            }

            const resolvedBackgroundColor = resolveSafeReconstructedBackgroundColor(
              matchedVisualSpan.backgroundColor,
              matchedVisualSpan.color,
            )

            if (matchedVisualSpan.id) {
              consumedVisualSpanKeys.add(matchedVisualSpan.id)
            }

            return {
              ...span,
              color: resolveSafeReconstructedTextColor(
                matchedVisualSpan.color,
                resolvedBackgroundColor,
              ),
              backgroundColor: resolvedBackgroundColor,
            }
          }),
        })),
      })),
    }
  })
}

function flattenReconstructedPageSpans(page: ReconstructedPage) {
  return page.blocks.flatMap((block) =>
    block.lines.flatMap((line) =>
      line.spans.map((span) => ({
        ...span,
        lineY: line.y,
      })),
    ),
  )
}

function isCompatibleVisualSpanMatch(
  span: ReconstructedSpan,
  candidate?: ReconstructedSpan | null,
) {
  if (!candidate) {
    return false
  }

  return (
    Math.abs(span.x - candidate.x) <= Math.max(span.width * 0.65, 26) &&
    Math.abs(span.y - candidate.y) <= Math.max(span.fontSize * 0.95, 8) &&
    Math.abs(span.width - candidate.width) <= Math.max(span.width * 0.8, 30) &&
    Math.abs(span.height - candidate.height) <= Math.max(span.height * 0.9, 8)
  )
}

function findClosestVisualSpanMatch(
  span: ReconstructedSpan,
  visualSpanEntries: Array<ReconstructedSpan & { lineY: number }>,
  consumedVisualSpanKeys: Set<string>,
) {
  const spanCenterX = span.x + span.width / 2
  const spanCenterY = span.y + span.height / 2
  let bestCandidate: (ReconstructedSpan & { lineY: number }) | null = null
  let bestScore = Number.NEGATIVE_INFINITY

  for (const candidate of visualSpanEntries) {
    if (candidate.id && consumedVisualSpanKeys.has(candidate.id)) {
      continue
    }

    const horizontalOverlap = resolveAxisOverlap(
      span.x,
      span.x + span.width,
      candidate.x,
      candidate.x + candidate.width,
    )
    const overlapRatio =
      horizontalOverlap / Math.max(Math.min(span.width, candidate.width), 1)
    const centerDistanceX = Math.abs(spanCenterX - (candidate.x + candidate.width / 2))
    const centerDistanceY = Math.abs(spanCenterY - (candidate.y + candidate.height / 2))
    const fontSizeDistance = Math.abs(span.fontSize - candidate.fontSize)
    const textSimilarityBonus = span.text === candidate.text ? 1.25 : 0
    const score =
      overlapRatio * 5.2 -
      centerDistanceX * 0.05 -
      centerDistanceY * 0.65 -
      fontSizeDistance * 0.35 +
      textSimilarityBonus

    if (
      overlapRatio >= 0.22 &&
      centerDistanceY <= Math.max(span.fontSize * 1.2, 10) &&
      score > bestScore
    ) {
      bestScore = score
      bestCandidate = candidate
    }
  }

  return bestCandidate
}

function resolveAxisOverlap(
  leftStart: number,
  leftEnd: number,
  rightStart: number,
  rightEnd: number,
) {
  return Math.max(0, Math.min(leftEnd, rightEnd) - Math.max(leftStart, rightStart))
}

export function buildReconstructedPagesSummary(title: string, pages: ReconstructedPage[]) {
  const preview = extractTextFromReconstructedPages(pages).replace(/\s+/g, ' ').trim().slice(0, 240)

  if (!preview) {
    return `PDF "${title}" reconstruido e salvo pelo editor visual do DocFlow.`
  }

  return `PDF "${title}" reconstruido e salvo pelo editor visual do DocFlow. ${preview}${
    preview.length >= 240 ? '...' : ''
  }`
}

export function extractTextFromReconstructedPages(pages: ReconstructedPage[]) {
  return pages
    .map((page) =>
      page.blocks
        .map((block) =>
          block.lines
            .map((line) => line.spans.map((span) => span.text).join(''))
            .join('\n'),
        )
        .join('\n\n'),
    )
    .join('\n\n')
}

export function ptToPx(pt: number) {
  return pt * (96 / 72)
}

export function pxToPt(px: number) {
  return px * (72 / 96)
}

export function resolveSpanVisualOffsetPt(span: Pick<ReconstructedSpan, 'fontSize' | 'height'>) {
  const estimatedOffset = span.fontSize * 0.18
  const maxSafeOffset = Math.max(span.height, span.fontSize) * 0.24

  return Math.max(Math.min(estimatedOffset, maxSafeOffset), 0)
}

function normalizeTextItem(item: TextItem, index: number, pageHeight: number): NormalizedItem {
  const [scaleX = 0, skewX = 0, skewY = 0, scaleY = 0, translateX = 0, translateY = 0] =
    item.transform
  const fontSize = Math.max(item.height || Math.abs(scaleY) || Math.abs(scaleX) || 12, 6)
  const x = translateX
  const y = pageHeight - translateY - fontSize
  const fontNameLower = (item.fontName ?? '').toLowerCase()

  return {
    id: `span-${index}`,
    text: item.str,
    fontSize,
    fontName: item.fontName ?? 'sans-serif',
    isBold: /bold|heavy|black|semibold/.test(fontNameLower),
    isItalic: /italic|oblique/.test(fontNameLower),
    color: '#1a1a1a',
    backgroundColor: null,
    x,
    y,
    width: Math.max(item.width || Math.abs(scaleX) + Math.abs(skewX), fontSize * 0.4),
    height: Math.max(item.height || Math.abs(scaleY) || Math.abs(skewY) || fontSize, fontSize),
  }
}

function normalizeVisibleTextItems(
  items: TextItem[],
  pageHeight: number,
  textDrawStyles: TextDrawStyle[],
) {
  const normalizedItems: NormalizedItem[] = []
  let nextStyleIndex = 0

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    const matchedStyle = matchTextDrawStyle(item.str, textDrawStyles, nextStyleIndex)
    nextStyleIndex = matchedStyle.nextIndex
    normalizedItems.push(
      normalizeTextItemWithStyle(item, index, pageHeight, matchedStyle.style),
    )
  }

  return normalizedItems
}

function normalizeTextItemWithStyle(
  item: TextItem,
  index: number,
  pageHeight: number,
  textDrawStyle?: TextDrawStyle,
) {
  const normalizedItem = normalizeTextItem(item, index, pageHeight)

  if (!textDrawStyle) {
    return normalizedItem
  }

  return {
    ...normalizedItem,
    color: normalizeHexColor(textDrawStyle.color) ?? normalizedItem.color,
    fontName: textDrawStyle.fontName || normalizedItem.fontName,
  }
}

async function enrichItemsWithBackgroundColor(
  page: PDFPageProxy,
  items: NormalizedItem[],
) {
  if (items.length === 0) {
    return items
  }

  const renderedPage = await renderPdfPageToCanvas(page, BACKGROUND_SAMPLE_RENDER_SCALE)
  const renderedPageContext = renderedPage.canvas.getContext('2d')

  try {
    return items.map((item) => {
      const topBannerPixelRect = {
        x: Math.max(Math.floor(item.x * BACKGROUND_SAMPLE_RENDER_SCALE), 0),
        y: Math.max(Math.floor(item.y * BACKGROUND_SAMPLE_RENDER_SCALE), 0),
        width: Math.max(Math.ceil(item.width * BACKGROUND_SAMPLE_RENDER_SCALE), 1),
        height: Math.max(
          Math.ceil(Math.max(item.height, item.fontSize * 0.92) * BACKGROUND_SAMPLE_RENDER_SCALE),
          1,
        ),
      }
      const topBannerVisualStyle =
        renderedPageContext && isTopBannerCandidateBounds(item)
          ? resolveTopBannerVisualStyleFromRenderedRect({
              context: renderedPageContext,
              canvas: renderedPage.canvas,
              referencePixelRect: topBannerPixelRect,
              textColor: item.color,
            })
          : null

      if (topBannerVisualStyle) {
        return {
          ...item,
          color: topBannerVisualStyle.textColor,
          backgroundColor: topBannerVisualStyle.backgroundColor,
        }
      }

      const surroundingBandColor = sampleItemSurroundingColor(
        renderedPage.canvas,
        item,
        BACKGROUND_SAMPLE_RENDER_SCALE,
      )
      const rawInnerDominantColor = sampleItemRawInnerDominantColor(
        renderedPage.canvas,
        item,
        BACKGROUND_SAMPLE_RENDER_SCALE,
      )
      const preliminaryDarkTextColor = sampleItemTextColor(
        renderedPage.canvas,
        item,
        BACKGROUND_SAMPLE_RENDER_SCALE,
        null,
      )
      const preliminaryLightTextColor = shouldSampleLightTextCandidate(item.color)
        ? sampleItemTextColor(
            renderedPage.canvas,
            item,
            BACKGROUND_SAMPLE_RENDER_SCALE,
            null,
            {
              preferLightInk: true,
            },
          )
        : null
      const shouldTreatOriginalColorAsBackground =
        shouldTreatOriginalTextColorAsBackground(item.color, surroundingBandColor) ||
        shouldInferLightTextFromOperatorColor(
          item.color,
          preliminaryDarkTextColor,
          preliminaryLightTextColor,
          rawInnerDominantColor,
        )
      const preliminaryTextColor =
        (shouldTreatOriginalColorAsBackground
          ? preliminaryLightTextColor ?? preliminaryDarkTextColor
          : preliminaryDarkTextColor) ?? item.color
      const backgroundColor = sampleItemBackgroundColor(
        renderedPage.canvas,
        item,
        BACKGROUND_SAMPLE_RENDER_SCALE,
        [
          shouldTreatOriginalColorAsBackground ? null : item.color,
          preliminaryTextColor,
        ],
      )
      const resolvedBackgroundColor =
        shouldTreatOriginalColorAsBackground
          ? surroundingBandColor ?? normalizeHexColor(item.color) ?? backgroundColor
          : backgroundColor
      const sampledTextColor = sampleItemTextColor(
        renderedPage.canvas,
        item,
        BACKGROUND_SAMPLE_RENDER_SCALE,
        resolvedBackgroundColor,
      )

      return {
        ...item,
        color: resolvePreferredReconstructedTextColor(
          shouldTreatOriginalColorAsBackground ? undefined : item.color,
          sampledTextColor ?? preliminaryTextColor,
          resolvedBackgroundColor,
        ),
        backgroundColor: resolvedBackgroundColor,
      }
    })
  } finally {
    renderedPage.canvas.width = 0
    renderedPage.canvas.height = 0
  }
}

function matchTextDrawStyle(
  itemText: string,
  textDrawStyles: TextDrawStyle[],
  startIndex: number,
) {
  if (startIndex >= textDrawStyles.length) {
    return {
      style: undefined,
      nextIndex: startIndex,
    }
  }

  const normalizedItemText = normalizeComparablePdfText(itemText)

  for (
    let candidateIndex = startIndex;
    candidateIndex < Math.min(startIndex + 4, textDrawStyles.length);
    candidateIndex += 1
  ) {
    const candidateStyle = textDrawStyles[candidateIndex]

    if (normalizeComparablePdfText(candidateStyle.text) === normalizedItemText) {
      return {
        style: candidateStyle,
        nextIndex: candidateIndex + 1,
      }
    }
  }

  return {
    style: undefined,
    nextIndex: startIndex,
  }
}

function normalizeComparablePdfText(value: string) {
  return value.replace(/\s+/g, ' ').trim()
}

function groupIntoLines(items: NormalizedItem[]): ReconstructedLine[] {
  if (items.length === 0) {
    return []
  }

  const sortedItems = [...items].sort((left, right) => left.y - right.y || left.x - right.x)
  const lineGroups: NormalizedItem[][] = []
  let currentGroup: NormalizedItem[] = [sortedItems[0]]

  for (let index = 1; index < sortedItems.length; index += 1) {
    const item = sortedItems[index]
    const referenceY = currentGroup[0]?.y ?? item.y

    if (Math.abs(item.y - referenceY) <= LINE_Y_TOLERANCE) {
      currentGroup.push(item)
    } else {
      lineGroups.push(currentGroup)
      currentGroup = [item]
    }
  }

  lineGroups.push(currentGroup)

  return lineGroups.map((group, lineIndex) => {
    const spans = mergeItemsIntoEditableSpans(group)
    const lineY = Math.min(...group.map((item) => item.y))
    const lineHeight = Math.max(...group.map((item) => item.height))

    return {
      id: `line-${lineIndex}`,
      spans,
      y: lineY,
      lineHeight,
    }
  })
}

function mergeItemsIntoEditableSpans(items: NormalizedItem[]) {
  const orderedItems = [...items].sort((left, right) => left.x - right.x)
  const spans: ReconstructedSpan[] = []

  for (const item of orderedItems) {
    const previousSpan = spans[spans.length - 1]

    if (previousSpan && canMergeItemsIntoSpan(previousSpan, item)) {
      const gap = item.x - (previousSpan.x + previousSpan.width)
      const nextText = `${previousSpan.text}${resolveGapText(previousSpan.text, item.text, gap, item.fontSize)}${item.text}`

      previousSpan.text = nextText
      previousSpan.width = item.x + item.width - previousSpan.x
      previousSpan.height = Math.max(previousSpan.height, item.height)
      previousSpan.backgroundColor = mergeBackgroundColorValues(
        previousSpan.backgroundColor,
        item.backgroundColor,
      )
      continue
    }

    spans.push({
      id: item.id,
      text: item.text,
      fontSize: item.fontSize,
      fontName: item.fontName,
      isBold: item.isBold,
      isItalic: item.isItalic,
      color: item.color,
      backgroundColor: item.backgroundColor,
      x: item.x,
      y: item.y,
      width: item.width,
      height: item.height,
    })
  }

  return spans
}

function canMergeItemsIntoSpan(previousSpan: ReconstructedSpan, item: NormalizedItem) {
  const styleMatches =
    previousSpan.fontName === item.fontName &&
    previousSpan.isBold === item.isBold &&
    previousSpan.isItalic === item.isItalic &&
    previousSpan.color === item.color &&
    Math.abs(previousSpan.fontSize - item.fontSize) <= 1

  const gap = item.x - (previousSpan.x + previousSpan.width)

  return styleMatches && gap <= item.fontSize * SPAN_GAP_THRESHOLD_FACTOR
}

function resolveGapText(previousText: string, nextText: string, gap: number, fontSize: number) {
  if (!previousText || !nextText) {
    return ''
  }

  if (/\s$/.test(previousText) || /^\s/.test(nextText)) {
    return ''
  }

  if (gap <= fontSize * 0.2) {
    return ''
  }

  if (/^[,.;:!?)]/.test(nextText) || /[(]$/.test(previousText)) {
    return ''
  }

  return ' '
}

function mergeBackgroundColorValues(currentColor: string | null, nextColor: string | null) {
  const safeCurrentColor = resolveSafeReconstructedBackgroundColor(currentColor)
  const safeNextColor = resolveSafeReconstructedBackgroundColor(nextColor)

  if (safeCurrentColor === safeNextColor) {
    return safeCurrentColor
  }

  if (safeCurrentColor === DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR) {
    return safeNextColor
  }

  return safeCurrentColor
}

function sampleItemBackgroundColor(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  item: NormalizedItem,
  renderScale: number,
  ignoredTextColors: Array<string | null | undefined> = [item.color],
) {
  const context = canvas.getContext('2d')

  if (!context) {
    return DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR
  }

  const pixelPadding = Math.max(Math.round(renderScale * 1.2), 1)
  const baseX = Math.max(Math.floor(item.x * renderScale), 0)
  const baseY = Math.max(Math.floor(item.y * renderScale), 0)
  const baseWidth = Math.max(Math.ceil(item.width * renderScale), 1)
  const baseHeight = Math.max(Math.ceil(Math.max(item.height, item.fontSize * 0.92) * renderScale), 1)
  const innerInsetX = Math.min(Math.max(Math.round(baseWidth * 0.04), 1), Math.max(Math.floor(baseWidth / 4), 1))
  const innerInsetY = Math.min(
    Math.max(Math.round(baseHeight * 0.08), 1),
    Math.max(Math.floor(baseHeight / 4), 1),
  )
  const innerRect = {
    x: baseX + innerInsetX,
    y: baseY + innerInsetY,
    width: Math.max(baseWidth - innerInsetX * 2, 1),
    height: Math.max(baseHeight - innerInsetY * 2, 1),
  }
  const outerOffsetX = Math.max(Math.round(baseWidth * 0.2), 1)
  const outerOffsetY = Math.max(Math.round(baseHeight * 0.2), 1)
  const fallbackRects = [
    {
      x: baseX - pixelPadding,
      y: baseY + outerOffsetY,
      width: pixelPadding,
      height: Math.max(baseHeight - outerOffsetY * 2, 1),
    },
    {
      x: baseX + baseWidth,
      y: baseY + outerOffsetY,
      width: pixelPadding,
      height: Math.max(baseHeight - outerOffsetY * 2, 1),
    },
    {
      x: baseX + outerOffsetX,
      y: baseY - pixelPadding,
      width: Math.max(baseWidth - outerOffsetX * 2, 1),
      height: pixelPadding,
    },
    {
      x: baseX + outerOffsetX,
      y: baseY + baseHeight,
      width: Math.max(baseWidth - outerOffsetX * 2, 1),
      height: pixelPadding,
    },
  ]
  const surroundingColorSamples = fallbackRects.flatMap((rect) =>
    sampleCanvasRectColors(context, canvas, rect, {
      ignoredColors: ignoredTextColors,
    }),
  )
  const surroundingColor =
    surroundingColorSamples.length > 0
      ? selectDominantHexColor(surroundingColorSamples, item.color, {
          minimumShare: 0.26,
        })
      : null

  const preferLighterPixels = shouldPreferLighterBackgroundSampling(item.color)
  const innerAverageProfile = pickBestBackgroundSampleProfile(
    buildPreferredBackgroundCandidateRects(innerRect)
      .map((rect) =>
        sampleCanvasRectAverageColor(context, canvas, rect, {
          ignoredColors: ignoredTextColors,
          preferLighterPixels,
        }),
      )
      .filter((profile): profile is ColorSampleProfile => Boolean(profile)),
    preferLighterPixels,
  )

  if (innerAverageProfile) {
    const innerAverageColor = resolveSafeReconstructedBackgroundColor(
      innerAverageProfile.color,
      item.color,
    )

    if (
      surroundingColor &&
      surroundingColor !== DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR &&
      innerAverageColor === DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR &&
      computeColorChroma(surroundingColor) >= 24
    ) {
      return surroundingColor
    }

    return innerAverageColor
  }

  const innerColorSamples = sampleCanvasRectColors(context, canvas, innerRect, {
    ignoredColors: ignoredTextColors,
  })

  if (innerColorSamples.length > 0) {
    return selectDominantHexColor(innerColorSamples, item.color, {
      minimumShare: 0.2,
    })
  }

  if (!surroundingColor) {
    return DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR
  }

  return surroundingColor
}

function sampleItemSurroundingColor(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  item: NormalizedItem,
  renderScale: number,
) {
  const context = canvas.getContext('2d')

  if (!context) {
    return null
  }

  const pixelPadding = Math.max(Math.round(renderScale * 2.4), 2)
  const baseX = Math.max(Math.floor(item.x * renderScale), 0)
  const baseY = Math.max(Math.floor(item.y * renderScale), 0)
  const baseWidth = Math.max(Math.ceil(item.width * renderScale), 1)
  const baseHeight = Math.max(Math.ceil(Math.max(item.height, item.fontSize * 0.92) * renderScale), 1)
  const outerOffsetX = Math.max(Math.round(baseWidth * 0.14), 1)
  const outerOffsetY = Math.max(Math.round(baseHeight * 0.18), 1)
  const fallbackRects = [
    {
      x: baseX - pixelPadding,
      y: baseY + outerOffsetY,
      width: pixelPadding,
      height: Math.max(baseHeight - outerOffsetY * 2, 1),
    },
    {
      x: baseX + baseWidth,
      y: baseY + outerOffsetY,
      width: pixelPadding,
      height: Math.max(baseHeight - outerOffsetY * 2, 1),
    },
    {
      x: baseX + outerOffsetX,
      y: baseY + baseHeight,
      width: Math.max(baseWidth - outerOffsetX * 2, 1),
      height: pixelPadding * 2,
    },
    {
      x: baseX - pixelPadding * 2,
      y: baseY + Math.max(Math.round(baseHeight * 0.28), 1),
      width: baseWidth + pixelPadding * 4,
      height: Math.max(Math.round(baseHeight * 0.26), 1),
    },
  ]
  const surroundingColorSamples = fallbackRects.flatMap((rect) =>
    sampleCanvasRectColors(context, canvas, rect),
  )

  return selectRawDominantHexColor(surroundingColorSamples, 0.16)
}

function sampleItemRawInnerDominantColor(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  item: NormalizedItem,
  renderScale: number,
) {
  const context = canvas.getContext('2d')

  if (!context) {
    return null
  }

  const baseX = Math.max(Math.floor(item.x * renderScale), 0)
  const baseY = Math.max(Math.floor(item.y * renderScale), 0)
  const baseWidth = Math.max(Math.ceil(item.width * renderScale), 1)
  const baseHeight = Math.max(Math.ceil(Math.max(item.height, item.fontSize * 0.92) * renderScale), 1)
  const innerInsetX = Math.min(Math.max(Math.round(baseWidth * 0.06), 1), Math.max(Math.floor(baseWidth / 4), 1))
  const innerInsetY = Math.min(
    Math.max(Math.round(baseHeight * 0.12), 1),
    Math.max(Math.floor(baseHeight / 4), 1),
  )
  const innerRect = {
    x: baseX + innerInsetX,
    y: baseY + innerInsetY,
    width: Math.max(baseWidth - innerInsetX * 2, 1),
    height: Math.max(baseHeight - innerInsetY * 2, 1),
  }
  const innerColorSamples = sampleCanvasRectColors(context, canvas, innerRect)

  return selectRawDominantHexColor(innerColorSamples, 0.18)
}

function sampleItemTextColor(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  item: NormalizedItem,
  renderScale: number,
  backgroundColor: string | null,
  options: {
    preferLightInk?: boolean
  } = {},
) {
  const context = canvas.getContext('2d')

  if (!context) {
    return null
  }

  const baseX = Math.max(Math.floor(item.x * renderScale), 0)
  const baseY = Math.max(Math.floor(item.y * renderScale), 0)
  const baseWidth = Math.max(Math.ceil(item.width * renderScale), 1)
  const baseHeight = Math.max(Math.ceil(Math.max(item.height, item.fontSize * 0.92) * renderScale), 1)
  const textRect = {
    x: baseX,
    y: baseY,
    width: baseWidth,
    height: baseHeight,
  }
  const sampledProfiles = buildPreferredBackgroundCandidateRects(textRect)
    .map((rect) =>
      sampleCanvasRectInkColor(context, canvas, rect, backgroundColor, options.preferLightInk),
    )
    .filter((profile): profile is ColorSampleProfile => Boolean(profile))
  const bestProfile = pickBestTextSampleProfile(sampledProfiles)

  return bestProfile?.color ?? null
}

function sampleCanvasRectAverageColor(
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  canvas: HTMLCanvasElement | OffscreenCanvas,
  rect: {
    x: number
    y: number
    width: number
    height: number
  },
  options: {
    ignoredColor?: string
    ignoredColors?: Array<string | null | undefined>
    preferLighterPixels?: boolean
  } = {},
) {
  const x = Math.max(Math.floor(rect.x), 0)
  const y = Math.max(Math.floor(rect.y), 0)
  const width = Math.min(Math.ceil(rect.width), Math.max(canvas.width - x, 0))
  const height = Math.min(Math.ceil(rect.height), Math.max(canvas.height - y, 0))

  if (width <= 0 || height <= 0) {
    return null
  }

  const imageData = context.getImageData(x, y, width, height)
  const ignoredColorComponents = resolveIgnoredColorComponents(
    options.ignoredColors,
    options.ignoredColor,
  )
  const sampledPixels: Array<{
    red: number
    green: number
    blue: number
    luminance: number
  }> = []

  for (let pixelIndex = 0; pixelIndex < imageData.data.length; pixelIndex += 4) {
    const red = imageData.data[pixelIndex]
    const green = imageData.data[pixelIndex + 1]
    const blue = imageData.data[pixelIndex + 2]
    const alpha = imageData.data[pixelIndex + 3]

    if (alpha < 220) {
      continue
    }

    if (
      ignoredColorComponents.some(
        (ignoredColorComponent) =>
          computeColorComponentDistance(ignoredColorComponent, { red, green, blue }) <= 96,
      )
    ) {
      continue
    }

    sampledPixels.push({
      red,
      green,
      blue,
      luminance: computeRgbLuminance(red, green, blue),
    })
  }

  if (sampledPixels.length < 6) {
    return null
  }

  const effectivePixels = resolveEffectiveBackgroundPixels(sampledPixels, options.preferLighterPixels)

  if (effectivePixels.length < 6) {
    return null
  }

  const averageRed =
    effectivePixels.reduce((total, pixel) => total + pixel.red, 0) / effectivePixels.length
  const averageGreen =
    effectivePixels.reduce((total, pixel) => total + pixel.green, 0) / effectivePixels.length
  const averageBlue =
    effectivePixels.reduce((total, pixel) => total + pixel.blue, 0) / effectivePixels.length
  const variance =
    effectivePixels.reduce(
      (total, pixel) =>
        total +
        computeColorComponentDistance(
          {
            red: averageRed,
            green: averageGreen,
            blue: averageBlue,
          },
          pixel,
        ) **
          2,
      0,
    ) / effectivePixels.length

  return {
    color: rgbComponentsToHex(
      Math.round(averageRed),
      Math.round(averageGreen),
      Math.round(averageBlue),
    ),
    sampleCount: effectivePixels.length,
    variance,
    luminance: computeRgbLuminance(averageRed, averageGreen, averageBlue),
    contrastWeight: 0,
  }
}

function sampleCanvasRectInkColor(
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  canvas: HTMLCanvasElement | OffscreenCanvas,
  rect: {
    x: number
    y: number
    width: number
    height: number
  },
  backgroundColor: string | null,
  preferLightInk = false,
) {
  const x = Math.max(Math.floor(rect.x), 0)
  const y = Math.max(Math.floor(rect.y), 0)
  const width = Math.min(Math.ceil(rect.width), Math.max(canvas.width - x, 0))
  const height = Math.min(Math.ceil(rect.height), Math.max(canvas.height - y, 0))

  if (width <= 0 || height <= 0) {
    return null
  }

  const imageData = context.getImageData(x, y, width, height)
  const normalizedBackgroundColor = normalizeHexColor(backgroundColor ?? '')
  const backgroundComponents = normalizedBackgroundColor
    ? parseHexColorComponents(normalizedBackgroundColor)
    : null
  const sampledPixels: Array<{
    red: number
    green: number
    blue: number
    luminance: number
    contrastWeight: number
  }> = []

  for (let pixelIndex = 0; pixelIndex < imageData.data.length; pixelIndex += 4) {
    const red = imageData.data[pixelIndex]
    const green = imageData.data[pixelIndex + 1]
    const blue = imageData.data[pixelIndex + 2]
    const alpha = imageData.data[pixelIndex + 3]

    if (alpha < 220) {
      continue
    }

    const contrastWeight = backgroundComponents
      ? computeColorComponentDistance(backgroundComponents, { red, green, blue })
      : preferLightInk
        ? computeRgbLuminance(red, green, blue)
        : Math.abs(computeRgbLuminance(red, green, blue) - 255)

    if (contrastWeight <= 26) {
      continue
    }

    sampledPixels.push({
      red,
      green,
      blue,
      luminance: computeRgbLuminance(red, green, blue),
      contrastWeight,
    })
  }

  if (sampledPixels.length < 4) {
    return null
  }

  const highlightedPixels = [...sampledPixels]
    .sort((left, right) => right.contrastWeight - left.contrastWeight)
    .slice(0, Math.max(Math.floor(sampledPixels.length * 0.42), 6))

  if (highlightedPixels.length < 4) {
    return null
  }

  const averageRed =
    highlightedPixels.reduce((total, pixel) => total + pixel.red, 0) / highlightedPixels.length
  const averageGreen =
    highlightedPixels.reduce((total, pixel) => total + pixel.green, 0) / highlightedPixels.length
  const averageBlue =
    highlightedPixels.reduce((total, pixel) => total + pixel.blue, 0) / highlightedPixels.length
  const averageContrastWeight =
    highlightedPixels.reduce((total, pixel) => total + pixel.contrastWeight, 0) /
    highlightedPixels.length
  const variance =
    highlightedPixels.reduce(
      (total, pixel) =>
        total +
        computeColorComponentDistance(
          {
            red: averageRed,
            green: averageGreen,
            blue: averageBlue,
          },
          pixel,
        ) **
          2,
      0,
    ) / highlightedPixels.length

  return {
    color: rgbComponentsToHex(
      Math.round(averageRed),
      Math.round(averageGreen),
      Math.round(averageBlue),
    ),
    sampleCount: highlightedPixels.length,
    variance,
    luminance: computeRgbLuminance(averageRed, averageGreen, averageBlue),
    contrastWeight: averageContrastWeight,
  }
}

function sampleCanvasRectColors(
  context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
  canvas: HTMLCanvasElement | OffscreenCanvas,
  rect: {
    x: number
    y: number
    width: number
    height: number
  },
  options: {
    ignoredColor?: string
    ignoredColors?: Array<string | null | undefined>
  } = {},
) {
  const x = Math.max(Math.floor(rect.x), 0)
  const y = Math.max(Math.floor(rect.y), 0)
  const width = Math.min(Math.ceil(rect.width), Math.max(canvas.width - x, 0))
  const height = Math.min(Math.ceil(rect.height), Math.max(canvas.height - y, 0))

  if (width <= 0 || height <= 0) {
    return [] as string[]
  }

  const imageData = context.getImageData(x, y, width, height)
  const sampledColors: string[] = []
  const ignoredColorComponents = resolveIgnoredColorComponents(
    options.ignoredColors,
    options.ignoredColor,
  )

  for (let pixelIndex = 0; pixelIndex < imageData.data.length; pixelIndex += 4) {
    const red = imageData.data[pixelIndex]
    const green = imageData.data[pixelIndex + 1]
    const blue = imageData.data[pixelIndex + 2]
    const alpha = imageData.data[pixelIndex + 3]

    if (alpha < 220) {
      continue
    }

    if (
      ignoredColorComponents.some(
        (ignoredColorComponent) =>
          computeColorComponentDistance(ignoredColorComponent, { red, green, blue }) <= 96,
      )
    ) {
      continue
    }

    sampledColors.push(
      rgbComponentsToHex(
        quantizeColorComponent(red),
        quantizeColorComponent(green),
        quantizeColorComponent(blue),
      ),
    )
  }

  return sampledColors
}

function resolveIgnoredColorComponents(
  ignoredColors: Array<string | null | undefined> = [],
  ignoredColor?: string,
) {
  const rawColors = ignoredColor ? [...ignoredColors, ignoredColor] : ignoredColors

  return rawColors
    .map((colorValue) => (typeof colorValue === 'string' ? normalizeHexColor(colorValue) : null))
    .filter((colorValue): colorValue is string => Boolean(colorValue))
    .map((colorValue) => parseHexColorComponents(colorValue))
}

function selectDominantHexColor(
  colorSamples: string[],
  textColor?: string,
  options: {
    minimumShare?: number
  } = {},
) {
  const colorFrequencyMap = new Map<string, number>()
  const minimumShare = options.minimumShare ?? 0.34

  for (const colorSample of colorSamples) {
    colorFrequencyMap.set(colorSample, (colorFrequencyMap.get(colorSample) ?? 0) + 1)
  }

  const sortedCandidates = [...colorFrequencyMap.entries()].sort((left, right) => {
    if (right[1] !== left[1]) {
      return right[1] - left[1]
    }

    return computeColorLuminance(right[0]) - computeColorLuminance(left[0])
  })

  const [dominantColor = DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR, dominantCount = 0] =
    sortedCandidates[0] ?? []
  const totalSampleCount = colorSamples.length
  const dominantShare = totalSampleCount > 0 ? dominantCount / totalSampleCount : 0
  const dominantBackgroundColor = resolveSafeReconstructedBackgroundColor(dominantColor, textColor)
  const chromaticBackgroundCandidate = resolveChromaticBackgroundCandidate(
    sortedCandidates,
    totalSampleCount,
    textColor,
  )

  if (dominantShare < minimumShare) {
    return DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR
  }

  if (
    chromaticBackgroundCandidate &&
    computeColorLuminance(dominantBackgroundColor) >= 232
  ) {
    return chromaticBackgroundCandidate
  }

  if (
    isProbablyIncorrectDarkBackground(dominantBackgroundColor, textColor) &&
    dominantShare < 0.92
  ) {
    const brighterCandidate = sortedCandidates.find(([candidateColor]) =>
      computeColorLuminance(candidateColor) >= 184,
    )

    if (brighterCandidate) {
      return resolveSafeReconstructedBackgroundColor(brighterCandidate[0], textColor)
    }

    return DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR
  }

  return dominantBackgroundColor
}

function resolveChromaticBackgroundCandidate(
  sortedCandidates: Array<[string, number]>,
  totalSampleCount: number,
  textColor?: string,
) {
  if (totalSampleCount <= 0) {
    return null
  }

  const candidateEntry = sortedCandidates.find(([candidateColor, candidateCount]) => {
    const candidateShare = candidateCount / totalSampleCount
    const candidateLuminance = computeColorLuminance(candidateColor)
    const candidateChroma = computeColorChroma(candidateColor)

    return candidateShare >= 0.16 && candidateLuminance <= 224 && candidateChroma >= 52
  })

  if (!candidateEntry) {
    return null
  }

  return resolveSafeReconstructedBackgroundColor(candidateEntry[0], textColor)
}

type ColorSampleProfile = {
  color: string
  sampleCount: number
  variance: number
  luminance: number
  contrastWeight: number
}

function buildPreferredBackgroundCandidateRects(rect: {
  x: number
  y: number
  width: number
  height: number
}) {
  const topStripHeight = Math.max(rect.height * 0.24, 1)
  const middleStripHeight = Math.max(rect.height * 0.22, 1)
  const bottomStripHeight = Math.max(rect.height * 0.24, 1)
  const coreInsetX = rect.width * 0.1
  const coreInsetY = rect.height * 0.18

  return [
    rect,
    {
      x: rect.x,
      y: rect.y + rect.height * 0.08,
      width: rect.width,
      height: Math.min(topStripHeight, rect.height),
    },
    {
      x: rect.x,
      y: rect.y + rect.height * 0.39,
      width: rect.width,
      height: Math.min(middleStripHeight, rect.height),
    },
    {
      x: rect.x,
      y: rect.y + rect.height * 0.68 - bottomStripHeight,
      width: rect.width,
      height: Math.min(bottomStripHeight, rect.height),
    },
    {
      x: rect.x + coreInsetX,
      y: rect.y + coreInsetY,
      width: Math.max(rect.width - coreInsetX * 2, 1),
      height: Math.max(rect.height - coreInsetY * 2, 1),
    },
  ]
}

function pickBestBackgroundSampleProfile(
  profiles: ColorSampleProfile[],
  preferLighterPixels: boolean,
) {
  if (profiles.length === 0) {
    return null
  }

  return [...profiles].sort((left, right) => {
    const varianceDelta = left.variance - right.variance

    if (Math.abs(varianceDelta) > 28) {
      return varianceDelta
    }

    const sampleCountDelta = right.sampleCount - left.sampleCount

    if (Math.abs(sampleCountDelta) > 6) {
      return sampleCountDelta
    }

    if (preferLighterPixels && Math.abs(right.luminance - left.luminance) > 4) {
      return right.luminance - left.luminance
    }

    return varianceDelta
  })[0]
}

function pickBestTextSampleProfile(profiles: ColorSampleProfile[]) {
  if (profiles.length === 0) {
    return null
  }

  return [...profiles].sort((left, right) => {
    const contrastDelta = right.contrastWeight - left.contrastWeight

    if (Math.abs(contrastDelta) > 12) {
      return contrastDelta
    }

    const varianceDelta = left.variance - right.variance

    if (Math.abs(varianceDelta) > 26) {
      return varianceDelta
    }

    return right.sampleCount - left.sampleCount
  })[0]
}

function resolveEffectiveBackgroundPixels(
  pixels: Array<{
    red: number
    green: number
    blue: number
    luminance: number
  }>,
  preferLighterPixels = false,
) {
  if (!preferLighterPixels || pixels.length < 10) {
    return pixels
  }

  const sortedLuminance = [...pixels].sort((left, right) => left.luminance - right.luminance)
  const cutoffIndex = Math.max(Math.floor(sortedLuminance.length * 0.35), 0)
  const cutoffLuminance = sortedLuminance[cutoffIndex]?.luminance ?? sortedLuminance[0]?.luminance ?? 0
  const filteredPixels = pixels.filter((pixel) => pixel.luminance >= cutoffLuminance)

  return filteredPixels.length >= 6 ? filteredPixels : pixels
}

function shouldPreferLighterBackgroundSampling(textColor?: string) {
  const safeTextColor = resolveSafeReconstructedTextColor(textColor)
  return computeColorLuminance(safeTextColor) <= 170
}

function resolvePreferredReconstructedTextColor(
  originalColor: string | undefined,
  sampledColor: string | null,
  backgroundColor: string | null,
) {
  const normalizedOriginalColor =
    typeof originalColor === 'string' ? normalizeHexColor(originalColor) : null
  const normalizedSampledColor =
    typeof sampledColor === 'string' ? normalizeHexColor(sampledColor) : null
  const safeBackgroundColor = resolveSafeReconstructedBackgroundColor(
    backgroundColor,
    normalizedOriginalColor ?? normalizedSampledColor ?? undefined,
  )

  if (!normalizedOriginalColor && !normalizedSampledColor) {
    return DEFAULT_RECONSTRUCTED_TEXT_COLOR
  }

  if (!normalizedOriginalColor && normalizedSampledColor) {
    return resolveSafeReconstructedTextColor(normalizedSampledColor, safeBackgroundColor)
  }

  const safeOriginalColor = resolveSafeReconstructedTextColor(
    normalizedOriginalColor ?? undefined,
    safeBackgroundColor,
  )

  if (!normalizedSampledColor) {
    return safeOriginalColor
  }

  const safeSampledColor = resolveSafeReconstructedTextColor(
    normalizedSampledColor,
    safeBackgroundColor,
  )
  const originalContrastRatio = computeContrastRatio(
    computeColorLuminance(safeOriginalColor),
    computeColorLuminance(safeBackgroundColor),
  )
  const sampledContrastRatio = computeContrastRatio(
    computeColorLuminance(safeSampledColor),
    computeColorLuminance(safeBackgroundColor),
  )
  const colorDistance = computeColorComponentDistance(
    parseHexColorComponents(safeOriginalColor),
    parseHexColorComponents(safeSampledColor),
  )

  if (
    isGenericDarkTextColor(safeOriginalColor) &&
    safeSampledColor !== safeOriginalColor &&
    colorDistance >= 18 &&
    sampledContrastRatio >= 1.18
  ) {
    return safeSampledColor
  }

  if (
    isLowChromaColor(safeOriginalColor) &&
    !isLowChromaColor(safeSampledColor) &&
    colorDistance >= 24 &&
    sampledContrastRatio >= 1.18
  ) {
    return safeSampledColor
  }

  if (sampledContrastRatio >= originalContrastRatio + 0.2 && colorDistance >= 16) {
    return safeSampledColor
  }

  return safeOriginalColor
}

function shouldTreatOriginalTextColorAsBackground(
  originalColor: string | undefined,
  surroundingColor: string | null,
) {
  const normalizedOriginalColor =
    typeof originalColor === 'string' ? normalizeHexColor(originalColor) : null
  const normalizedSurroundingColor =
    typeof surroundingColor === 'string' ? normalizeHexColor(surroundingColor) : null

  if (!normalizedOriginalColor || !normalizedSurroundingColor) {
    return false
  }

  const colorDistance = computeColorComponentDistance(
    parseHexColorComponents(normalizedOriginalColor),
    parseHexColorComponents(normalizedSurroundingColor),
  )

  return (
    colorDistance <= 42 &&
    computeColorChroma(normalizedSurroundingColor) >= 38 &&
    computeColorLuminance(normalizedSurroundingColor) <= 212
  )
}

function shouldSampleLightTextCandidate(originalColor: string | undefined) {
  const normalizedOriginalColor =
    typeof originalColor === 'string' ? normalizeHexColor(originalColor) : null

  if (!normalizedOriginalColor) {
    return false
  }

  return (
    computeColorChroma(normalizedOriginalColor) >= 34 &&
    computeColorLuminance(normalizedOriginalColor) <= 214
  )
}

function shouldInferLightTextFromOperatorColor(
  originalColor: string | undefined,
  sampledDarkTextColor: string | null,
  sampledLightTextColor: string | null,
  rawInnerDominantColor: string | null,
) {
  const normalizedOriginalColor =
    typeof originalColor === 'string' ? normalizeHexColor(originalColor) : null
  const normalizedDarkTextColor =
    typeof sampledDarkTextColor === 'string' ? normalizeHexColor(sampledDarkTextColor) : null
  const normalizedLightTextColor =
    typeof sampledLightTextColor === 'string' ? normalizeHexColor(sampledLightTextColor) : null
  const normalizedRawInnerDominantColor =
    typeof rawInnerDominantColor === 'string' ? normalizeHexColor(rawInnerDominantColor) : null

  if (
    !normalizedOriginalColor ||
    !normalizedDarkTextColor ||
    !normalizedLightTextColor ||
    !normalizedRawInnerDominantColor
  ) {
    return false
  }

  const darkDistanceToOriginal = computeColorComponentDistance(
    parseHexColorComponents(normalizedOriginalColor),
    parseHexColorComponents(normalizedDarkTextColor),
  )
  const lightDistanceToOriginal = computeColorComponentDistance(
    parseHexColorComponents(normalizedOriginalColor),
    parseHexColorComponents(normalizedLightTextColor),
  )
  const rawInnerDistanceToOriginal = computeColorComponentDistance(
    parseHexColorComponents(normalizedOriginalColor),
    parseHexColorComponents(normalizedRawInnerDominantColor),
  )

  return (
    shouldSampleLightTextCandidate(normalizedOriginalColor) &&
    computeColorLuminance(normalizedLightTextColor) >= 236 &&
    darkDistanceToOriginal <= 54 &&
    lightDistanceToOriginal >= 120 &&
    rawInnerDistanceToOriginal <= 42
  )
}

function isGenericDarkTextColor(colorValue: string) {
  return isLowChromaColor(colorValue) && computeColorLuminance(colorValue) <= 56
}

function isLowChromaColor(colorValue: string) {
  const { red, green, blue } = parseHexColorComponents(colorValue)
  return Math.max(red, green, blue) - Math.min(red, green, blue) <= 26
}

function parseHexColorComponents(colorValue: string) {
  return {
    red: Number.parseInt(colorValue.slice(1, 3), 16),
    green: Number.parseInt(colorValue.slice(3, 5), 16),
    blue: Number.parseInt(colorValue.slice(5, 7), 16),
  }
}

function computeColorComponentDistance(
  left: {
    red: number
    green: number
    blue: number
  },
  right: {
    red: number
    green: number
    blue: number
  },
) {
  const redDistance = left.red - right.red
  const greenDistance = left.green - right.green
  const blueDistance = left.blue - right.blue

  return Math.sqrt(redDistance ** 2 + greenDistance ** 2 + blueDistance ** 2)
}

function computeRgbLuminance(red: number, green: number, blue: number) {
  return (red * 299 + green * 587 + blue * 114) / 1000
}

function computeColorChroma(colorValue: string) {
  const normalizedColor = normalizeHexColor(colorValue)

  if (!normalizedColor) {
    return 0
  }

  const { red, green, blue } = parseHexColorComponents(normalizedColor)
  return Math.max(red, green, blue) - Math.min(red, green, blue)
}

function selectRawDominantHexColor(
  colorSamples: string[],
  minimumShare = 0.22,
) {
  if (colorSamples.length === 0) {
    return null
  }

  const colorFrequencyMap = new Map<string, number>()

  for (const colorSample of colorSamples) {
    colorFrequencyMap.set(colorSample, (colorFrequencyMap.get(colorSample) ?? 0) + 1)
  }

  const [dominantColor = null, dominantCount = 0] = [...colorFrequencyMap.entries()].sort(
    (left, right) => {
      if (right[1] !== left[1]) {
        return right[1] - left[1]
      }

      return computeColorChroma(right[0]) - computeColorChroma(left[0])
    },
  )[0] ?? []

  if (!dominantColor) {
    return null
  }

  return dominantCount / colorSamples.length >= minimumShare ? dominantColor : null
}

function quantizeColorComponent(value: number) {
  return Math.min(Math.max(Math.round(value / 12) * 12, 0), 255)
}

function rgbComponentsToHex(red: number, green: number, blue: number) {
  return `#${red.toString(16).padStart(2, '0')}${green.toString(16).padStart(2, '0')}${blue
    .toString(16)
    .padStart(2, '0')}`
}

function groupLinesIntoBlocks(
  lines: ReconstructedLine[],
  pageNumber: number,
  pageWidth: number,
): ReconstructedTextBlock[] {
  if (lines.length === 0) {
    return []
  }

  const blockGroups: ReconstructedLine[][] = []
  let currentBlock: ReconstructedLine[] = [lines[0]]

  for (let index = 1; index < lines.length; index += 1) {
    const previousLine = lines[index - 1]
    const currentLine = lines[index]
    const gap = currentLine.y - (previousLine.y + previousLine.lineHeight)

    if (gap > BLOCK_GAP_THRESHOLD) {
      blockGroups.push(currentBlock)
      currentBlock = [currentLine]
    } else {
      currentBlock.push(currentLine)
    }
  }

  blockGroups.push(currentBlock)

  return blockGroups.map((group, blockIndex) => {
    const allSpans = group.flatMap((line) => line.spans)
    const x = Math.min(...allSpans.map((span) => span.x))
    const y = Math.min(...group.map((line) => line.y))
    const right = Math.max(...allSpans.map((span) => span.x + span.width))
    const bottom = Math.max(...group.map((line) => line.y + line.lineHeight))

    return {
      id: `block-${pageNumber}-${blockIndex}`,
      lines: group,
      pageNumber,
      x,
      y,
      width: right - x,
      height: bottom - y,
      align: inferBlockAlignment(group, pageWidth),
    }
  })
}

function inferBlockAlignment(
  lines: ReconstructedLine[],
  pageWidth: number,
): ReconstructedAlignment {
  const lineMetrics = lines
    .map((line) => {
      const orderedSpans = [...line.spans].sort((left, right) => left.x - right.x)
      const firstSpan = orderedSpans[0]
      const lastSpan = orderedSpans[orderedSpans.length - 1]

      if (!firstSpan || !lastSpan) {
        return null
      }

      const leftMargin = firstSpan.x
      const rightEdge = lastSpan.x + lastSpan.width
      const rightMargin = Math.max(pageWidth - rightEdge, 0)
      const width = rightEdge - firstSpan.x

      return {
        leftMargin,
        rightMargin,
        width,
      }
    })
    .filter(
      (
        metric,
      ): metric is {
        leftMargin: number
        rightMargin: number
        width: number
      } => Boolean(metric),
    )

  if (lineMetrics.length === 0) {
    return 'left'
  }

  const centeredLineCount = lineMetrics.filter((metric) => {
    const marginsAreBalanced =
      Math.abs(metric.leftMargin - metric.rightMargin) <= pageWidth * 0.05
    const hasMeaningfulSideMargins =
      metric.leftMargin >= pageWidth * 0.12 && metric.rightMargin >= pageWidth * 0.12
    const lineIsNotParagraphWide = metric.width <= pageWidth * 0.74

    return marginsAreBalanced && hasMeaningfulSideMargins && lineIsNotParagraphWide
  }).length

  if (centeredLineCount >= Math.max(1, Math.ceil(lineMetrics.length * 0.7))) {
    return 'center'
  }

  const rightAlignedLineCount = lineMetrics.filter(
    (metric) =>
      metric.rightMargin <= pageWidth * 0.1 && metric.leftMargin >= pageWidth * 0.28,
  ).length

  if (rightAlignedLineCount >= Math.max(1, Math.ceil(lineMetrics.length * 0.7))) {
    return 'right'
  }

  const justifyCandidates = lineMetrics.length > 1 ? lineMetrics.slice(0, -1) : lineMetrics
  const justifiedLineCount = justifyCandidates.filter(
    (metric) =>
      metric.leftMargin <= pageWidth * 0.12 &&
      metric.rightMargin <= pageWidth * 0.12 &&
      metric.width >= pageWidth * 0.72,
  ).length

  if (
    justifyCandidates.length > 0 &&
    justifiedLineCount >= Math.max(1, Math.ceil(justifyCandidates.length * 0.6))
  ) {
    return 'justify'
  }

  return 'left'
}

function hydrateReconstructedPage(page: ReconstructedPage): ReconstructedPage {
  return {
    ...page,
    source: normalizePageSource(page.source),
    blocks: page.blocks.map((block, blockIndex) => ({
      ...block,
      id: block.id || `block-${page.pageNumber}-${blockIndex}`,
      align: normalizeAlignment(block.align),
      lines: block.lines.map((line, lineIndex) => ({
        ...line,
        id: line.id || `line-${lineIndex}`,
        spans: line.spans.map((span, spanIndex) => ({
          ...span,
          id: span.id || `span-${spanIndex}`,
          backgroundColor: resolveSafeReconstructedBackgroundColor(span.backgroundColor, span.color),
          color: resolveSafeReconstructedTextColor(
            span.color,
            resolveSafeReconstructedBackgroundColor(span.backgroundColor, span.color),
          ),
          fontName: span.fontName || 'sans-serif',
          fontSize: Math.max(span.fontSize || 12, 6),
        })),
      })),
    })),
  }
}

async function embedPdfFonts(pdfDocument: PDFDocument) {
  return {
    helvetica: await pdfDocument.embedFont(StandardFonts.Helvetica),
    helveticaBold: await pdfDocument.embedFont(StandardFonts.HelveticaBold),
    helveticaOblique: await pdfDocument.embedFont(StandardFonts.HelveticaOblique),
    helveticaBoldOblique: await pdfDocument.embedFont(StandardFonts.HelveticaBoldOblique),
    timesRoman: await pdfDocument.embedFont(StandardFonts.TimesRoman),
    timesBold: await pdfDocument.embedFont(StandardFonts.TimesRomanBold),
    timesItalic: await pdfDocument.embedFont(StandardFonts.TimesRomanItalic),
    timesBoldItalic: await pdfDocument.embedFont(StandardFonts.TimesRomanBoldItalic),
    courier: await pdfDocument.embedFont(StandardFonts.Courier),
    courierBold: await pdfDocument.embedFont(StandardFonts.CourierBold),
    courierOblique: await pdfDocument.embedFont(StandardFonts.CourierOblique),
    courierBoldOblique: await pdfDocument.embedFont(StandardFonts.CourierBoldOblique),
  }
}

function resolvePdfFont(
  fonts: Awaited<ReturnType<typeof embedPdfFonts>>,
  span: ReconstructedSpan,
): PDFFont {
  const fontName = span.fontName.toLowerCase()
  const isSerif = /times|garamond|serif/.test(fontName)
  const isMono = /courier|mono|code/.test(fontName)

  if (isMono) {
    if (span.isBold && span.isItalic) return fonts.courierBoldOblique
    if (span.isBold) return fonts.courierBold
    if (span.isItalic) return fonts.courierOblique
    return fonts.courier
  }

  if (isSerif) {
    if (span.isBold && span.isItalic) return fonts.timesBoldItalic
    if (span.isBold) return fonts.timesBold
    if (span.isItalic) return fonts.timesItalic
    return fonts.timesRoman
  }

  if (span.isBold && span.isItalic) return fonts.helveticaBoldOblique
  if (span.isBold) return fonts.helveticaBold
  if (span.isItalic) return fonts.helveticaOblique
  return fonts.helvetica
}

function resolvePdfColor(colorValue: string) {
  const normalizedHexColor = normalizeHexColor(colorValue)
  const fallbackColor = rgb(0.1, 0.1, 0.1)

  if (!normalizedHexColor) {
    return fallbackColor
  }

  const normalizedColor = normalizedHexColor.replace('#', '')
  const red = Number.parseInt(normalizedColor.slice(0, 2), 16) / 255
  const green = Number.parseInt(normalizedColor.slice(2, 4), 16) / 255
  const blue = Number.parseInt(normalizedColor.slice(4, 6), 16) / 255

  return rgb(red, green, blue)
}

function createBaselineLineMap(pages: ReconstructedPage[]) {
  const lineMap = new Map<string, ReconstructedLine>()

  for (const page of pages) {
    for (const block of page.blocks) {
      for (const line of block.lines) {
        lineMap.set(createLineKey(page.pageNumber, block.id, line.id), line)
      }
    }
  }

  return lineMap
}

function createLineKey(pageNumber: number, blockId: string, lineId: string) {
  return `${pageNumber}:${blockId}:${lineId}`
}

function areReconstructedLinesEquivalent(
  left: ReconstructedLine,
  right: ReconstructedLine,
) {
  if (
    left.spans.length !== right.spans.length ||
    Math.abs(left.y - right.y) > 0.35 ||
    Math.abs(left.lineHeight - right.lineHeight) > 0.35
  ) {
    return false
  }

  return left.spans.every((leftSpan, spanIndex) => {
    const rightSpan = right.spans[spanIndex]
    return Boolean(rightSpan) && areReconstructedSpansEquivalent(leftSpan, rightSpan)
  })
}

export function areReconstructedSpansEquivalent(
  left: ReconstructedSpan,
  right: ReconstructedSpan,
) {
  return (
    left.text === right.text &&
    Math.round(left.fontSize) === Math.round(right.fontSize) &&
    left.fontName === right.fontName &&
    left.isBold === right.isBold &&
    left.isItalic === right.isItalic &&
    left.color === right.color &&
    Math.abs(left.x - right.x) <= 0.35 &&
    Math.abs(left.y - right.y) <= 0.35 &&
    Math.abs(left.width - right.width) <= 0.35 &&
    Math.abs(left.height - right.height) <= 0.35
  )
}

export function isReconstructedSpanChanged(
  currentSpan: ReconstructedSpan,
  baselineSpan?: ReconstructedSpan,
) {
  return !baselineSpan || !areReconstructedSpansEquivalent(baselineSpan, currentSpan)
}

export function measureReconstructedSpanInkBounds(
  currentSpan: ReconstructedSpan,
  baselineSpan?: ReconstructedSpan,
) {
  const currentBounds = measureSingleSpanInkBounds(currentSpan)
  const baselineBounds = baselineSpan ? measureSingleSpanInkBounds(baselineSpan) : null
  const x = Math.min(
    currentBounds?.x ?? Number.POSITIVE_INFINITY,
    baselineBounds?.x ?? Number.POSITIVE_INFINITY,
  )
  const top = Math.min(
    currentBounds?.top ?? Number.POSITIVE_INFINITY,
    baselineBounds?.top ?? Number.POSITIVE_INFINITY,
  )
  const right = Math.max(currentBounds?.right ?? 0, baselineBounds?.right ?? 0)
  const bottom = Math.max(currentBounds?.bottom ?? 0, baselineBounds?.bottom ?? 0)

  if (!Number.isFinite(x) || !Number.isFinite(top) || right <= x || bottom <= top) {
    return null
  }

  return {
    x,
    top,
    right,
    bottom,
  }
}

function resolveReconstructedSpanBounds(
  pageHeight: number,
  currentSpan: ReconstructedSpan,
  baselineSpan?: ReconstructedSpan,
) {
  const spanBounds = measureReconstructedSpanInkBounds(currentSpan, baselineSpan)

  if (!spanBounds) {
    return null
  }

  const paddingLeft = SPAN_BACKGROUND_LEFT_PADDING_PT
  const paddingRight = SPAN_BACKGROUND_RIGHT_PADDING_PT
  const paddingTop = 0.55
  const paddingBottom = 1.55
  const verticalShift = 0.20

  return {
    x: Math.max(spanBounds.x - paddingLeft, 0),
    y: Math.max(pageHeight - spanBounds.bottom - paddingBottom - verticalShift, 0),
    width: Math.max(spanBounds.right - spanBounds.x + paddingLeft + paddingRight, 1),
    height: Math.max(spanBounds.bottom - spanBounds.top + paddingTop + paddingBottom, 1),
  }
}

function resolveSpanBackgroundFillBounds({
  pageWidth,
  pageHeight,
  currentLine,
  baselineLine,
  currentSpan,
  baselineSpan,
}: {
  pageWidth: number
  pageHeight: number
  currentLine: ReconstructedLine
  baselineLine?: ReconstructedLine
  currentSpan: ReconstructedSpan
  baselineSpan?: ReconstructedSpan
}) {
  const spanBounds = resolveReconstructedSpanBounds(pageHeight, currentSpan, baselineSpan)

  if (!spanBounds) {
    return null
  }

  const fillBackgroundColor = resolveSafeReconstructedBackgroundColor(
    currentSpan.backgroundColor ?? baselineSpan?.backgroundColor,
    currentSpan.color ?? baselineSpan?.color,
  )
  const fillTextColor = resolveSafeReconstructedTextColor(
    currentSpan.color ?? baselineSpan?.color,
    fillBackgroundColor,
  )

  if (!shouldUseExpandedChromaticBackgroundFill(fillBackgroundColor, fillTextColor)) {
    return spanBounds
  }

  const lineBounds = resolveReconstructedLineFillBounds(pageWidth, pageHeight, currentLine, baselineLine)

  if (!lineBounds) {
    return spanBounds
  }

  const maxFontSize = Math.max(currentSpan.fontSize, baselineSpan?.fontSize ?? 0)
  const horizontalPadding = Math.max(maxFontSize * 1.6, 12)
  const leftHorizontalPadding = horizontalPadding * CHROMATIC_BACKGROUND_LEFT_PADDING_FACTOR
  const verticalPadding = Math.max(maxFontSize * 0.38, 3)
  const left = Math.max(Math.min(spanBounds.x, lineBounds.x) - leftHorizontalPadding, 0)
  const top = Math.max(Math.min(spanBounds.y, lineBounds.y) - verticalPadding, 0)
  const right = Math.min(
    pageWidth,
    Math.max(spanBounds.x + spanBounds.width, lineBounds.x + lineBounds.width) + horizontalPadding,
  )
  const bottom = Math.min(
    pageHeight,
    Math.max(spanBounds.y + spanBounds.height, lineBounds.y + lineBounds.height) + verticalPadding,
  )

  return {
    x: left,
    y: top,
    width: Math.max(right - left, spanBounds.width),
    height: Math.max(bottom - top, spanBounds.height),
  }
}

function resolveReconstructedLineFillBounds(
  pageWidth: number,
  pageHeight: number,
  currentLine: ReconstructedLine,
  baselineLine?: ReconstructedLine,
) {
  const allSpans = [...currentLine.spans, ...(baselineLine?.spans ?? [])]

  if (allSpans.length === 0) {
    return null
  }

  const lineTop = Math.min(currentLine.y, baselineLine?.y ?? Number.POSITIVE_INFINITY)
  const lineBottom = Math.max(
    currentLine.y + currentLine.lineHeight,
    (baselineLine?.y ?? 0) + (baselineLine?.lineHeight ?? 0),
  )
  const lineLeft = Math.max(Math.min(...allSpans.map((span) => span.x)), 0)
  const lineRight = Math.min(pageWidth, Math.max(...allSpans.map((span) => span.x + span.width)))

  if (!Number.isFinite(lineTop) || lineRight <= lineLeft || lineBottom <= lineTop) {
    return null
  }

  return {
    x: lineLeft,
    y: Math.max(pageHeight - lineBottom, 0),
    width: Math.max(lineRight - lineLeft, 1),
    height: Math.max(lineBottom - lineTop, 1),
  }
}

function shouldUseExpandedChromaticBackgroundFill(
  backgroundColor: string,
  textColor: string,
) {
  return computeColorChroma(backgroundColor) >= 52 && computeColorLuminance(textColor) >= 228
}

function resolveSpanDrawY(
  pageHeight: number,
  currentSpan: ReconstructedSpan,
  baselineSpan?: ReconstructedSpan,
) {
  const anchorTop = baselineSpan?.y ?? currentSpan.y
  const anchorHeight = baselineSpan?.height ?? currentSpan.height
  return pageHeight - anchorTop - anchorHeight
}

function resolveSpanDrawX(
  pageWidth: number,
  currentSpan: ReconstructedSpan,
  baselineSpan?: ReconstructedSpan,
) {
  const anchorX = currentSpan.x
  const estimatedWidth = Math.max(
    currentSpan.width,
    baselineSpan?.width ?? 0,
    currentSpan.fontSize * 0.4,
  )

  return Math.max(
    Math.min(anchorX + EDITED_TEXT_HORIZONTAL_NUDGE_PT, pageWidth - estimatedWidth),
    0,
  )
}

function resolveSpanInkTop(span: ReconstructedSpan) {
  return span.y + resolveSpanVisualOffsetPt(span) - Math.min(span.fontSize * 0.04, 0.45)
}

function resolveSpanInkBottom(span: ReconstructedSpan) {
  return (
    span.y +
    resolveSpanVisualOffsetPt(span) +
    Math.max(Math.min(span.height, span.fontSize * 0.92), span.fontSize * 0.82)
  )
}

function measureSingleSpanInkBounds(span: ReconstructedSpan) {
  return {
    x: span.x,
    top: resolveSpanInkTop(span),
    right: span.x + span.width,
    bottom: resolveSpanInkBottom(span),
  }
}

function normalizeAlignment(value: string | undefined): ReconstructedAlignment {
  if (value === 'left' || value === 'center' || value === 'right' || value === 'justify') {
    return value
  }

  return 'left'
}

function normalizePageSource(value: string | undefined): ReconstructedPageSource {
  if (value === 'pdf-text' || value === 'ocr' || value === 'empty') {
    return value
  }

  return 'pdf-text'
}

async function extractTextDrawStyles(page: PDFPageProxy): Promise<TextDrawStyle[]> {
  const operatorList = await page.getOperatorList()
  const extractedStyles: TextDrawStyle[] = []
  let currentColor = '#1a1a1a'
  let currentFontName = 'sans-serif'
  let currentFontSize = 12

  for (let index = 0; index < operatorList.fnArray.length; index += 1) {
    const fnId = operatorList.fnArray[index]
    const args = operatorList.argsArray[index] ?? []

    if (fnId === OPS.setFillRGBColor || fnId === OPS.setFillGray || fnId === OPS.setFillCMYKColor) {
      currentColor = resolveOperatorFillColor(fnId, args)
      continue
    }

    if (fnId === OPS.setFont) {
      currentFontName = typeof args[0] === 'string' ? args[0] : currentFontName
      currentFontSize =
        typeof args[1] === 'number' && Number.isFinite(args[1]) ? Math.max(args[1], 1) : currentFontSize
      continue
    }

    if (fnId !== OPS.showText && fnId !== OPS.showSpacedText) {
      continue
    }

    const text = extractPdfTextFromOperatorArgs(args[0])

    if (!text.trim()) {
      continue
    }

    extractedStyles.push({
      text,
      color: currentColor,
      fontName: currentFontName,
      fontSize: currentFontSize,
    })
  }

  return extractedStyles
}

function extractPdfTextFromOperatorArgs(value: unknown): string {
  if (!Array.isArray(value)) {
    return ''
  }

  let text = ''

  for (const part of value) {
    if (typeof part === 'number') {
      continue
    }

    if (!part || typeof part !== 'object') {
      continue
    }

    const unicodeValue =
      'unicode' in part && typeof part.unicode === 'string'
        ? part.unicode
        : 'fontChar' in part && typeof part.fontChar === 'string'
          ? part.fontChar
          : ''

    text += unicodeValue
  }

  return text
}

function resolveOperatorFillColor(fnId: number, args: unknown[]) {
  const directHexColor = typeof args[0] === 'string' ? normalizeHexColor(args[0]) : null

  if (directHexColor) {
    return directHexColor
  }

  if (fnId === OPS.setFillGray) {
    const gray = clampPdfColorComponent(Number(args[0]))
    return convertRgbToHex(gray, gray, gray)
  }

  if (fnId === OPS.setFillRGBColor) {
    return convertRgbToHex(
      clampPdfColorComponent(Number(args[0])),
      clampPdfColorComponent(Number(args[1])),
      clampPdfColorComponent(Number(args[2])),
    )
  }

  if (fnId === OPS.setFillCMYKColor) {
    const cyan = clampCmykComponent(Number(args[0]))
    const magenta = clampCmykComponent(Number(args[1]))
    const yellow = clampCmykComponent(Number(args[2]))
    const black = clampCmykComponent(Number(args[3]))
    const red = 1 - Math.min(1, cyan + black)
    const green = 1 - Math.min(1, magenta + black)
    const blue = 1 - Math.min(1, yellow + black)
    return convertRgbToHex(red, green, blue)
  }

  return '#1a1a1a'
}

function normalizeHexColor(value: string) {
  const normalizedValue = value.trim().toLowerCase()

  if (/^#[0-9a-f]{6}$/i.test(normalizedValue)) {
    return normalizedValue
  }

  return null
}

export function resolveSafeReconstructedTextColor(
  colorValue: string | undefined,
  backgroundColor?: string | null,
) {
  const normalizedColor = typeof colorValue === 'string' ? normalizeHexColor(colorValue) : null

  if (!normalizedColor) {
    return DEFAULT_RECONSTRUCTED_TEXT_COLOR
  }

  return isUnsafeLightTextColor(normalizedColor) &&
    !canPreserveLightTextColor(normalizedColor, backgroundColor)
    ? DEFAULT_RECONSTRUCTED_TEXT_COLOR
    : normalizedColor
}

export function resolveSafeReconstructedBackgroundColor(
  colorValue: string | null | undefined,
  textColor?: string,
) {
  const normalizedColor = typeof colorValue === 'string' ? normalizeHexColor(colorValue) : null

  if (!normalizedColor) {
    return DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR
  }

  return isProbablyIncorrectDarkBackground(normalizedColor, textColor)
    ? DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR
    : normalizedColor
}

function isProbablyIncorrectDarkBackground(
  backgroundColor: string,
  textColor: string | undefined,
) {
  const safeTextColor = resolveSafeReconstructedTextColor(textColor)
  const backgroundLuminance = computeColorLuminance(backgroundColor)
  const textLuminance = computeColorLuminance(safeTextColor)
  const contrastRatio = computeContrastRatio(backgroundLuminance, textLuminance)

  return backgroundLuminance <= 96 && textLuminance <= 128 && contrastRatio < 3.2
}

function computeColorLuminance(colorValue: string) {
  const normalizedColor = normalizeHexColor(colorValue)

  if (!normalizedColor) {
    return 255
  }

  const red = Number.parseInt(normalizedColor.slice(1, 3), 16)
  const green = Number.parseInt(normalizedColor.slice(3, 5), 16)
  const blue = Number.parseInt(normalizedColor.slice(5, 7), 16)

  return (red * 299 + green * 587 + blue * 114) / 1000
}

function computeContrastRatio(leftLuminance: number, rightLuminance: number) {
  const lighter = Math.max(leftLuminance, rightLuminance)
  const darker = Math.min(leftLuminance, rightLuminance)

  return (lighter + 5) / (darker + 5)
}

function isUnsafeLightTextColor(colorValue: string) {
  const red = Number.parseInt(colorValue.slice(1, 3), 16)
  const green = Number.parseInt(colorValue.slice(3, 5), 16)
  const blue = Number.parseInt(colorValue.slice(5, 7), 16)
  const luminance = (red * 299 + green * 587 + blue * 114) / 1000

  return luminance >= 242
}

function canPreserveLightTextColor(
  textColor: string,
  backgroundColor: string | null | undefined,
) {
  const normalizedBackgroundColor =
    typeof backgroundColor === 'string' ? normalizeHexColor(backgroundColor) : null

  if (!normalizedBackgroundColor) {
    return false
  }

  const contrastRatio = computeContrastRatio(
    computeColorLuminance(textColor),
    computeColorLuminance(normalizedBackgroundColor),
  )
  const colorDistance = computeColorComponentDistance(
    parseHexColorComponents(textColor),
    parseHexColorComponents(normalizedBackgroundColor),
  )

  return (
    computeColorLuminance(normalizedBackgroundColor) <= 246 &&
    (contrastRatio >= 1.16 || colorDistance >= 46)
  )
}

function clampPdfColorComponent(value: number) {
  if (!Number.isFinite(value)) {
    return 0.1
  }

  return Math.min(Math.max(value, 0), 1)
}

function clampCmykComponent(value: number) {
  if (!Number.isFinite(value)) {
    return 0
  }

  return Math.min(Math.max(value, 0), 1)
}

function convertRgbToHex(red: number, green: number, blue: number) {
  return `#${convertColorComponentToHex(red)}${convertColorComponentToHex(green)}${convertColorComponentToHex(blue)}`
}

function convertColorComponentToHex(value: number) {
  return Math.round(clampPdfColorComponent(value) * 255)
    .toString(16)
    .padStart(2, '0')
}

function createArrayBufferFromBytes(bytes: Uint8Array) {
  const nextBytes = new Uint8Array(bytes.byteLength)
  nextBytes.set(bytes)
  return nextBytes.buffer
}

async function collectOcrItemsForPage(
  page: PDFPageProxy,
  pageNumber: number,
  pageCount: number,
  options: ReconstructPdfForEditingOptions,
) {
  options.onProgress?.({
    stage: 'preparing-ocr',
    pageNumber,
    pageCount,
  })

  const worker = await getSharedOcrWorker()
  const renderedPage = await renderPdfPageToCanvas(page, OCR_RENDER_SCALE)

  try {
    options.onProgress?.({
      stage: 'running-ocr',
      pageNumber,
      pageCount,
    })

    const recognition = await worker.recognize(
      renderedPage.canvas,
      {},
      {
        text: true,
        blocks: true,
        layoutBlocks: true,
      },
    )

    return extractNormalizedItemsFromOcrResult(recognition, OCR_RENDER_SCALE)
  } finally {
    renderedPage.canvas.width = 0
    renderedPage.canvas.height = 0
    page.cleanup()
  }
}

async function getSharedOcrWorker() {
  if (!sharedOcrWorkerPromise) {
    sharedOcrWorkerPromise = createOcrWorker().catch((error) => {
      sharedOcrWorkerPromise = null
      throw error
    })
  }

  return sharedOcrWorkerPromise
}

async function createOcrWorker() {
  const importedModule = (await import('tesseract.js')) as unknown as
    | TesseractModule
    | {
        default?: TesseractModule
      }
  const tesseractModule =
    'createWorker' in importedModule ? importedModule : importedModule.default

  if (!tesseractModule?.createWorker) {
    throw new Error('Nao foi possivel inicializar o OCR para reconstruir o PDF.')
  }

  const worker = await tesseractModule.createWorker(OCR_LANGUAGE, undefined, {
    logger: () => {},
    errorHandler: () => {},
  })
  const sparseTextMode = tesseractModule.PSM?.SPARSE_TEXT

  await worker.setParameters({
    preserve_interword_spaces: '1',
    ...(sparseTextMode ? { tessedit_pageseg_mode: sparseTextMode } : {}),
  })

  return worker
}

async function renderPdfPageToCanvas(page: PDFPageProxy, scale: number) {
  const viewport = page.getViewport({ scale })
  const canvas = createCanvasElement(viewport.width, viewport.height)
  const context = canvas.getContext('2d')

  if (!context) {
    throw new Error('Nao foi possivel criar a superficie de OCR desta pagina.')
  }

  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  await page.render({ canvas, canvasContext: context, viewport }).promise

  return {
    canvas,
    viewport,
  }
}

function createCanvasElement(width: number, height: number) {
  if (typeof document === 'undefined') {
    throw new Error('O OCR do PDF precisa do navegador para renderizar a pagina.')
  }

  const canvas = document.createElement('canvas')
  canvas.width = Math.max(Math.ceil(width), 1)
  canvas.height = Math.max(Math.ceil(height), 1)
  return canvas
}

function extractNormalizedItemsFromOcrResult(
  recognition: TesseractRecognizeResult,
  renderScale: number,
) {
  const normalizedItems: NormalizedItem[] = []
  const blocks = recognition.data.blocks ?? []
  let itemIndex = 0

  for (const block of blocks) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of paragraph.lines ?? []) {
        for (const word of line.words ?? []) {
          const text = normalizeOcrText(word.text)

          if (!text) {
            continue
          }

          const width = Math.max((word.bbox.x1 - word.bbox.x0) / renderScale, 1)
          const height = Math.max((word.bbox.y1 - word.bbox.y0) / renderScale, 1)
          const fontName = word.font_name || 'ocr-fallback'
          const fontNameLower = fontName.toLowerCase()

          normalizedItems.push({
            id: `ocr-span-${itemIndex}`,
            text,
            fontSize: Math.max(height * OCR_FONT_SIZE_RATIO, 8),
            fontName,
            isBold: /bold|heavy|black|semibold/.test(fontNameLower),
            isItalic: /italic|oblique/.test(fontNameLower),
            color: '#1a1a1a',
            backgroundColor: DEFAULT_RECONSTRUCTED_BACKGROUND_COLOR,
            x: word.bbox.x0 / renderScale,
            y: word.bbox.y0 / renderScale,
            width,
            height,
          })
          itemIndex += 1
        }
      }
    }
  }

  return normalizedItems
}

function normalizeOcrText(value: string) {
  return value.replace(/\s+/g, ' ').trim()
}
