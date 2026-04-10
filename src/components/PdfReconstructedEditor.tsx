import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'

import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Bold,
  Italic,
  Palette,
  Type,
} from 'lucide-react'
import { pdfjs } from 'react-pdf'
import type { PDFDocumentProxy } from 'pdfjs-dist/types/src/display/api'

import { cn } from '../lib/cn'
import {
  isReconstructedSpanChanged,
  measureReconstructedSpanInkBounds,
  ptToPx,
  pxToPt,
  resolveSafeReconstructedBackgroundColor,
  resolveSafeReconstructedTextColor,
  type ReconstructedAlignment,
  type ReconstructedPage,
  type ReconstructedSpan,
} from './pdfReconstructEditor'

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString()

type SelectedSpanPath = {
  pageNumber: number
  blockId: string
  lineId: string
  spanId: string
}

type LayoutRealFontOption = 'sans' | 'serif' | 'mono'

const REFLOW_LINK_GAP_FACTOR = 1.4

let sharedMeasureContext: CanvasRenderingContext2D | null | undefined

interface PdfReconstructedEditorProps {
  pages: ReconstructedPage[]
  onPagesChange: (pages: ReconstructedPage[]) => void
  baselinePages?: ReconstructedPage[]
  pdfBytes?: Uint8Array | null
  isLoading?: boolean
  errorMessage?: string | null
  className?: string
}

export function PdfReconstructedEditor({
  pages,
  onPagesChange,
  baselinePages = [],
  pdfBytes = null,
  isLoading = false,
  errorMessage = null,
  className,
}: PdfReconstructedEditorProps) {
  const surfaceRef = useRef<HTMLDivElement | null>(null)
  const [surfaceWidth, setSurfaceWidth] = useState(0)
  const [selectedSpanPath, setSelectedSpanPath] = useState<SelectedSpanPath | null>(null)
  const [selectedBlockKey, setSelectedBlockKey] = useState<string | null>(null)
  const [editingSpanPath, setEditingSpanPath] = useState<SelectedSpanPath | null>(null)
  const [editingSpanText, setEditingSpanText] = useState('')
  const [pdfDocument, setPdfDocument] = useState<PDFDocumentProxy | null>(null)

  useEffect(() => {
    const element = surfaceRef.current
    if (!element || typeof ResizeObserver === 'undefined') {
      return
    }

    const observer = new ResizeObserver((entries) => {
      setSurfaceWidth(entries[0]?.contentRect.width ?? 0)
    })

    observer.observe(element)
    setSurfaceWidth(element.getBoundingClientRect().width)

    return () => observer.disconnect()
  }, [])

  const selectedSpan = useMemo(() => {
    if (!selectedSpanPath) {
      return null
    }

    return findSelectedSpan(pages, selectedSpanPath)
  }, [pages, selectedSpanPath])

  const baselineLineMap = useMemo(() => createBaselineLineMap(baselinePages), [baselinePages])

  useEffect(() => {
    if (!editingSpanPath) {
      return
    }

    const editingSpan = findSelectedSpan(pages, editingSpanPath)

    if (!editingSpan) {
      setEditingSpanPath(null)
      setEditingSpanText('')
    }
  }, [editingSpanPath, pages])

  useEffect(() => {
    setPdfDocument(null)

    if (!pdfBytes) {
      return
    }

    let disposed = false
    let loadedDocument: PDFDocumentProxy | null = null
    const loadingTask = pdfjs.getDocument({ data: pdfBytes.slice() })

    void loadingTask.promise
      .then((nextDocument) => {
        if (disposed) {
          void nextDocument.destroy()
          return
        }

        loadedDocument = nextDocument
        setPdfDocument(nextDocument)
      })
      .catch(() => {
        if (!disposed) {
          setPdfDocument(null)
        }
      })

    return () => {
      disposed = true
      void loadingTask.destroy()

      if (loadedDocument) {
        void loadedDocument.destroy()
      }
    }
  }, [pdfBytes])

  function applySpanPatch(patch: Partial<ReconstructedSpan>) {
    if (!selectedSpanPath) {
      return
    }

    applyChangeToPages({
      pages,
      onPagesChange,
      baselineLineMap,
      selectedSpanPath,
      patch,
    })
  }

  function applyBlockAlignment(alignment: ReconstructedAlignment) {
    if (!selectedBlockKey) {
      return
    }

    onPagesChange(
      pages.map((page) => ({
        ...page,
        blocks: page.blocks.map((block) =>
          `${page.pageNumber}:${block.id}` === selectedBlockKey ? { ...block, align: alignment } : block,
        ),
      })),
    )
  }

  function updateSpanText(path: SelectedSpanPath, nextText: string) {
    applyChangeToPages({
      pages,
      onPagesChange,
      baselineLineMap,
      selectedSpanPath: path,
      patch: { text: nextText.replace(/\r?\n/g, '') },
    })
  }

  function startSpanEditing(path: SelectedSpanPath, blockKey: string, text: string) {
    setSelectedBlockKey(blockKey)
    setSelectedSpanPath(path)
    setEditingSpanPath(path)
    setEditingSpanText(text)
  }

  function commitSpanEditing(path: SelectedSpanPath, nextText: string) {
    updateSpanText(path, nextText)
    setEditingSpanPath(null)
    setEditingSpanText('')
  }

  function cancelSpanEditing() {
    setEditingSpanPath(null)
    setEditingSpanText('')
  }

  const pageCount = pages.length
  const blockCount = pages.reduce((total, page) => total + page.blocks.length, 0)
  const ocrPageCount = pages.reduce(
    (total, page) => total + (page.source === 'ocr' ? 1 : 0),
    0,
  )

  if (isLoading) {
    return (
      <EditorNoticeBox
        title="Reconstruindo layout"
        description="O PDF esta sendo lido e refeito em camadas editaveis."
      />
    )
  }

  if (errorMessage) {
    return (
      <div className="rounded-[20px] border border-rose-200 bg-rose-50 px-5 py-4 text-sm text-rose-800">
        {errorMessage}
      </div>
    )
  }

  if (pageCount === 0) {
    return (
      <EditorNoticeBox
        title="Nada para editar"
        description="Nao encontramos texto reconstruivel neste PDF. Use o modo em blocos para refazer o documento."
      />
    )
  }

  const renderedPages = pages.map((page) => {
    const pageWidthPx = ptToPx(page.width)
    const pageHeightPx = ptToPx(page.height)
    const scale = surfaceWidth > 0 ? Math.min(surfaceWidth / pageWidthPx, 1.2) : 1
    const scaledPageWidthPx = pageWidthPx * scale
    const scaledPageHeightPx = pageHeightPx * scale
    const isOcrPage = page.source === 'ocr'

    return (
      <div key={page.pageNumber} className="space-y-2">
        <span className="inline-flex rounded-full border border-slate-200 bg-white px-3 py-1 text-[0.68rem] font-bold uppercase tracking-[0.14em] text-slate-500">
          Pagina {page.pageNumber}
        </span>

        <div
          className="relative mx-auto overflow-hidden rounded-sm border border-slate-300 bg-white shadow-[0_18px_38px_rgba(15,23,42,0.12)]"
          style={{
            width: scaledPageWidthPx,
            height: scaledPageHeightPx,
          }}
        >
          {pdfDocument ? (
            <div
              className="pointer-events-none absolute inset-0 z-0"
              style={{
                opacity: isOcrPage ? 0.42 : 1,
                filter: isOcrPage ? 'saturate(0.82)' : undefined,
              }}
            >
              <PdfPageCanvas
                pdfDocument={pdfDocument}
                pageNumber={page.pageNumber}
                width={scaledPageWidthPx}
                height={scaledPageHeightPx}
              />
            </div>
          ) : null}

          <div
            className="absolute inset-0 z-10"
            style={{
              background: isOcrPage ? 'rgba(240, 249, 255, 0.18)' : undefined,
            }}
          >
            {page.blocks.map((block) =>
              block.lines.map((line) => {
                const blockKey = `${page.pageNumber}:${block.id}`
                const baselineLine = baselineLineMap.get(
                  createLineKey(page.pageNumber, block.id, line.id),
                )
                const isLineActive = Boolean(
                  (selectedSpanPath &&
                    selectedSpanPath.pageNumber === page.pageNumber &&
                    selectedSpanPath.blockId === block.id &&
                    selectedSpanPath.lineId === line.id) ||
                    (editingSpanPath &&
                      editingSpanPath.pageNumber === page.pageNumber &&
                      editingSpanPath.blockId === block.id &&
                      editingSpanPath.lineId === line.id),
                )

                return (
                  <div
                    key={`${block.id}:${line.id}`}
                    role="presentation"
                    onMouseDown={() => setSelectedBlockKey(blockKey)}
                    className={cn(
                      'rounded-sm transition',
                      isLineActive && 'bg-slate-100/55',
                    )}
                    style={{
                      position: 'absolute',
                      top: ptToPx(line.y) * scale,
                      left: ptToPx(block.x) * scale,
                      width: Math.max(ptToPx(block.width), 24) * scale,
                      minHeight: ptToPx(line.lineHeight) * scale,
                      textAlign: block.align === 'justify' ? 'justify' : block.align,
                      lineHeight: `${ptToPx(line.lineHeight) * scale}px`,
                      overflow: 'visible',
                      whiteSpace: 'nowrap',
                      zIndex: 1,
                    }}
                  >
                    {line.spans.map((span, spanIndex) => {
                      const spanPath = {
                        pageNumber: page.pageNumber,
                        blockId: block.id,
                        lineId: line.id,
                        spanId: span.id,
                      } satisfies SelectedSpanPath
                      const baselineSpan = baselineLine?.spans[spanIndex]
                      const isChangedSpan =
                        isOcrPage || isReconstructedSpanChanged(span, baselineSpan)
                      const isSelectedSpanActive = Boolean(
                        selectedSpanPath && isSameSelectedSpanPath(selectedSpanPath, spanPath),
                      )
                      const isEditingSpan = Boolean(
                        editingSpanPath && isSameSelectedSpanPath(editingSpanPath, spanPath),
                      )
                      const editingSlot = resolveEditableSpanSlot({
                        block,
                        line,
                        spanIndex,
                      })
                      const previewStyle = resolvePreviewSpanStyle({
                        span,
                        blockX: block.x,
                        lineY: line.y,
                        scale,
                        revealText: isChangedSpan || isSelectedSpanActive,
                        isSelected: isSelectedSpanActive,
                        isOcr: isOcrPage,
                      })
                      const editingFieldStyle = resolveEditingFieldStyle({
                        span,
                        slot: editingSlot,
                        blockX: block.x,
                        lineY: line.y,
                        scale,
                        draftText: editingSpanText || span.text,
                      })

                      return (
                        <Fragment key={span.id}>
                          {isChangedSpan ? (
                            <span
                              aria-hidden
                              className="pointer-events-none absolute"
                              style={resolvePreviewSpanMaskStyle({
                                currentSpan: span,
                                baselineSpan,
                                lineY: line.y,
                                blockX: block.x,
                                scale,
                              })}
                            />
                          ) : null}

                          {isEditingSpan ? (
                            <EditingSpanField
                              span={span}
                              value={editingSpanText}
                              style={editingFieldStyle}
                              onChange={setEditingSpanText}
                              onBlur={() => commitSpanEditing(spanPath, editingSpanText)}
                              onCancel={cancelSpanEditing}
                            />
                          ) : (
                            <EditableSpan
                              span={span}
                              style={previewStyle}
                              onActivate={() => startSpanEditing(spanPath, blockKey, span.text)}
                            />
                          )}
                        </Fragment>
                      )
                    })}
                  </div>
                )
              }),
            )}

            {page.blocks.length === 0 ? (
              <div className="absolute bottom-4 left-4 rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-800 shadow-sm">
                Sem texto editavel detectado nesta pagina
              </div>
            ) : page.source === 'ocr' ? (
              <div className="absolute bottom-4 left-4 rounded-full border border-sky-200 bg-sky-50 px-3 py-1 text-xs font-semibold text-sky-800 shadow-sm">
                Camada editavel aproximada por OCR
              </div>
            ) : null}
          </div>
        </div>
      </div>
    )
  })

  return (
    <div className={cn('space-y-4', className)}>
      <div className="rounded-[22px] border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-[0.66rem] font-bold uppercase tracking-[0.16em] text-slate-400">
              Edicao visual reconstruida
            </p>
            <p className="mt-1 text-sm leading-6 text-slate-600">
              O texto foi reposicionado para parecer o documento real. Melhor para ajustes curtos,
              como trocar palavras, siglas e pequenas frases.
            </p>
            {ocrPageCount > 0 ? (
              <p className="mt-2 text-xs font-semibold uppercase tracking-[0.14em] text-sky-700">
                {ocrPageCount} pagina(s) usam OCR aproximado. Clique nas palavras destacadas para editar.
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-500">
            <span className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1">
              {pageCount} pagina(s)
            </span>
            <span className="rounded-full border border-slate-200 bg-slate-50 px-3 py-1">
              {blockCount} bloco(s)
            </span>
            {ocrPageCount > 0 ? (
              <span className="rounded-full border border-sky-200 bg-sky-50 px-3 py-1 text-sky-700">
                {ocrPageCount} via OCR
              </span>
            ) : null}
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <ToolbarButton
            active={Boolean(selectedSpan?.isBold)}
            disabled={!selectedSpan}
            onClick={() => applySpanPatch({ isBold: !selectedSpan?.isBold })}
            title="Negrito"
          >
            <Bold className="h-4 w-4" />
          </ToolbarButton>
          <ToolbarButton
            active={Boolean(selectedSpan?.isItalic)}
            disabled={!selectedSpan}
            onClick={() => applySpanPatch({ isItalic: !selectedSpan?.isItalic })}
            title="Italico"
          >
            <Italic className="h-4 w-4" />
          </ToolbarButton>

          <div className="mx-1 h-5 w-px bg-slate-200" />

          <ToolbarButton
            active={resolveSelectedAlignment(pages, selectedBlockKey) === 'left'}
            disabled={!selectedBlockKey}
            onClick={() => applyBlockAlignment('left')}
            title="Alinhar a esquerda"
          >
            <AlignLeft className="h-4 w-4" />
          </ToolbarButton>
          <ToolbarButton
            active={resolveSelectedAlignment(pages, selectedBlockKey) === 'center'}
            disabled={!selectedBlockKey}
            onClick={() => applyBlockAlignment('center')}
            title="Centralizar bloco"
          >
            <AlignCenter className="h-4 w-4" />
          </ToolbarButton>
          <ToolbarButton
            active={resolveSelectedAlignment(pages, selectedBlockKey) === 'right'}
            disabled={!selectedBlockKey}
            onClick={() => applyBlockAlignment('right')}
            title="Alinhar a direita"
          >
            <AlignRight className="h-4 w-4" />
          </ToolbarButton>
          <ToolbarButton
            active={resolveSelectedAlignment(pages, selectedBlockKey) === 'justify'}
            disabled={!selectedBlockKey}
            onClick={() => applyBlockAlignment('justify')}
            title="Justificar bloco"
          >
            <AlignJustify className="h-4 w-4" />
          </ToolbarButton>

          <div className="mx-1 h-5 w-px bg-slate-200" />

          <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-700">
            <Type className="h-3.5 w-3.5 text-slate-400" />
            <select
              disabled={!selectedSpan}
              value={selectedSpan ? resolveLayoutRealFontOption(selectedSpan.fontName) : 'sans'}
              onChange={(event) =>
                applySpanPatch({
                  fontName: event.target.value as LayoutRealFontOption,
                })
              }
              className="bg-transparent outline-none disabled:cursor-not-allowed"
            >
              <option value="sans">Sans</option>
              <option value="serif">Serif</option>
              <option value="mono">Mono</option>
            </select>
          </label>

          <label className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-700">
            <Type className="h-3.5 w-3.5 text-slate-400" />
            <select
              disabled={!selectedSpan}
              value={selectedSpan ? String(Math.round(selectedSpan.fontSize)) : '12'}
              onChange={(event) =>
                applySpanPatch({
                  fontSize: Number.parseInt(event.target.value, 10) || selectedSpan?.fontSize || 12,
                })
              }
              className="bg-transparent outline-none disabled:cursor-not-allowed"
            >
              {[10, 11, 12, 14, 16, 18, 22, 28].map((size) => (
                <option key={size} value={size}>
                  {size}px
                </option>
              ))}
            </select>
          </label>

          <label className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-semibold text-slate-700">
            <Palette className="h-3.5 w-3.5 text-slate-400" />
            <input
              type="color"
              disabled={!selectedSpan}
              value={selectedSpan?.color ?? '#1a1a1a'}
              onChange={(event) =>
                applySpanPatch({
                  color: event.target.value,
                })
              }
              className="h-6 w-8 cursor-pointer rounded border-none bg-transparent p-0 disabled:cursor-not-allowed"
              title="Cor do texto"
            />
            <span className="min-w-[4.8rem] uppercase tracking-[0.08em] text-slate-500">
              {selectedSpan?.color ?? '#1A1A1A'}
            </span>
          </label>
        </div>
      </div>

      <div
        ref={surfaceRef}
        className="space-y-5 rounded-[22px] border border-slate-200 bg-slate-100/70 p-4"
      >
        {renderedPages}
      </div>
    </div>
  )
}

function PdfPageCanvas({
  pdfDocument,
  pageNumber,
  width,
  height,
}: {
  pdfDocument: PDFDocumentProxy
  pageNumber: number
  width: number
  height: number
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    const canvasElement = canvasRef.current
    if (!canvasElement || width <= 0 || height <= 0) {
      return
    }

    let disposed = false
    let activePage: Awaited<ReturnType<PDFDocumentProxy['getPage']>> | null = null
    let activeRenderTask:
      | {
          cancel?: () => void
          promise?: Promise<unknown>
        }
      | null = null

    async function renderCanvas() {
      try {
        const canvas = canvasElement!
        const page = await pdfDocument.getPage(pageNumber)

        if (disposed) {
          page.cleanup()
          return
        }

        activePage = page
        const unscaledViewport = page.getViewport({ scale: 1 })
        const scale = width / Math.max(unscaledViewport.width, 1)
        const viewport = page.getViewport({ scale })
        const context = canvas.getContext('2d')

        if (!context) {
          return
        }

        canvas.width = Math.max(Math.ceil(viewport.width), 1)
        canvas.height = Math.max(Math.ceil(viewport.height), 1)
        canvas.style.width = `${width}px`
        canvas.style.height = `${height}px`

        context.setTransform(1, 0, 0, 1, 0, 0)
        context.clearRect(0, 0, canvas.width, canvas.height)

        activeRenderTask = page.render({
          canvas,
          canvasContext: context,
          viewport,
        })

        await activeRenderTask.promise
      } catch (error) {
        if (!isPdfRenderCancellationError(error)) {
          console.error('Nao foi possivel renderizar a pagina do PDF no editor.', error)
        }
      } finally {
        activePage?.cleanup()
      }
    }

    void renderCanvas()

    return () => {
      disposed = true
      activeRenderTask?.cancel?.()
    }
  }, [height, pageNumber, pdfDocument, width])

  return <canvas ref={canvasRef} className="block h-full w-full" />
}

function EditableSpan({
  span,
  style,
  onActivate,
}: {
  span: ReconstructedSpan
  style: CSSProperties
  onActivate: () => void
}) {
  return (
    <span
      role="button"
      tabIndex={0}
      onMouseDown={(event) => {
        event.preventDefault()
      }}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onActivate()
      }}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onActivate()
        }
      }}
      style={style}
    >
      {span.text}
    </span>
  )
}

function EditingSpanField({
  span,
  value,
  style,
  onChange,
  onBlur,
  onCancel,
}: {
  span: ReconstructedSpan
  value: string
  style: CSSProperties
  onChange: (value: string) => void
  onBlur: () => void
  onCancel: () => void
}) {
  return (
    <input
      autoFocus
      type="text"
      spellCheck={false}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onBlur={onBlur}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          event.currentTarget.blur()
        }

        if (event.key === 'Escape') {
          event.preventDefault()
          onChange(span.text)
          onCancel()
        }
      }}
      style={style}
    />
  )
}

function ToolbarButton({
  active = false,
  disabled = false,
  onClick,
  title,
  children,
}: {
  active?: boolean
  disabled?: boolean
  onClick: () => void
  title: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={cn(
        'inline-flex h-8 w-8 items-center justify-center rounded-lg border text-slate-600 transition',
        active
          ? 'border-sky-300 bg-sky-50 text-sky-700'
          : 'border-transparent hover:border-slate-200 hover:bg-slate-50 hover:text-slate-900',
        disabled && 'cursor-not-allowed opacity-45',
      )}
    >
      {children}
    </button>
  )
}

function EditorNoticeBox({
  title,
  description,
}: {
  title: string
  description: string
}) {
  return (
    <div className="flex min-h-[220px] items-center justify-center rounded-[20px] border border-slate-200 bg-slate-50 py-10 text-center">
      <div className="max-w-md px-5">
        <p className="text-sm font-semibold text-slate-700">{title}</p>
        <p className="mt-2 text-sm leading-6 text-slate-500">{description}</p>
      </div>
    </div>
  )
}

function applyChangeToPages({
  pages,
  onPagesChange,
  baselineLineMap,
  selectedSpanPath,
  patch,
}: {
  pages: ReconstructedPage[]
  onPagesChange: (pages: ReconstructedPage[]) => void
  baselineLineMap: Map<string, ReconstructedPage['blocks'][number]['lines'][number]>
  selectedSpanPath: SelectedSpanPath
  patch: Partial<ReconstructedSpan>
}) {
  onPagesChange(
    pages.map((page) => {
      if (page.pageNumber !== selectedSpanPath.pageNumber) {
        return page
      }

      return {
        ...page,
        blocks: page.blocks.map((block) => {
          if (block.id !== selectedSpanPath.blockId) {
            return block
          }

          const nextLines = block.lines.map((line) => {
            if (line.id !== selectedSpanPath.lineId) {
              return line
            }

            const baselineLine = baselineLineMap.get(
              createLineKey(page.pageNumber, block.id, line.id),
            )

            const updatedLine = {
              ...line,
              spans: line.spans.map((span) =>
                isSelectedSpan(span.id, page.pageNumber, block.id, line.id, selectedSpanPath)
                  ? { ...span, ...patch }
                  : span,
              ),
            }

            if (!doesSpanPatchAffectLayout(patch)) {
              return updatedLine
            }

            return reflowReconstructedLine(updatedLine, {
              targetSpanId: selectedSpanPath.spanId,
              maxRight: baselineLine ? resolveLineRightEdge(baselineLine) + 32 : undefined,
              preserveWordBoundary: patch.text !== undefined,
            })
          })

          return recomputeBlockBounds({
            ...block,
            lines: nextLines,
          })
        }),
      }
    }),
  )
}

function doesSpanPatchAffectLayout(patch: Partial<ReconstructedSpan>) {
  return (
    patch.text !== undefined ||
    patch.fontSize !== undefined ||
    patch.fontName !== undefined ||
    patch.isBold !== undefined ||
    patch.isItalic !== undefined
  )
}

function isSelectedSpan(
  spanId: string,
  pageNumber: number,
  blockId: string,
  lineId: string,
  selectedSpanPath: SelectedSpanPath,
) {
  return (
    selectedSpanPath.pageNumber === pageNumber &&
    selectedSpanPath.blockId === blockId &&
    selectedSpanPath.lineId === lineId &&
    selectedSpanPath.spanId === spanId
  )
}

function findSelectedSpan(pages: ReconstructedPage[], selectedSpanPath: SelectedSpanPath) {
  for (const page of pages) {
    if (page.pageNumber !== selectedSpanPath.pageNumber) {
      continue
    }

    const block = page.blocks.find((entry) => entry.id === selectedSpanPath.blockId)
    const line = block?.lines.find((entry) => entry.id === selectedSpanPath.lineId)
    const span = line?.spans.find((entry) => entry.id === selectedSpanPath.spanId)

    if (span) {
      return span
    }
  }

  return null
}

function createBaselineLineMap(pages: ReconstructedPage[]) {
  const lineMap = new Map<string, ReconstructedPage['blocks'][number]['lines'][number]>()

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

function resolveSelectedAlignment(pages: ReconstructedPage[], selectedBlockKey: string | null) {
  if (!selectedBlockKey) {
    return null
  }

  for (const page of pages) {
    for (const block of page.blocks) {
      if (`${page.pageNumber}:${block.id}` === selectedBlockKey) {
        return block.align
      }
    }
  }

  return null
}

function isPdfRenderCancellationError(error: unknown) {
  return (
    !!error &&
    typeof error === 'object' &&
    'name' in error &&
    error.name === 'RenderingCancelledException'
  )
}

function resolveBrowserFontFamily(fontName: string) {
  const normalizedName = fontName.toLowerCase()

  if (/times|garamond|serif/.test(normalizedName)) {
    return 'Georgia, "Times New Roman", serif'
  }

  if (/courier|mono|code/.test(normalizedName)) {
    return '"Courier New", monospace'
  }

  return '"Segoe UI", Arial, sans-serif'
}

function isSameSelectedSpanPath(left: SelectedSpanPath, right: SelectedSpanPath) {
  return (
    left.pageNumber === right.pageNumber &&
    left.blockId === right.blockId &&
    left.lineId === right.lineId &&
    left.spanId === right.spanId
  )
}

function resolvePreviewSpanStyle({
  span,
  blockX,
  lineY,
  scale,
  revealText,
  isSelected,
  isOcr,
}: {
  span: ReconstructedSpan
  blockX: number
  lineY: number
  scale: number
  revealText: boolean
  isSelected: boolean
  isOcr: boolean
}): CSSProperties {
  const spanBounds = measureReconstructedSpanInkBounds(span)
  const spanTop = spanBounds ? spanBounds.top : span.y
  const spanBottom = spanBounds ? spanBounds.bottom : span.y + span.height
  const previewPaddingX = 0.45
  const previewPaddingY = 0.22
  const previewWidth = Math.max(span.width + previewPaddingX * 2, 1)
  const previewHeight = Math.max(spanBottom - spanTop + previewPaddingY * 2, 1)
  const spanBackgroundColor = resolveSafeReconstructedBackgroundColor(
    span.backgroundColor,
    span.color,
  )
  const visibleTextColor = resolveSafeReconstructedTextColor(span.color, span.backgroundColor)

  return {
    position: 'absolute',
    left: `${ptToPx(span.x - blockX - previewPaddingX) * scale}px`,
    top: `${ptToPx(spanTop - lineY - previewPaddingY) * scale}px`,
    width: `${Math.max(ptToPx(previewWidth) * scale, 8)}px`,
    minHeight: `${Math.max(ptToPx(previewHeight) * scale, 8)}px`,
    display: 'block',
    fontSize: ptToPx(span.fontSize) * scale,
    fontWeight: span.isBold ? 700 : 400,
    fontStyle: span.isItalic ? 'italic' : 'normal',
    color: revealText ? visibleTextColor : 'transparent',
    whiteSpace: 'pre',
    fontFamily: resolveBrowserFontFamily(span.fontName),
    textAlign: 'left',
    paddingInline: `${Math.max(ptToPx(previewPaddingX) * scale, 0.5)}px`,
    borderRadius: 3,
    cursor: 'text',
    outline: isSelected ? '1px dashed rgba(15, 23, 42, 0.24)' : 'none',
    backgroundColor: isSelected
      ? withAlpha(spanBackgroundColor, 0.96)
      : isOcr
        ? withAlpha(spanBackgroundColor, 0.88)
        : 'transparent',
    boxShadow: isSelected
      ? '0 4px 10px rgba(15, 23, 42, 0.06)'
      : isOcr
        ? '0 0 0 1px rgba(14, 165, 233, 0.16)'
        : 'none',
    zIndex: 1,
  }
}

function resolveEditableSpanSlot({
  block,
  line,
  spanIndex,
}: {
  block: ReconstructedPage['blocks'][number]
  line: ReconstructedPage['blocks'][number]['lines'][number]
  spanIndex: number
}) {
  const orderedSpans = [...line.spans].sort((left, right) => left.x - right.x)
  const currentSpan = orderedSpans[spanIndex]

  if (!currentSpan) {
    return {
      left: block.x,
      right: block.x + block.width,
      align: 'left' as const,
    }
  }

  const previousSpan = orderedSpans[spanIndex - 1]
  const nextSpan = orderedSpans[spanIndex + 1]
  const currentRight = currentSpan.x + currentSpan.width
  const previousRight = previousSpan ? previousSpan.x + previousSpan.width : block.x
  const nextLeft = nextSpan ? nextSpan.x : block.x + block.width
  const gapLeft = Math.max(currentSpan.x - previousRight, 0)
  const gapRight = Math.max(nextLeft - currentRight, 0)
  const leftIsDetached =
    Boolean(previousSpan) && gapLeft > resolveReflowLinkGap(previousSpan, currentSpan)
  const rightIsDetached =
    Boolean(nextSpan) && gapRight > resolveReflowLinkGap(currentSpan, nextSpan)

  const left = leftIsDetached ? previousRight + 1 : currentSpan.x
  const right = rightIsDetached ? nextLeft - 1 : nextSpan ? currentRight : block.x + block.width

  if (leftIsDetached && !rightIsDetached) {
    return { left, right, align: 'right' as const }
  }

  if (!leftIsDetached && rightIsDetached) {
    return { left, right, align: 'left' as const }
  }

  if (leftIsDetached && rightIsDetached) {
    const leftSlack = currentSpan.x - left
    const rightSlack = right - currentRight

    if (leftSlack > rightSlack * 1.35) {
      return { left, right, align: 'right' as const }
    }

    if (rightSlack > leftSlack * 1.35) {
      return { left, right, align: 'left' as const }
    }

    return { left, right, align: 'center' as const }
  }

  return {
    left: currentSpan.x,
    right: currentRight,
    align: 'left' as const,
  }
}

function resolveEditingFieldStyle({
  span,
  slot,
  blockX,
  lineY,
  scale,
  draftText,
}: {
  span: ReconstructedSpan
  slot: {
    left: number
    right: number
    align: 'left' | 'right' | 'center'
  }
  blockX: number
  lineY: number
  scale: number
  draftText: string
}): CSSProperties {
  const spanBounds = measureReconstructedSpanInkBounds(span)
  const measuredWidth = measureSpanTextWidth(span, draftText || span.text || ' ')
  const slotWidth = Math.max(slot.right - slot.left, span.width, 1)
  const targetWidth = Math.min(Math.max(measuredWidth + span.fontSize * 0.45, span.width + 2), slotWidth)
  const spanTop = spanBounds ? spanBounds.top : span.y
  const spanBottom = spanBounds ? spanBounds.bottom : span.y + span.height
  const fieldHeightPt = Math.max(spanBottom - spanTop + 1.4, span.fontSize * 0.92)
  const fieldHeight = Math.max(ptToPx(fieldHeightPt) * scale, 14)
  const left =
    slot.align === 'right'
      ? slot.right - targetWidth
      : slot.align === 'center'
        ? slot.left + (slotWidth - targetWidth) / 2
        : slot.left
  const spanBackgroundColor = resolveSafeReconstructedBackgroundColor(
    span.backgroundColor,
    span.color,
  )
  const textColor = resolveSafeReconstructedTextColor(span.color, span.backgroundColor)
  const accentBorder = withAlpha(textColor, 0.42)
  const accentShadow = withAlpha(textColor, 0.16)

  return {
    position: 'absolute',
    left: `${ptToPx(left - blockX) * scale}px`,
    top: `${ptToPx(spanTop - lineY - 0.7) * scale}px`,
    width: `${Math.max(ptToPx(targetWidth) * scale, 28)}px`,
    height: `${fieldHeight}px`,
    boxSizing: 'border-box',
    padding: '0 3px',
    fontSize: ptToPx(span.fontSize) * scale,
    fontWeight: span.isBold ? 700 : 400,
    fontStyle: span.isItalic ? 'italic' : 'normal',
    lineHeight: `${Math.max(fieldHeight - 2, 12)}px`,
    color: textColor,
    textShadow: isLightColor(textColor) ? '0 0 1px rgba(15, 23, 42, 0.55)' : 'none',
    backgroundColor: withAlpha(spanBackgroundColor, 0.995),
    border: `1px solid ${accentBorder}`,
    borderRadius: 4,
    boxShadow: `0 6px 16px ${accentShadow}`,
    fontFamily: resolveBrowserFontFamily(span.fontName),
    textAlign: slot.align,
    zIndex: 3,
    outline: 'none',
  }
}

function resolvePreviewSpanMaskStyle({
  currentSpan,
  baselineSpan,
  lineY,
  blockX,
  scale,
}: {
  currentSpan: ReconstructedSpan
  baselineSpan?: ReconstructedSpan
  lineY: number
  blockX: number
  scale: number
}) {
  const spanBounds = measureReconstructedSpanInkBounds(currentSpan, baselineSpan)

  if (!spanBounds) {
    return {
      display: 'none',
    } as const
  }

  const paddingX = 1.2
  const paddingTop = 0.55
  const paddingBottom = 1.55
  const maskBackgroundColor = resolveSafeReconstructedBackgroundColor(
    currentSpan.backgroundColor ?? baselineSpan?.backgroundColor,
    currentSpan.color ?? baselineSpan?.color,
  )

  return {
    left: `${ptToPx(spanBounds.x - blockX - paddingX) * scale}px`,
    top: `${ptToPx(spanBounds.top - lineY - paddingTop) * scale}px`,
    width: `${Math.max(ptToPx(spanBounds.right - spanBounds.x + paddingX * 2) * scale, 1)}px`,
    height: `${Math.max(ptToPx(spanBounds.bottom - spanBounds.top + paddingTop + paddingBottom) * scale, 1)}px`,
    borderRadius: '2px',
    backgroundColor: withAlpha(maskBackgroundColor, 0.985),
    zIndex: 0,
  } as const
}

function resolveLayoutRealFontOption(fontName: string): LayoutRealFontOption {
  const normalizedName = fontName.toLowerCase()

  if (/times|garamond|serif/.test(normalizedName)) {
    return 'serif'
  }

  if (/courier|mono|code/.test(normalizedName)) {
    return 'mono'
  }

  return 'sans'
}

function reflowReconstructedLine(
  line: ReconstructedPage['blocks'][number]['lines'][number],
  options: {
    targetSpanId?: string
    maxRight?: number
    preserveWordBoundary?: boolean
  } = {},
) {
  const nextLine = buildReflowedLine(line, {
    targetSpanId: options.targetSpanId,
  })
  const trackedSpanRange =
    options.targetSpanId ? resolveTrackedSpanRange(line, options.targetSpanId) : null

  if (
    !options.targetSpanId ||
    (!isFiniteNumber(options.maxRight) && !isFiniteNumber(trackedSpanRange?.maxRight))
  ) {
    return nextLine
  }

  return constrainLineToRightEdge(nextLine, {
    ...options,
    maxRight: resolveSmallestFiniteNumber(options.maxRight, trackedSpanRange?.maxRight),
    trackedSpanIds: trackedSpanRange?.spanIds,
  })
}

function buildReflowedLine(
  line: ReconstructedPage['blocks'][number]['lines'][number],
  options: {
    targetSpanId?: string
  } = {},
) {
  const orderedSpans = [...line.spans].sort((left, right) => left.x - right.x)

  if (orderedSpans.length === 0) {
    return line
  }

  let nextCursorX = orderedSpans[0].x
  let previousOriginalRight = orderedSpans[0].x + orderedSpans[0].width

  const nextSpans = orderedSpans.map((span, spanIndex) => {
    const measuredBox =
      !options.targetSpanId || span.id === options.targetSpanId
        ? measureSpanBoundingBox(span)
        : {
            width: span.width,
            height: span.height,
          }
    const gapBefore =
      spanIndex === 0 ? 0 : Math.max(span.x - previousOriginalRight, 0)
    const previousSpan = orderedSpans[spanIndex - 1]
    const shouldPreserveAnchor =
      spanIndex > 0 &&
      Boolean(previousSpan) &&
      gapBefore > resolveReflowLinkGap(previousSpan, span)
    const nextX =
      spanIndex === 0
        ? span.x
        : shouldPreserveAnchor
          ? span.x
          : nextCursorX + gapBefore
    const nextSpan = {
      ...span,
      x: nextX,
      width: measuredBox.width,
      height: measuredBox.height,
    }

    nextCursorX = nextSpan.x + nextSpan.width
    previousOriginalRight = span.x + span.width

    return nextSpan
  })

  return {
    ...line,
    spans: nextSpans,
    lineHeight: Math.max(...nextSpans.map((span) => Math.max(span.height, span.fontSize))),
  }
}

function constrainLineToRightEdge(
  line: ReconstructedPage['blocks'][number]['lines'][number],
  options: {
    targetSpanId?: string
    maxRight?: number
    preserveWordBoundary?: boolean
    trackedSpanIds?: string[]
  },
) {
  const {
    targetSpanId,
    maxRight,
    preserveWordBoundary = true,
    trackedSpanIds,
  } = options

  if (!targetSpanId || !isFiniteNumber(maxRight)) {
    return line
  }

  let nextLine = line

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const currentRight = resolveLineRightEdge(nextLine, trackedSpanIds)

    if (currentRight <= maxRight + 4) {
      return nextLine
    }

    const targetSpanIndex = nextLine.spans.findIndex((span) => span.id === targetSpanId)

    if (targetSpanIndex < 0) {
      return nextLine
    }

    const targetSpan = nextLine.spans[targetSpanIndex]
    const overflow = currentRight - maxRight
    const nextText = fitSpanTextToWidth({
      span: targetSpan,
      maxWidth: Math.max(targetSpan.width - overflow - 0.05, targetSpan.fontSize * 0.5),
      preserveWordBoundary,
    })

    if (nextText === targetSpan.text) {
      return nextLine
    }

    nextLine = buildReflowedLine(
      {
        ...nextLine,
        spans: nextLine.spans.map((span, spanIndex) =>
          spanIndex === targetSpanIndex ? { ...span, text: nextText } : span,
        ),
      },
      {
        targetSpanId,
      },
    )
  }

  return nextLine
}

function fitSpanTextToWidth({
  span,
  maxWidth,
  preserveWordBoundary,
}: {
  span: ReconstructedSpan
  maxWidth: number
  preserveWordBoundary: boolean
}) {
  const normalizedText = span.text.replace(/\s+/g, ' ').trim()

  if (!normalizedText) {
    return ''
  }

  if (measureSpanTextWidth(span, normalizedText) <= maxWidth) {
    return normalizedText
  }

  let low = 1
  let high = normalizedText.length
  let bestLength = 0

  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const candidateText = normalizedText.slice(0, middle).trimEnd()

    if (candidateText && measureSpanTextWidth(span, candidateText) <= maxWidth) {
      bestLength = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }

  let fittedText = normalizedText.slice(0, bestLength).trimEnd()

  if (!fittedText) {
    return normalizedText.slice(0, 1)
  }

  if (preserveWordBoundary) {
    const boundaryIndex = findLastWordBoundary(fittedText)

    if (boundaryIndex > Math.max(Math.floor(fittedText.length * 0.55), 1)) {
      const boundaryText = fittedText.slice(0, boundaryIndex).trimEnd()

      if (boundaryText && measureSpanTextWidth(span, boundaryText) <= maxWidth) {
        fittedText = boundaryText
      }
    }
  }

  return fittedText
}

function findLastWordBoundary(value: string) {
  for (let index = value.length - 1; index >= 1; index -= 1) {
    if (/\s|-|\/|,|;|:/.test(value[index])) {
      return index
    }
  }

  return -1
}

function resolveLineRightEdge(
  line: ReconstructedPage['blocks'][number]['lines'][number],
  trackedSpanIds?: string[],
) {
  const trackedSpanIdSet = trackedSpanIds ? new Set(trackedSpanIds) : null
  const relevantSpans = trackedSpanIdSet
    ? line.spans.filter((span) => trackedSpanIdSet.has(span.id))
    : line.spans

  if (relevantSpans.length === 0) {
    return 0
  }

  return Math.max(...relevantSpans.map((span) => span.x + span.width))
}

function resolveTrackedSpanRange(
  line: ReconstructedPage['blocks'][number]['lines'][number],
  targetSpanId: string,
) {
  const orderedSpans = [...line.spans].sort((left, right) => left.x - right.x)
  const targetSpanIndex = orderedSpans.findIndex((span) => span.id === targetSpanId)

  if (targetSpanIndex < 0) {
    return null
  }

  let lastTrackedIndex = targetSpanIndex

  for (let spanIndex = targetSpanIndex; spanIndex < orderedSpans.length - 1; spanIndex += 1) {
    const currentSpan = orderedSpans[spanIndex]
    const nextSpan = orderedSpans[spanIndex + 1]
    const gap = Math.max(nextSpan.x - (currentSpan.x + currentSpan.width), 0)

    if (gap > resolveReflowLinkGap(currentSpan, nextSpan)) {
      break
    }

    lastTrackedIndex = spanIndex + 1
  }

  const nextAnchoredSpan = orderedSpans[lastTrackedIndex + 1]

  return {
    spanIds: orderedSpans.slice(targetSpanIndex, lastTrackedIndex + 1).map((span) => span.id),
    maxRight: nextAnchoredSpan ? nextAnchoredSpan.x - 1 : undefined,
  }
}

function resolveReflowLinkGap(left: ReconstructedSpan, right: ReconstructedSpan) {
  return Math.max(left.fontSize, right.fontSize) * REFLOW_LINK_GAP_FACTOR
}

function resolveSmallestFiniteNumber(...values: Array<number | undefined>) {
  const finiteValues = values.filter((value): value is number => isFiniteNumber(value))

  if (finiteValues.length === 0) {
    return undefined
  }

  return Math.min(...finiteValues)
}

function isFiniteNumber(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function withAlpha(colorValue: string, alpha: number) {
  const normalizedColor = normalizeHexColor(colorValue)

  if (!normalizedColor) {
    return `rgba(15, 23, 42, ${alpha})`
  }

  const red = Number.parseInt(normalizedColor.slice(1, 3), 16)
  const green = Number.parseInt(normalizedColor.slice(3, 5), 16)
  const blue = Number.parseInt(normalizedColor.slice(5, 7), 16)

  return `rgba(${red}, ${green}, ${blue}, ${alpha})`
}

function isLightColor(colorValue: string) {
  const normalizedColor = normalizeHexColor(colorValue)

  if (!normalizedColor) {
    return false
  }

  const red = Number.parseInt(normalizedColor.slice(1, 3), 16)
  const green = Number.parseInt(normalizedColor.slice(3, 5), 16)
  const blue = Number.parseInt(normalizedColor.slice(5, 7), 16)
  const luminance = (red * 299 + green * 587 + blue * 114) / 1000

  return luminance >= 210
}

function normalizeHexColor(colorValue: string) {
  const normalizedValue = colorValue.trim()

  if (/^#[0-9a-f]{6}$/i.test(normalizedValue)) {
    return normalizedValue
  }

  return null
}

function recomputeBlockBounds(block: ReconstructedPage['blocks'][number]) {
  const allSpans = block.lines.flatMap((line) => line.spans)

  if (allSpans.length === 0) {
    return block
  }

  const x = Math.min(...allSpans.map((span) => span.x))
  const y = Math.min(...block.lines.map((line) => line.y))
  const right = Math.max(...allSpans.map((span) => span.x + span.width))
  const bottom = Math.max(...block.lines.map((line) => line.y + line.lineHeight))

  return {
    ...block,
    x,
    y,
    width: Math.max(right - x, 1),
    height: Math.max(bottom - y, 1),
  }
}

function measureSpanBoundingBox(span: ReconstructedSpan) {
  const fallbackWidth = Math.max(span.width, Math.max(span.text.length, 1) * span.fontSize * 0.42)
  const fallbackHeight = Math.max(span.height, span.fontSize * 1.08)
  const measurementContext = getSharedMeasureContext()
  const measuredWidth = measureSpanTextWidth(span, span.text || ' ')

  if (!measurementContext) {
    return {
      width: Math.max(measuredWidth, fallbackWidth),
      height: fallbackHeight,
    }
  }

  measurementContext.font = [
    span.isItalic ? 'italic' : 'normal',
    span.isBold ? '700' : '400',
    `${ptToPx(Math.max(span.fontSize, 6))}px`,
    resolveBrowserFontFamily(span.fontName),
  ].join(' ')

  const metrics = measurementContext.measureText(span.text || ' ')
  const measuredWidthPx = Math.max(metrics.width, ptToPx(1))
  const measuredHeightPx = Math.max(
    (metrics.actualBoundingBoxAscent ?? ptToPx(span.fontSize) * 0.8) +
      (metrics.actualBoundingBoxDescent ?? ptToPx(span.fontSize) * 0.24),
    ptToPx(span.fontSize),
  )

  return {
    width: Math.max(measuredWidth, Math.max(pxToPt(measuredWidthPx), 1)),
    height: Math.max(pxToPt(measuredHeightPx), Math.max(span.fontSize, 1)),
  }
}

function measureSpanTextWidth(span: ReconstructedSpan, text: string) {
  const measurementContext = getSharedMeasureContext()
  const fallbackWidth = Math.max(text.length, 1) * span.fontSize * 0.42

  if (!measurementContext) {
    return Math.max(fallbackWidth, 1)
  }

  measurementContext.font = [
    span.isItalic ? 'italic' : 'normal',
    span.isBold ? '700' : '400',
    `${ptToPx(Math.max(span.fontSize, 6))}px`,
    resolveBrowserFontFamily(span.fontName),
  ].join(' ')

  const metrics = measurementContext.measureText(text || ' ')
  return Math.max(pxToPt(Math.max(metrics.width, ptToPx(1))), 1)
}

function getSharedMeasureContext() {
  if (sharedMeasureContext !== undefined) {
    return sharedMeasureContext
  }

  if (typeof document === 'undefined') {
    sharedMeasureContext = null
    return sharedMeasureContext
  }

  const canvas = document.createElement('canvas')
  sharedMeasureContext = canvas.getContext('2d')
  return sharedMeasureContext
}
