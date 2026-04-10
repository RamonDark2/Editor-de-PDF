import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
 
import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Bold,
  ChevronDown,
  ChevronUp,
  Download,
  Italic,
  LoaderCircle,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Underline,
} from 'lucide-react'
import {
  Document as PdfDocument,
  Page as PdfPage,
  StyleSheet as PdfStyleSheet,
  Text as PdfText,
  View as PdfView,
  pdf as renderPdf,
} from '@react-pdf/renderer'
import { pdfjs } from 'react-pdf'
 
import { cn } from '../lib/cn'
import type {
  FormOption,
  PdfEditorDraft,
  ProcessDocumentItem,
  ProcessDocumentSection,
} from '../types/editor'
import { PdfReconstructedEditor } from './PdfReconstructedEditor'
import {
  buildReconstructedPagesSummary,
  cloneReconstructedPages,
  exportReconstructedPagesToPdf,
  parseSerializedReconstructedSections,
  ptToPx,
  refreshReconstructedPagesVisualStyles,
  reconstructPdfForEditing,
  serializeReconstructedPagesToSections,
  type ReconstructionProgress,
  type ReconstructedPage,
} from './pdfReconstructEditor'
 
pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString()
 
const RICH_BLOCK_SECTION_PREFIX = '__DOCFLOW_RICH_BLOCK__:'
 
const blockVariantOptions: FormOption[] = [
  { value: 'heading', label: 'Título', description: 'Bloco de destaque principal.' },
  { value: 'subheading', label: 'Subtítulo', description: 'Intertítulo ou chamada secundária.' },
  { value: 'body', label: 'Corpo', description: 'Parágrafo normal do documento.' },
  { value: 'note', label: 'Nota', description: 'Observação menor ou rodapé textual.' },
]
 
const blockFontFamilyOptions: FormOption[] = [
  { value: 'sans', label: 'Sans', description: 'Leitura limpa e institucional.' },
  { value: 'serif', label: 'Serif', description: 'Tom mais formal, parecido com ofício.' },
  { value: 'mono', label: 'Mono', description: 'Espaçamento fixo para trechos técnicos.' },
]
 
const fontSizeOptions: FormOption[] = [
  { value: '10', label: '10' },
  { value: '11', label: '11' },
  { value: '12', label: '12' },
  { value: '14', label: '14' },
  { value: '16', label: '16' },
  { value: '18', label: '18' },
  { value: '22', label: '22' },
]
 
type RichBlockVariant = 'heading' | 'subheading' | 'body' | 'note'
type RichBlockAlignment = 'left' | 'center' | 'right' | 'justify'
type RichBlockFontFamily = 'sans' | 'serif' | 'mono'

type RichPdfBlockLayout = {
  pageWidth: number
  pageHeight: number
  x: number
  y: number
  width: number
  height: number
  topGap: number
  minHeight: number
}

type RichPdfBlock = {
  id: string
  text: string
  variant: RichBlockVariant
  align: RichBlockAlignment
  fontFamily: RichBlockFontFamily
  fontSize: number
  lineHeight: number
  color: string
  pageNumber: number
  layout: RichPdfBlockLayout | null
  bold: boolean
  italic: boolean
  underline: boolean
}

type PdfTextContentItem = {
  height: number
  fontName?: string
  str: string
  transform: number[]
  width: number
}
 
interface StandalonePdfEditorProps {
  document: ProcessDocumentItem | null
  isSubmitting?: boolean
  errorMessage?: string | null
  onReset: () => void
  onConfirm: (payload: PdfEditorDraft) => Promise<void> | void
}

export function StandalonePdfEditor({
  document,
  isSubmitting = false,
  errorMessage = null,
  onReset,
  onConfirm,
}: StandalonePdfEditorProps) {
  const blockTextareaRefs = useRef<Record<string, HTMLTextAreaElement | null>>({})
  const [title, setTitle] = useState('')
  const [blocks, setBlocks] = useState<RichPdfBlock[]>([])
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null)
  const [initializationError, setInitializationError] = useState<string | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [isLoadingContent, setIsLoadingContent] = useState(false)
  const [isExporting, setIsExporting] = useState(false)
  const [editorMode, setEditorMode] = useState<'reconstructed' | 'blocks'>('reconstructed')
  const [reconstructedPages, setReconstructedPages] = useState<ReconstructedPage[]>([])
  const [baselineReconstructedPages, setBaselineReconstructedPages] = useState<ReconstructedPage[]>([])
  const [originalPdfBytes, setOriginalPdfBytes] = useState<Uint8Array | null>(null)
  const [contentSourceLabel, setContentSourceLabel] = useState<
    | 'editor-state'
    | 'pdf-text'
    | 'reconstructed-state'
    | 'reconstructed-pdf'
    | 'reconstructed-ocr'
    | 'blank'
  >('blank')
 
  const selectedBlock = useMemo(
    () => blocks.find((b) => b.id === selectedBlockId) ?? null,
    [blocks, selectedBlockId],
  )
  const previewPageGroups = useMemo(() => groupBlocksByPageNumber(blocks), [blocks])
 
  const hasSignedSignature = document?.signature?.status === 'signed'
  const usesImportedBlockFormatting = contentSourceLabel !== 'blank'

  useLayoutEffect(() => {
    if (editorMode !== 'blocks') {
      return
    }

    for (const block of blocks) {
      const textarea = blockTextareaRefs.current[block.id]
      if (!textarea) {
        continue
      }

      textarea.style.height = 'auto'
      textarea.style.height = `${Math.max(textarea.scrollHeight, 32)}px`
    }
  }, [blocks, editorMode])
 
  useEffect(() => {
    if (!document) return
 
    const currentDocument = document
    let cancelled = false
 
    async function initializeEditor() {
      setTitle(currentDocument.title)
      setBlocks([])
      setSelectedBlockId(null)
      setReconstructedPages([])
      setBaselineReconstructedPages([])
      setOriginalPdfBytes(null)
      setEditorMode('reconstructed')
      setInitializationError(null)
      setValidationError(null)
      setStatusMessage(null)
      setIsLoadingContent(true)
      const serializedReconstructedPages = parseSerializedReconstructedSections(
        currentDocument.sections,
      )
      const richEditorBlocks = parseSerializedRichEditorSections(currentDocument.sections)
 
      try {
        const previewUrl = currentDocument.attachment?.previewUrl
        const canLoadPdfBytes = Boolean(
          previewUrl && currentDocument.attachment?.previewKind === 'pdf',
        )
        const loadedPdfBytes = canLoadPdfBytes
          ? await resolvePdfBytesFromPreviewUrl(previewUrl!)
          : null
        const preservedPdfBytes = loadedPdfBytes ? loadedPdfBytes.slice() : null
 
        if (richEditorBlocks.length > 0) setBlocks(richEditorBlocks)
 
        if (serializedReconstructedPages.length > 0) {
          let mergedReconstructedPages = serializedReconstructedPages

          if (loadedPdfBytes) {
            setStatusMessage('Atualizando cores e fundos do PDF salvo...')
            const pdfDocument = await pdfjs.getDocument({ data: loadedPdfBytes.slice() }).promise
            const refreshedVisualPages = await reconstructPdfForEditing(pdfDocument, {
              onProgress: (progress) => {
                if (!cancelled) setStatusMessage(buildReconstructionStatusMessage(progress))
              },
            })

            if (cancelled) return

            mergedReconstructedPages = refreshReconstructedPagesVisualStyles(
              serializedReconstructedPages,
              refreshedVisualPages,
            )
          }

          if (cancelled) return
          setOriginalPdfBytes(preservedPdfBytes)
          setReconstructedPages(cloneReconstructedPages(mergedReconstructedPages))
          setBaselineReconstructedPages(cloneReconstructedPages(mergedReconstructedPages))
          setBlocks(convertReconstructedPagesToRichBlocks(mergedReconstructedPages))
          setEditorMode('reconstructed')
          setContentSourceLabel('reconstructed-state')
          setStatusMessage('Layout salvo recarregado com estilos visuais atualizados.')
          return
        }
 
        if (!loadedPdfBytes) {
          if (cancelled) return
          setBlocks(richEditorBlocks.length > 0 ? richEditorBlocks : [createEmptyRichBlock()])
          setEditorMode('blocks')
          setContentSourceLabel('blank')
          setInitializationError(
            'Este documento não possui um PDF real vinculado para importar. Você ainda pode montar um novo PDF do zero.',
          )
          return
        }
 
        setStatusMessage('Lendo as camadas do PDF para montar o editor...')
        const pdfDocument = await pdfjs.getDocument({ data: loadedPdfBytes.slice() }).promise
        const nextReconstructedPages = await reconstructPdfForEditing(pdfDocument, {
          onProgress: (progress) => {
            if (!cancelled) setStatusMessage(buildReconstructionStatusMessage(progress))
          },
        })
        const reconstructedBlockCount = nextReconstructedPages.reduce(
          (total, page) => total + page.blocks.length,
          0,
        )
        const ocrPageCount = countReconstructedOcrPages(nextReconstructedPages)
        const emptyPageCount = countReconstructedEmptyPages(nextReconstructedPages)
        const extractedBlocks =
          reconstructedBlockCount > 0
            ? convertReconstructedPagesToRichBlocks(nextReconstructedPages)
            : await extractRichBlocksFromPdfBytes(loadedPdfBytes.slice())
 
        if (cancelled) return
 
        setOriginalPdfBytes(preservedPdfBytes)
        setReconstructedPages(nextReconstructedPages)
        setBaselineReconstructedPages(cloneReconstructedPages(nextReconstructedPages))
        setBlocks(
          extractedBlocks.length > 0
            ? extractedBlocks
            : richEditorBlocks.length > 0
              ? richEditorBlocks
              : [createEmptyRichBlock()],
        )
        setEditorMode(reconstructedBlockCount > 0 ? 'reconstructed' : 'blocks')
        setContentSourceLabel(
          reconstructedBlockCount > 0
            ? resolveReconstructedContentSourceLabel(nextReconstructedPages)
            : 'pdf-text',
        )
 
        if (reconstructedBlockCount > 0) {
          setStatusMessage(
            ocrPageCount > 0
              ? `Layout reconstruído com OCR em ${ocrPageCount} página(s). Revise o alinhamento antes de salvar.`
              : 'Layout do PDF reconstruído e pronto para ajustes.',
          )
        } else if (extractedBlocks.length > 0) {
          setStatusMessage('Texto importado no modo em blocos — layout não ficou editável.')
        }
 
        if (reconstructedBlockCount === 0 && extractedBlocks.length === 0) {
          setInitializationError(
            'Não encontramos texto editável nas páginas do PDF. Isso costuma acontecer com PDFs escaneados. Você ainda pode usar o modo em blocos para reconstruir o conteúdo manualmente.',
          )
        } else if (emptyPageCount > 0) {
          setInitializationError(
            ocrPageCount > 0
              ? `${emptyPageCount} página(s) continuaram sem texto editável mesmo após OCR.`
              : `${emptyPageCount} página(s) não trouxeram texto editável na leitura do PDF.`,
          )
        }
      } catch (error) {
        if (cancelled) return
        const fallbackReconstructedPages =
          serializedReconstructedPages.length > 0
            ? cloneReconstructedPages(serializedReconstructedPages)
            : []
        const fallbackBlocks =
          fallbackReconstructedPages.length > 0
            ? convertReconstructedPagesToRichBlocks(fallbackReconstructedPages)
            : richEditorBlocks.length > 0
              ? richEditorBlocks
              : [createEmptyRichBlock()]

        setReconstructedPages(fallbackReconstructedPages)
        setBaselineReconstructedPages(cloneReconstructedPages(fallbackReconstructedPages))
        setBlocks(fallbackBlocks)
        setContentSourceLabel(
          fallbackReconstructedPages.length > 0
            ? 'reconstructed-state'
            : richEditorBlocks.length > 0
              ? 'editor-state'
              : 'blank',
        )
        setStatusMessage(null)
        setInitializationError(
          error instanceof Error
            ? error.message
            : 'Não foi possível importar o conteúdo do PDF para o editor.',
        )
      } finally {
        if (!cancelled) setIsLoadingContent(false)
      }
    }
 
    void initializeEditor()
    return () => { cancelled = true }
  }, [document])
 
  function updateBlock(blockId: string, patch: Partial<RichPdfBlock>) {
    setBlocks((current) =>
      current.map((block) => (block.id === blockId ? { ...block, ...patch } : block)),
    )
    setValidationError(null)
    setStatusMessage(null)
  }
 
  function updateSelectedBlock(patch: Partial<RichPdfBlock>) {
    if (!selectedBlockId) return
    updateBlock(selectedBlockId, patch)
  }
 
  function addBlock() {
    const newBlock = createEmptyRichBlock()
    setBlocks((current) => [...current, newBlock])
    setSelectedBlockId(newBlock.id)
    setValidationError(null)
    setStatusMessage(null)
  }
 
  function removeBlock(blockId: string) {
    setBlocks((current) =>
      current.length <= 1 ? current : current.filter((block) => block.id !== blockId),
    )
    if (selectedBlockId === blockId) setSelectedBlockId(null)
    setValidationError(null)
    setStatusMessage(null)
  }
 
  function moveBlock(blockId: string, direction: -1 | 1) {
    setBlocks((current) => {
      const index = current.findIndex((block) => block.id === blockId)
      if (index < 0) return current
      const next = index + direction
      if (next < 0 || next >= current.length) return current
      const updated = [...current]
      const [moved] = updated.splice(index, 1)
      updated.splice(next, 0, moved)
      return updated
    })
  }
 
  async function handleReloadFromPdf() {
    if (!document?.attachment?.previewUrl || document.attachment.previewKind !== 'pdf') {
      setInitializationError('O documento atual não tem um PDF válido para nova importação.')
      return
    }
 
    setInitializationError(null)
    setValidationError(null)
    setStatusMessage(null)
    setIsLoadingContent(true)
 
    try {
      const pdfBytes = await resolvePdfBytesFromPreviewUrl(document.attachment.previewUrl)
      const preservedPdfBytes = pdfBytes.slice()
      setStatusMessage('Lendo as camadas do PDF para reconstruir o layout...')
      const pdfDocument = await pdfjs.getDocument({ data: pdfBytes.slice() }).promise
      const nextReconstructedPages = await reconstructPdfForEditing(pdfDocument, {
        onProgress: (progress) => {
          setStatusMessage(buildReconstructionStatusMessage(progress))
        },
      })
      const reconstructedBlockCount = nextReconstructedPages.reduce(
        (total, page) => total + page.blocks.length,
        0,
      )
      const ocrPageCount = countReconstructedOcrPages(nextReconstructedPages)
      const emptyPageCount = countReconstructedEmptyPages(nextReconstructedPages)
      const extractedBlocks =
        reconstructedBlockCount > 0
          ? convertReconstructedPagesToRichBlocks(nextReconstructedPages)
          : await extractRichBlocksFromPdfBytes(pdfBytes.slice())

      setOriginalPdfBytes(preservedPdfBytes)
      setReconstructedPages(nextReconstructedPages)
      setBaselineReconstructedPages(cloneReconstructedPages(nextReconstructedPages))
      setBlocks(extractedBlocks.length > 0 ? extractedBlocks : [createEmptyRichBlock()])
      setEditorMode(reconstructedBlockCount > 0 ? 'reconstructed' : 'blocks')
      setContentSourceLabel(
        reconstructedBlockCount > 0
          ? resolveReconstructedContentSourceLabel(nextReconstructedPages)
          : 'pdf-text',
      )
      setStatusMessage(
        reconstructedBlockCount > 0 && ocrPageCount > 0
          ? `Layout reconstruído novamente com OCR em ${ocrPageCount} página(s).`
          : reconstructedBlockCount > 0
            ? 'Layout do PDF reconstruído e substituiu o rascunho atual.'
            : extractedBlocks.length > 0
              ? 'Texto do PDF reimportado no modo em blocos.'
              : 'Páginas abertas, mas sem texto editável extraído.',
      )
      setInitializationError(
        emptyPageCount > 0
          ? ocrPageCount > 0
            ? `${emptyPageCount} página(s) continuaram sem texto editável mesmo após OCR.`
            : `${emptyPageCount} página(s) não trouxeram texto editável.`
          : null,
      )
    } catch (error) {
      setStatusMessage(null)
      setInitializationError(
        error instanceof Error
          ? error.message
          : 'Não foi possível reimportar o texto do PDF atual.',
      )
    } finally {
      setIsLoadingContent(false)
    }
  }
 
  async function handleExportDraft() {
    if (!document) return
 
    const preparedDraft =
      editorMode === 'reconstructed' && reconstructedPages.length > 0
        ? await prepareDraftPayloadFromReconstructedPages({
            document, pages: reconstructedPages, baselinePages: baselineReconstructedPages,
            originalPdfBytes, title, setValidationError,
          })
        : await prepareDraftPayload({ blocks, document, title, setValidationError })
 
    if (!preparedDraft) return
 
    setIsExporting(true)
    setStatusMessage(null)
 
    try {
      triggerDownload(preparedDraft.file)
      setStatusMessage('PDF exportado. Se estiver tudo certo, salve para substituir o arquivo do processo.')
    } catch (error) {
      setValidationError(
        error instanceof Error ? error.message : 'Não foi possível exportar o PDF gerado.',
      )
    } finally {
      setIsExporting(false)
    }
  }
 
  async function handleSubmit() {
    if (!document) return
 
    const preparedDraft =
      editorMode === 'reconstructed' && reconstructedPages.length > 0
        ? await prepareDraftPayloadFromReconstructedPages({
            document, pages: reconstructedPages, baselinePages: baselineReconstructedPages,
            originalPdfBytes, title, setValidationError,
          })
        : await prepareDraftPayload({ blocks, document, title, setValidationError })
 
    if (!preparedDraft) return
 
    setValidationError(null)
    setStatusMessage(null)
    await onConfirm(preparedDraft)
  }
 
  return (
    <section className="panel-surface flex min-h-[78vh] flex-col overflow-hidden rounded-[32px]">
      {document ? (
        <div className="flex flex-col flex-1 min-h-0">
 
          {/* ── Título + meta ── */}
          <div className="flex items-center justify-between gap-4 px-5 py-3 border-b border-slate-200 bg-slate-50/80 shrink-0">
            <div className="flex items-center gap-3 min-w-0">
              <div className="min-w-0">
                <p className="text-[0.62rem] font-bold uppercase tracking-[0.16em] text-slate-400 leading-none mb-1">
                  Substituição controlada do anexo
                </p>
                <h3 className="font-semibold text-slate-900 text-sm truncate">
                  {document.title}
                </h3>
              </div>
              <div className="hidden sm:flex items-center gap-2 shrink-0">
                <MetaPill label={resolveContentSourceLabel(contentSourceLabel)} />
                <MetaPill label={document.attachment?.name ?? 'PDF gerado no sistema'} muted />
              </div>
            </div>
 
            {hasSignedSignature && (
              <p className="hidden lg:block text-xs text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-1.5 shrink-0">
                Documento assinado — nova versão precisará de nova assinatura.
              </p>
            )}
          </div>
 
          {/* ── Ribbon ── */}
          <div className="flex flex-wrap items-center gap-x-1 gap-y-1 px-3 py-2 border-b border-slate-200 bg-white shrink-0">
 
            {/* Título do documento */}
            <div className="flex items-center gap-1.5 pr-3 border-r border-slate-200 mr-1">
              <TextField
                label=""
                value={title}
                onChange={setTitle}
                placeholder="Título do documento"
                className="!mb-0 w-52"
              />
            </div>
 
            {/* Modos */}
            <div className="flex items-center gap-1 pr-3 border-r border-slate-200 mr-1">
              <RibbonModeButton
                active={editorMode === 'reconstructed'}
                disabled={reconstructedPages.length === 0}
                onClick={() => setEditorMode('reconstructed')}
              >
                Layout real
              </RibbonModeButton>
              <RibbonModeButton
                active={editorMode === 'blocks'}
                onClick={() => {
                  if (reconstructedPages.length > 0)
                    setBlocks(convertReconstructedPagesToRichBlocks(reconstructedPages))
                  setEditorMode('blocks')
                }}
              >
                Blocos
              </RibbonModeButton>
            </div>
 
            {editorMode === 'blocks' && (
              <>
                {/* Hierarquia */}
                <div className="flex items-center gap-1 pr-3 border-r border-slate-200 mr-1">
                  <RibbonSelect
                    value={selectedBlock?.variant ?? 'body'}
                    disabled={!selectedBlock}
                    onChange={(v) => updateSelectedBlock({ variant: v as RichBlockVariant })}
                    options={blockVariantOptions}
                    width="w-28"
                  />
                </div>
 
                {/* Fonte + Tamanho */}
                <div className="flex items-center gap-1 pr-3 border-r border-slate-200 mr-1">
                  <RibbonSelect
                    value={selectedBlock?.fontFamily ?? 'serif'}
                    disabled={!selectedBlock}
                    onChange={(v) => updateSelectedBlock({ fontFamily: v as RichBlockFontFamily })}
                    options={blockFontFamilyOptions}
                    width="w-20"
                  />
                  <RibbonSelect
                    value={String(selectedBlock?.fontSize ?? 12)}
                    disabled={!selectedBlock}
                    onChange={(v) => updateSelectedBlock({ fontSize: parseInt(v) || 12 })}
                    options={fontSizeOptions}
                    width="w-14"
                  />
                </div>
 
                {/* Estilo */}
                <div className="flex items-center gap-0.5 pr-3 border-r border-slate-200 mr-1">
                  <RibbonStyleButton
                    active={selectedBlock?.bold ?? false}
                    disabled={!selectedBlock}
                    title="Negrito"
                    onClick={() => updateSelectedBlock({ bold: !selectedBlock?.bold })}
                  >
                    <Bold className="h-3.5 w-3.5" />
                  </RibbonStyleButton>
                  <RibbonStyleButton
                    active={selectedBlock?.italic ?? false}
                    disabled={!selectedBlock}
                    title="Itálico"
                    onClick={() => updateSelectedBlock({ italic: !selectedBlock?.italic })}
                  >
                    <Italic className="h-3.5 w-3.5" />
                  </RibbonStyleButton>
                  <RibbonStyleButton
                    active={selectedBlock?.underline ?? false}
                    disabled={!selectedBlock}
                    title="Sublinhado"
                    onClick={() => updateSelectedBlock({ underline: !selectedBlock?.underline })}
                  >
                    <Underline className="h-3.5 w-3.5" />
                  </RibbonStyleButton>
                </div>
 
                {/* Alinhamento */}
                <div className="flex items-center gap-0.5 pr-3 border-r border-slate-200 mr-1">
                  {(
                    [
                      { align: 'left', icon: <AlignLeft className="h-3.5 w-3.5" />, title: 'Esquerda' },
                      { align: 'center', icon: <AlignCenter className="h-3.5 w-3.5" />, title: 'Centro' },
                      { align: 'right', icon: <AlignRight className="h-3.5 w-3.5" />, title: 'Direita' },
                      { align: 'justify', icon: <AlignJustify className="h-3.5 w-3.5" />, title: 'Justificado' },
                    ] as const
                  ).map(({ align, icon, title }) => (
                    <RibbonStyleButton
                      key={align}
                      active={selectedBlock?.align === align}
                      disabled={!selectedBlock}
                      title={title}
                      onClick={() => updateSelectedBlock({ align })}
                    >
                      {icon}
                    </RibbonStyleButton>
                  ))}
                </div>
 
                {/* Blocos */}
                <div className="flex items-center gap-1 pr-3 border-r border-slate-200 mr-1">
                  <button
                    type="button"
                    onClick={addBlock}
                    className="inline-flex items-center gap-1 h-7 rounded border border-slate-200 bg-white px-2 text-xs font-medium text-slate-600 hover:border-sky-300 hover:text-sky-700 transition"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Bloco
                  </button>
                  <button
                    type="button"
                    disabled={!selectedBlock || blocks.length <= 1}
                    onClick={() => selectedBlock && removeBlock(selectedBlock.id)}
                    className="inline-flex items-center gap-1 h-7 rounded border border-slate-200 bg-white px-2 text-xs font-medium text-rose-500 hover:border-rose-300 hover:bg-rose-50 disabled:opacity-40 disabled:cursor-not-allowed transition"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Excluir
                  </button>
                </div>
              </>
            )}
 
            {/* Reimportar + Exportar */}
            <div className="flex items-center gap-1 ml-auto">
              <button
                type="button"
                onClick={() => void handleReloadFromPdf()}
                disabled={isLoadingContent}
                title="Reimportar do PDF"
                className="inline-flex items-center gap-1.5 h-7 rounded border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-600 hover:border-sky-300 hover:text-sky-700 disabled:opacity-50 disabled:cursor-wait transition"
              >
                {isLoadingContent ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <RefreshCw className="h-3.5 w-3.5" />
                )}
                <span className="hidden sm:inline">Reimportar</span>
              </button>
 
              <button
                type="button"
                onClick={() => void handleExportDraft()}
                disabled={isExporting || isLoadingContent}
                title="Exportar PDF"
                className="inline-flex items-center gap-1.5 h-7 rounded border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-600 hover:border-sky-300 hover:text-sky-700 disabled:opacity-50 disabled:cursor-wait transition"
              >
                {isExporting ? (
                  <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                <span className="hidden sm:inline">Exportar</span>
              </button>
            </div>
          </div>
 
          {/* ── Área de edição ── */}
          <div className="flex-1 min-h-0 overflow-y-auto bg-[#e8e8e8]">
            {editorMode === 'reconstructed' ? (
              <div className="p-6 flex justify-center">
                <div className="w-full max-w-[780px]">
                  <PdfReconstructedEditor
                    pages={reconstructedPages}
                    onPagesChange={setReconstructedPages}
                    baselinePages={baselineReconstructedPages}
                    pdfBytes={originalPdfBytes}
                    isLoading={isLoadingContent}
                    errorMessage={
                      !isLoadingContent && reconstructedPages.length === 0
                        ? 'Não conseguimos reconstruir o layout deste PDF para edição visual.'
                        : null
                    }
                  />
                </div>
              </div>
            ) : (
              <div className="p-6 flex justify-center">
                {isLoadingContent ? (
                  <div className="flex items-center justify-center min-h-[400px] w-full max-w-[780px]">
                    <div className="text-center">
                      <LoaderCircle className="mx-auto h-6 w-6 animate-spin text-sky-600" />
                      <p className="mt-3 text-sm font-medium text-slate-700">
                        {statusMessage ?? 'Lendo o texto do PDF...'}
                      </p>
                    </div>
                  </div>
                ) : (
                  /* Folha A4 */
                  <div className="w-full max-w-[780px] space-y-6">
                    {previewPageGroups.map((pageGroup) => {
                      const previewScale = Math.min(
                        780 / Math.max(ptToPx(pageGroup.pageWidth), 1),
                        1,
                      )

                      return (
                        <div
                          key={`preview-page-${pageGroup.pageNumber}`}
                          className="overflow-hidden rounded-[18px] border border-slate-200 bg-white shadow-[0_2px_16px_rgba(0,0,0,0.18)]"
                        >
                          <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/70 px-5 py-2">
                            <span className="text-[0.68rem] font-bold uppercase tracking-[0.14em] text-slate-500">
                              Página {pageGroup.pageNumber}
                            </span>
                            <span className="text-[0.68rem] text-slate-400">
                              {Math.round(pageGroup.pageWidth)} x {Math.round(pageGroup.pageHeight)} pt
                            </span>
                          </div>

                          <div
                            className="mx-auto bg-white"
                            style={{
                              width: `${ptToPx(pageGroup.pageWidth) * previewScale}px`,
                              minHeight: `${ptToPx(pageGroup.pageHeight) * previewScale}px`,
                            }}
                          >
                            {!usesImportedBlockFormatting ? (
                              <div className="px-16 py-14">
                                <div className="border-b border-slate-200 pb-5 mb-7">
                                  <p className="text-[0.6rem] font-bold uppercase tracking-[0.18em] text-slate-300 mb-2">
                                    Documento editado no DocFlow
                                  </p>
                                  <input
                                    type="text"
                                    value={title}
                                    onChange={(e) => setTitle(e.target.value)}
                                    placeholder="Título do documento"
                                    className="w-full border-none outline-none bg-transparent font-display text-2xl font-semibold tracking-tight text-slate-900 placeholder:text-slate-300"
                                    style={{ fontFamily: 'Georgia, serif' }}
                                  />
                                </div>
                              </div>
                            ) : null}

                            <div
                              className={cn(
                                'pb-8',
                                pageGroup.blocks.some((block) => Boolean(block.layout))
                                  ? 'relative'
                                  : 'space-y-5',
                              )}
                              style={
                                pageGroup.blocks.some((block) => Boolean(block.layout))
                                  ? {
                                      height: `${ptToPx(pageGroup.pageHeight) * previewScale}px`,
                                    }
                                  : undefined
                              }
                            >
                              {pageGroup.blocks.map((block) => {
                                const blockIndex = blocks.findIndex(
                                  (candidate) => candidate.id === block.id,
                                )

                                return (
                                  <div
                                    key={block.id}
                                    onClick={() => setSelectedBlockId(block.id)}
                                    className={cn(
                                      'group relative rounded transition-colors cursor-text',
                                      selectedBlockId === block.id
                                        ? 'bg-sky-50 ring-1 ring-sky-200'
                                        : 'hover:bg-slate-50/80',
                                    )}
                                    style={resolvePreviewBlockContainerStyle(block, previewScale)}
                                  >
                                    <div className="absolute -left-8 top-1/2 -translate-y-1/2 flex flex-col gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
                                      <button
                                        type="button"
                                        onClick={(e) => { e.stopPropagation(); moveBlock(block.id, -1) }}
                                        disabled={blockIndex <= 0}
                                        className="h-6 w-6 flex items-center justify-center rounded border border-slate-200 bg-white text-slate-400 hover:text-slate-700 disabled:opacity-30"
                                      >
                                        <ChevronUp className="h-3 w-3" />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={(e) => { e.stopPropagation(); moveBlock(block.id, 1) }}
                                        disabled={blockIndex === blocks.length - 1}
                                        className="h-6 w-6 flex items-center justify-center rounded border border-slate-200 bg-white text-slate-400 hover:text-slate-700 disabled:opacity-30"
                                      >
                                        <ChevronDown className="h-3 w-3" />
                                      </button>
                                    </div>

                                    <textarea
                                      ref={(element) => {
                                        blockTextareaRefs.current[block.id] = element
                                      }}
                                      value={block.text}
                                      onChange={(e) => {
                                        updateBlock(block.id, { text: e.target.value })
                                        e.target.style.height = 'auto'
                                        e.target.style.height = e.target.scrollHeight + 'px'
                                      }}
                                      onFocus={() => setSelectedBlockId(block.id)}
                                      rows={1}
                                      placeholder="Digite o texto do bloco..."
                                      className={cn(
                                        'w-full bg-transparent border-none outline-none resize-none overflow-hidden px-1 py-0.5',
                                        resolvePreviewBlockClassName(block),
                                      )}
                                      style={resolvePreviewBlockStyle(block)}
                                    />
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
              </div>
            )}
          </div>
 
          {/* ── Barra de status + ações ── */}
          <div className="shrink-0 border-t border-slate-200 bg-white px-5 py-2.5 flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              {initializationError && (
                <p className="text-xs text-amber-700 truncate">{initializationError}</p>
              )}
              {validationError && (
                <p className="text-xs text-rose-600 font-semibold truncate">{validationError}</p>
              )}
              {errorMessage && (
                <p className="text-xs text-rose-600 font-semibold truncate">{errorMessage}</p>
              )}
              {statusMessage && !initializationError && !validationError && !errorMessage && (
                <p className="text-xs text-emerald-700 truncate">{statusMessage}</p>
              )}
              {!initializationError && !validationError && !errorMessage && !statusMessage && (
                <p className="text-xs text-slate-400 truncate">
                  {editorMode === 'reconstructed'
                    ? `${reconstructedPages.length} página(s) reconstruída(s)`
                    : `${blocks.length} bloco(s) — ${resolveContentSourceLabel(contentSourceLabel)}`}
                </p>
              )}
            </div>
 
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={onReset}
                className="inline-flex items-center h-8 rounded border border-slate-300 bg-white px-3 text-sm font-medium text-slate-600 hover:bg-slate-50 transition"
              >
                Trocar PDF
              </button>
              <button
                type="button"
                disabled={isSubmitting || isLoadingContent}
                onClick={() => void handleSubmit()}
                className="inline-flex items-center gap-1.5 h-8 rounded bg-slate-950 px-4 text-sm font-semibold text-white hover:bg-sky-700 disabled:opacity-60 disabled:cursor-wait transition"
              >
                {isSubmitting ? (
                  <>
                    <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
                    Substituindo...
                  </>
                ) : (
                  <>
                    <Save className="h-3.5 w-3.5" />
                    Salvar e substituir PDF
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </section>
  )
}
 
// ─── Componentes de ribbon ───────────────────────────────────────────────────
 
function TextField({
  label: _label,
  value,
  onChange,
  placeholder,
  className,
}: {
  label?: string
  value: string
  onChange: (value: string) => void
  placeholder?: string
  className?: string
}) {
  return (
    <input
      type="text"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={placeholder}
      className={cn(
        'h-10 rounded-xl border border-slate-200 bg-white px-3 text-sm font-semibold text-slate-800 outline-none transition focus:border-sky-300 focus:ring-2 focus:ring-sky-100',
        className,
      )}
    />
  )
}

function MetaPill({ label, muted = false }: { label: string; muted?: boolean }) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs max-w-[180px] truncate',
        muted
          ? 'border-slate-200 bg-white text-slate-500'
          : 'border-sky-200 bg-sky-50 text-sky-700',
      )}
    >
      {label}
    </span>
  )
}
 
function RibbonModeButton({
  active,
  disabled = false,
  onClick,
  children,
}: {
  active: boolean
  disabled?: boolean
  onClick: () => void
  children: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'h-7 rounded px-2.5 text-xs font-semibold transition border',
        active
          ? 'bg-sky-50 border-sky-300 text-sky-700'
          : 'bg-white border-slate-200 text-slate-600 hover:border-sky-300 hover:text-sky-700',
        disabled && 'opacity-40 cursor-not-allowed',
      )}
    >
      {children}
    </button>
  )
}
 
function RibbonSelect({
  value,
  disabled,
  onChange,
  options,
  width = 'w-24',
}: {
  value: string
  disabled: boolean
  onChange: (v: string) => void
  options: FormOption[]
  width?: string
}) {
  return (
    <select
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className={cn(
        'h-7 rounded border border-slate-200 bg-white px-1.5 text-xs text-slate-700 disabled:opacity-40 disabled:cursor-not-allowed focus:outline-none focus:ring-1 focus:ring-sky-300',
        width,
      )}
    >
      {options.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  )
}
 
function RibbonStyleButton({
  active,
  disabled,
  title,
  onClick,
  children,
}: {
  active: boolean
  disabled: boolean
  title: string
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'h-7 w-7 flex items-center justify-center rounded border transition',
        active
          ? 'bg-sky-50 border-sky-300 text-sky-700'
          : 'bg-white border-transparent text-slate-600 hover:border-slate-200 hover:bg-slate-50',
        disabled && 'opacity-40 cursor-not-allowed',
      )}
    >
      {children}
    </button>
  )
}
 
// ─── Helpers de preparação de draft ─────────────────────────────────────────
 
async function prepareDraftPayload({
  blocks, document, title, setValidationError,
}: {
  blocks: RichPdfBlock[]
  document: ProcessDocumentItem
  title: string
  setValidationError: (v: string | null) => void
}): Promise<PdfEditorDraft | null> {
  const normalizedTitle = title.trim()
  if (!normalizedTitle) {
    setValidationError('Informe o título do documento antes de gerar o novo PDF.')
    return null
  }
  const normalizedBlocks = blocks
    .map((b) => ({ ...b, text: b.text.trim() }))
    .filter((b) => b.text.length > 0)
  if (normalizedBlocks.length === 0) {
    setValidationError('Adicione pelo menos um bloco com texto antes de salvar.')
    return null
  }
  try {
    const fileName = createGeneratedPdfFileName(normalizedTitle, document.attachment?.name)
    const pdfBlob = await generateRichPdfBlob(normalizedTitle, normalizedBlocks)
    const nextFile = new File([pdfBlob], fileName, { type: 'application/pdf', lastModified: Date.now() })
    return {
      document, file: nextFile, title: normalizedTitle,
      summary: buildRichEditorSummary(normalizedTitle, normalizedBlocks),
      sections: serializeRichBlocksToSections(normalizedBlocks),
    }
  } catch (error) {
    setValidationError(error instanceof Error ? error.message : 'Não foi possível gerar o novo PDF.')
    return null
  }
}
 
async function prepareDraftPayloadFromReconstructedPages({
  document, pages, baselinePages, originalPdfBytes, title, setValidationError,
}: {
  document: ProcessDocumentItem
  pages: ReconstructedPage[]
  baselinePages: ReconstructedPage[]
  originalPdfBytes: Uint8Array | null
  title: string
  setValidationError: (v: string | null) => void
}): Promise<PdfEditorDraft | null> {
  const normalizedTitle = title.trim()
  if (!normalizedTitle) {
    setValidationError('Informe o título do documento antes de gerar o novo PDF.')
    return null
  }
  if (pages.length === 0) {
    setValidationError('Não há páginas reconstruídas suficientes para exportar.')
    return null
  }
  try {
    const fileName = createGeneratedPdfFileName(normalizedTitle, document.attachment?.name)
    const pdfBlob = await exportReconstructedPagesToPdf({ pages, title: normalizedTitle, originalPdfBytes, baselinePages })
    const nextFile = new File([pdfBlob], fileName, { type: 'application/pdf', lastModified: Date.now() })
    return {
      document, file: nextFile, title: normalizedTitle,
      summary: buildReconstructedPagesSummary(normalizedTitle, pages),
      sections: serializeReconstructedPagesToSections(pages),
    }
  } catch (error) {
    setValidationError(error instanceof Error ? error.message : 'Não foi possível gerar o PDF a partir do layout reconstruído.')
    return null
  }
}
 
// ─── Utilitários de bloco ────────────────────────────────────────────────────
 
function createEmptyRichBlock(): RichPdfBlock {
  return {
    id: `rich-block:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
    text: '',
    variant: 'body',
    align: 'left',
    fontFamily: 'serif',
    fontSize: 12,
    lineHeight: 1.6,
    color: '#1a1a1a',
    pageNumber: 1,
    layout: null,
    bold: false,
    italic: false,
    underline: false,
  }
}

function convertReconstructedPagesToRichBlocks(pages: ReconstructedPage[]): RichPdfBlock[] {
  return pages.flatMap((page) =>
    page.blocks.map((block, blockIndex) => {
      const representativeSpan = selectRepresentativeSpanFromBlock(block)
      const blockText = block.lines
        .map((line) => line.spans.map((span) => span.text).join(''))
        .join('\n').trim()
      const previousBlock = page.blocks[blockIndex - 1]
      const previousBottom = previousBlock ? previousBlock.y + previousBlock.height : 0

      return {
        id: `rich-from-page:${page.pageNumber}:${block.id}`,
        text: blockText,
        variant: inferRichBlockVariantFromSpan(representativeSpan),
        align: normalizeRichAlignment(block.align),
        fontFamily: inferRichFontFamilyFromSpan(representativeSpan),
        fontSize: Math.max(Math.round(representativeSpan?.fontSize ?? 12), 10),
        lineHeight: inferRichLineHeightFromBlock(block, representativeSpan?.fontSize ?? 12),
        color: normalizeColorValue(representativeSpan?.color),
        pageNumber: page.pageNumber,
        layout: {
          pageWidth: page.width,
          pageHeight: page.height,
          x: block.x,
          y: block.y,
          width: block.width,
          height: block.height,
          topGap: Math.max(block.y - previousBottom, blockIndex === 0 ? block.y : 0),
          minHeight: block.height,
        },
        bold: Boolean(representativeSpan?.isBold),
        italic: Boolean(representativeSpan?.isItalic),
        underline: false,
      } satisfies RichPdfBlock
    }),
  )
}

function resolvePreviewBlockClassName(block: RichPdfBlock) {
  const alignClass =
    block.align === 'center' ? 'text-center'
    : block.align === 'right' ? 'text-right'
    : block.align === 'justify' ? 'text-justify'
    : 'text-left'
  const fontClass =
    block.fontFamily === 'mono' ? 'font-mono'
    : block.fontFamily === 'sans' ? 'font-sans'
    : 'font-serif'
  const weightClass = block.bold ? 'font-bold' : 'font-normal'
  const italicClass = block.italic ? 'italic' : ''
  const underlineClass = block.underline ? 'underline underline-offset-4' : ''
  return cn(alignClass, fontClass, weightClass, italicClass, underlineClass)
}

function selectRepresentativeSpanFromBlock(block: ReconstructedPage['blocks'][number]) {
  const spans = block.lines.flatMap((line) => line.spans)

  if (spans.length === 0) {
    return undefined
  }

  const contentSpans = spans.filter((span) => /[\p{L}\p{N}]/u.test(span.text))
  const candidateSpans = contentSpans.length > 0 ? contentSpans : spans

  return candidateSpans.reduce((bestSpan, currentSpan) =>
    scoreReconstructedSpan(currentSpan) > scoreReconstructedSpan(bestSpan) ? currentSpan : bestSpan,
  )
}

function scoreReconstructedSpan(span: ReconstructedPage['blocks'][number]['lines'][number]['spans'][number]) {
  const normalizedTextLength = span.text.trim().length
  return normalizedTextLength * 100 + span.width + span.fontSize * 10
}

function resolvePreviewBlockStyle(block: RichPdfBlock) {
  return {
    color: normalizeColorValue(block.color),
    fontFamily: resolveBrowserBlockFontFamily(block.fontFamily),
    fontSize: `${block.fontSize}px`,
    lineHeight: String(block.lineHeight),
    minHeight: `${Math.max(block.fontSize * block.lineHeight, block.fontSize * 1.25)}px`,
  } as const
}

function resolvePreviewBlockContainerStyle(block: RichPdfBlock, pageScale: number) {
  const blockLayout = block.layout

  if (!blockLayout) {
    return {
      marginTop: `${Math.max(block.fontSize * 0.35, 6)}px`,
    } as const
  }

  return {
    position: 'absolute',
    top: `${ptToPx(blockLayout.y) * pageScale}px`,
    left: `${ptToPx(blockLayout.x) * pageScale}px`,
    width: `${ptToPx(blockLayout.width) * pageScale}px`,
    minHeight: `${ptToPx(blockLayout.height) * pageScale}px`,
    overflow: 'visible',
  } as const
}
 
// ─── Geração de PDF ──────────────────────────────────────────────────────────
 
async function generateRichPdfBlob(title: string, blocks: RichPdfBlock[]) {
  const pageGroups = groupBlocksByPageNumber(blocks)
  const documentNode = (
    <PdfDocument title={title} author="DocFlow" subject="Documento editado no DocFlow" creator="DocFlow" producer="DocFlow">
      {pageGroups.map((pageGroup) => (
        <PdfPage
          key={`page-${pageGroup.pageNumber}`}
          size={[pageGroup.pageWidth, pageGroup.pageHeight]}
          style={pdfStyles.page}
        >
          <PdfView style={pdfStyles.content}>
            {pageGroup.blocks.map((block) => (
              <PdfText key={block.id} style={resolvePdfBlockStyle(block)}>
                {block.text}
              </PdfText>
            ))}
          </PdfView>
        </PdfPage>
      ))}
    </PdfDocument>
  )
  return renderPdf(documentNode).toBlob()
}

function resolvePdfBlockStyle(block: RichPdfBlock) {
  const blockLayout = block.layout

  return {
    position: blockLayout ? 'absolute' : 'relative',
    fontFamily: resolvePdfFontFamily(block),
    fontSize: block.fontSize,
    lineHeight: block.lineHeight,
    top: blockLayout?.y,
    left: blockLayout?.x,
    marginTop: blockLayout ? 0 : Math.max(Math.round(block.fontSize * 0.35), 6),
    marginLeft: blockLayout ? 0 : undefined,
    width: blockLayout?.width,
    minHeight: blockLayout?.height ?? blockLayout?.minHeight,
    textAlign: block.align,
    color: normalizeColorValue(block.color),
    textDecoration: block.underline ? 'underline' : undefined,
  } as const
}
 
function resolvePdfFontFamily(block: RichPdfBlock) {
  if (block.fontFamily === 'mono') {
    if (block.bold && block.italic) return 'Courier-BoldOblique'
    if (block.bold) return 'Courier-Bold'
    if (block.italic) return 'Courier-Oblique'
    return 'Courier'
  }
  if (block.fontFamily === 'serif') {
    if (block.bold && block.italic) return 'Times-BoldItalic'
    if (block.bold) return 'Times-Bold'
    if (block.italic) return 'Times-Italic'
    return 'Times-Roman'
  }
  if (block.bold && block.italic) return 'Helvetica-BoldOblique'
  if (block.bold) return 'Helvetica-Bold'
  if (block.italic) return 'Helvetica-Oblique'
  return 'Helvetica'
}
 
const pdfStyles = PdfStyleSheet.create({
  page: {
    backgroundColor: '#ffffff',
    color: '#1a1a1a',
    fontFamily: 'Times-Roman',
    fontSize: 12,
    padding: 0,
  },
  content: {
    position: 'relative',
    width: '100%',
    height: '100%',
    padding: 0,
  },
})
 
// ─── Extração de texto do PDF ────────────────────────────────────────────────
 
async function extractRichBlocksFromPdfBytes(pdfBytes: Uint8Array): Promise<RichPdfBlock[]> {
  const pdfDocument = await pdfjs.getDocument({ data: pdfBytes.slice() }).promise
  const extractedLines: Array<{
    text: string
    fontSize: number
    pageNumber: number
    y: number
    x: number
    width: number
    pageWidth: number
    fontName: string
    bold: boolean
    italic: boolean
  }> = []
 
  for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber++) {
    const page = await pdfDocument.getPage(pageNumber)
    const viewport = page.getViewport({ scale: 1 })
    const textContent = await page.getTextContent()
    const lineItems = textContent.items
      .map(mapPdfTextContentItem)
      .filter((item): item is NonNullable<ReturnType<typeof mapPdfTextContentItem>> => item !== null)
    extractedLines.push(...groupPdfItemsIntoLines(lineItems, pageNumber, viewport.width))
  }
 
  return mergePdfLinesIntoParagraphs(extractedLines).map((paragraph, index) => ({
    id: `imported-rich-block:${index}`,
    ...paragraph,
    layout: null,
    underline: false,
  }))
}
 
function mapPdfTextContentItem(item: unknown) {
  if (!isPdfTextContentItem(item)) return null
  const text = item.str.replace(/\s+/g, ' ').trim()
  if (!text) return null
  const fontSize = Math.max(Math.abs(item.transform[0]) || Math.abs(item.transform[3]) || item.height || 0, 8)
  const fontName = item.fontName ?? ''
  const normalizedFontName = fontName.toLowerCase()
  return {
    text,
    x: item.transform[4],
    y: item.transform[5],
    width: Math.max(item.width, 1),
    fontSize,
    fontName,
    bold: /bold|heavy|black|semibold/.test(normalizedFontName),
    italic: /italic|oblique/.test(normalizedFontName),
  }
}
 
function groupPdfItemsIntoLines(
  items: Array<{
    text: string
    x: number
    y: number
    width: number
    fontSize: number
    fontName: string
    bold: boolean
    italic: boolean
  }>,
  pageNumber: number,
  pageWidth: number,
) {
  const sorted = [...items].sort((a, b) =>
    Math.abs(a.y - b.y) > 2 ? b.y - a.y : a.x - b.x,
  )
  const lines: Array<{
    text: string
    fontSize: number
    pageNumber: number
    y: number
    x: number
    width: number
    pageWidth: number
    fontName: string
    bold: boolean
    italic: boolean
  }> = []
  for (const item of sorted) {
    const prev = lines[lines.length - 1]
    if (!prev || Math.abs(prev.y - item.y) > Math.max(item.fontSize * 0.42, 4)) {
      lines.push({
        text: item.text,
        fontSize: item.fontSize,
        pageNumber,
        y: item.y,
        x: item.x,
        width: item.width,
        pageWidth,
        fontName: item.fontName,
        bold: item.bold,
        italic: item.italic,
      })
    } else {
      prev.text = `${prev.text} ${item.text}`.replace(/\s+/g, ' ').trim()
      prev.fontSize = Math.max(prev.fontSize, item.fontSize)
      const nextLeft = Math.min(prev.x, item.x)
      const nextRight = Math.max(prev.x + prev.width, item.x + item.width)
      prev.width = nextRight - nextLeft
      prev.x = Math.min(prev.x, item.x)
      prev.bold = prev.bold || item.bold
      prev.italic = prev.italic || item.italic
    }
  }
  return lines
}
 
function mergePdfLinesIntoParagraphs(
  lines: Array<{
    text: string
    fontSize: number
    pageNumber: number
    y: number
    x: number
    width: number
    pageWidth: number
    fontName: string
    bold: boolean
    italic: boolean
  }>,
) {
  if (lines.length === 0) {
    return [] as Array<{
      text: string
      variant: RichBlockVariant
      align: RichBlockAlignment
      fontFamily: RichBlockFontFamily
      fontSize: number
      lineHeight: number
      color: string
      pageNumber: number
      bold: boolean
      italic: boolean
    }>
  }
  const baseFontSize = computeMedian(lines.map((l) => l.fontSize)) || 12
  const paragraphs: Array<{
    text: string
    variant: RichBlockVariant
    align: RichBlockAlignment
    fontFamily: RichBlockFontFamily
    fontSize: number
    lineHeight: number
    color: string
    bold: boolean
    italic: boolean
    lastY: number
    pageNumber: number
  }> = []
 
  for (const line of lines) {
    const prev = paragraphs[paragraphs.length - 1]
    const isNewParagraph = !prev || prev.pageNumber !== line.pageNumber || Math.abs(prev.lastY - line.y) > Math.max(line.fontSize * 1.7, 18)
    if (isNewParagraph) {
      const variant = inferBlockVariant(line.text, line.fontSize, baseFontSize)
      paragraphs.push({
        text: line.text, variant,
        align: inferPdfLineAlignment(line.x, line.width, line.pageWidth, variant),
        fontFamily: inferRichFontFamilyFromSpan({ fontName: line.fontName }),
        fontSize: normalizeFontSize(
          variant === 'heading' ? Math.max(Math.round(line.fontSize), 18)
          : variant === 'subheading' ? Math.max(Math.round(line.fontSize), 14)
          : variant === 'note' ? 11
          : Math.max(Math.round(line.fontSize), 12),
        ),
        lineHeight: inferRichLineHeightFromValues(line.fontSize, variant),
        color: '#1a1a1a',
        bold: line.bold || variant !== 'body',
        italic: line.italic || variant === 'note',
        lastY: line.y, pageNumber: line.pageNumber,
      })
    } else {
      prev.text = `${prev.text} ${line.text}`.replace(/\s+/g, ' ').trim()
      prev.lastY = line.y
    }
  }
 
  return paragraphs.map(({ lastY, ...paragraph }) => paragraph)
}
 
function inferBlockVariant(text: string, fontSize: number, baseFontSize: number): RichBlockVariant {
  const normalized = text.trim()
  const uppercaseRatio = normalized.length > 0
    ? normalized.replace(/[^A-Z]/g, '').length / normalized.length : 0
  if (fontSize >= baseFontSize + 4 || (normalized.length < 90 && uppercaseRatio > 0.45)) return 'heading'
  if (fontSize >= baseFontSize + 2 || normalized.length < 120) return 'subheading'
  if (normalized.length < 75) return 'note'
  return 'body'
}
 
function computeMedian(values: number[]) {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
}
 
// ─── Serialização ────────────────────────────────────────────────────────────
 
function serializeRichBlocksToSections(blocks: RichPdfBlock[]): ProcessDocumentSection[] {
  return blocks.map((block) => ({
    title: `${RICH_BLOCK_SECTION_PREFIX}${encodeURIComponent(JSON.stringify({
      align: block.align, bold: block.bold, fontFamily: block.fontFamily,
      fontSize: block.fontSize, italic: block.italic, underline: block.underline,
      color: block.color, lineHeight: block.lineHeight, pageNumber: block.pageNumber,
      layout: block.layout,
      variant: block.variant,
    }))}`,
    content: block.text,
  }))
}
 
function parseSerializedRichEditorSections(sections: ProcessDocumentSection[]): RichPdfBlock[] {
  const richSections = sections.filter((s) => s.title.startsWith(RICH_BLOCK_SECTION_PREFIX))
  if (richSections.length === 0) return []
  return richSections.flatMap((section, index) => {
    try {
      const rawMetadata = decodeURIComponent(section.title.slice(RICH_BLOCK_SECTION_PREFIX.length))
      const metadata = JSON.parse(rawMetadata) as Partial<RichPdfBlock>
      return [{
        id: `serialized-rich-block:${index}`,
        text: section.content ?? '',
        variant: normalizeVariant(metadata.variant),
        align: normalizeAlignment(metadata.align),
        fontFamily: normalizeFontFamily(metadata.fontFamily),
        fontSize: normalizeFontSize(metadata.fontSize),
        lineHeight: normalizeLineHeight(metadata.lineHeight),
        color: normalizeColorValue(metadata.color),
        pageNumber: normalizePageNumber(metadata.pageNumber),
        layout: normalizeRichPdfBlockLayout(metadata.layout),
        bold: Boolean(metadata.bold),
        italic: Boolean(metadata.italic),
        underline: Boolean(metadata.underline),
      } satisfies RichPdfBlock]
    } catch { return [] }
  })
}
 
function buildRichEditorSummary(title: string, blocks: RichPdfBlock[]) {
  const excerpt = blocks.map((b) => b.text.trim()).filter(Boolean).join(' ')
    .replace(/\s+/g, ' ').slice(0, 240)
  if (!excerpt) return `PDF "${title}" regenerado pelo editor rico do DocFlow.`
  return `PDF "${title}" regenerado pelo editor rico do DocFlow. ${excerpt}${excerpt.length >= 240 ? '...' : ''}`
}
 
// ─── Normalização ────────────────────────────────────────────────────────────
 
function normalizeVariant(value: unknown): RichBlockVariant {
  if (value === 'heading' || value === 'subheading' || value === 'body' || value === 'note') return value
  return 'body'
}
 
function normalizeAlignment(value: unknown): RichBlockAlignment {
  if (value === 'left' || value === 'center' || value === 'right' || value === 'justify') return value
  return 'left'
}
 
function normalizeFontFamily(value: unknown): RichBlockFontFamily {
  if (value === 'sans' || value === 'serif' || value === 'mono') return value
  return 'serif'
}
 
function normalizeRichAlignment(value: string): RichBlockAlignment {
  if (value === 'left' || value === 'center' || value === 'right' || value === 'justify') return value
  return 'left'
}
 
function normalizeFontSize(value: unknown) {
  const n = typeof value === 'number' ? value : Number.parseInt(String(value), 10)
  if (!Number.isFinite(n)) return 12
  return Math.min(Math.max(Math.round(n), 10), 28)
}

function normalizeLineHeight(value: unknown) {
  const numericValue = typeof value === 'number' ? value : Number.parseFloat(String(value))
  if (!Number.isFinite(numericValue)) {
    return 1.6
  }

  return Math.min(Math.max(Number(numericValue.toFixed(2)), 1), 2.2)
}

function normalizePageNumber(value: unknown) {
  const numericValue = typeof value === 'number' ? value : Number.parseInt(String(value), 10)
  if (!Number.isFinite(numericValue) || numericValue < 1) {
    return 1
  }

  return Math.round(numericValue)
}

function normalizeRichPdfBlockLayout(value: unknown): RichPdfBlockLayout | null {
  if (!value || typeof value !== 'object') {
    return null
  }

  const candidate = value as Partial<RichPdfBlockLayout>
  const pageWidth = normalizePositiveLayoutNumber(candidate.pageWidth)
  const pageHeight = normalizePositiveLayoutNumber(candidate.pageHeight)
  const x = normalizePositiveLayoutNumber(candidate.x, 0)
  const y = normalizePositiveLayoutNumber(candidate.y, 0)
  const width = normalizePositiveLayoutNumber(candidate.width)
  const height = normalizePositiveLayoutNumber(candidate.height)
  const topGap = normalizePositiveLayoutNumber(candidate.topGap, 0)
  const minHeight = normalizePositiveLayoutNumber(candidate.minHeight)

  if (pageWidth <= 0 || pageHeight <= 0 || width <= 0 || height <= 0 || minHeight <= 0) {
    return null
  }

  return {
    pageWidth,
    pageHeight,
    x,
    y,
    width,
    height,
    topGap,
    minHeight,
  }
}

function normalizeColorValue(value: unknown) {
  if (typeof value !== 'string') {
    return '#1a1a1a'
  }

  const normalizedValue = value.trim()
  return /^#[0-9a-f]{6}$/i.test(normalizedValue) ? normalizedValue : '#1a1a1a'
}

function normalizePositiveLayoutNumber(value: unknown, fallback = 1) {
  const numericValue = typeof value === 'number' ? value : Number.parseFloat(String(value))

  if (!Number.isFinite(numericValue)) {
    return fallback
  }

  return Math.max(Number(numericValue.toFixed(2)), 0)
}
 
function inferRichBlockVariantFromSpan(span?: { fontSize: number; isBold: boolean }): RichBlockVariant {
  if (!span) return 'body'
  if (span.fontSize >= 18 || (span.fontSize >= 15 && span.isBold)) return 'heading'
  if (span.fontSize >= 14) return 'subheading'
  if (span.fontSize <= 11) return 'note'
  return 'body'
}
 
function inferRichFontFamilyFromSpan(span?: { fontName: string }): RichBlockFontFamily {
  const fontName = span?.fontName.toLowerCase() ?? ''
  if (/courier|mono|code/.test(fontName)) return 'mono'
  if (/times|garamond|serif/.test(fontName)) return 'serif'
  return 'sans'
}

function resolveBrowserBlockFontFamily(fontFamily: RichBlockFontFamily) {
  if (fontFamily === 'mono') return '"Courier New", monospace'
  if (fontFamily === 'serif') return 'Georgia, "Times New Roman", serif'
  return '"Segoe UI", Arial, sans-serif'
}

function inferRichLineHeightFromBlock(
  block: ReconstructedPage['blocks'][number],
  fallbackFontSize: number,
) {
  const averageLineHeight =
    block.lines.reduce((total, line) => total + line.lineHeight, 0) / Math.max(block.lines.length, 1)

  return normalizeLineHeight(averageLineHeight / Math.max(fallbackFontSize, 1))
}

function inferRichLineHeightFromValues(fontSize: number, variant: RichBlockVariant) {
  if (variant === 'heading') return normalizeLineHeight(1.18)
  if (variant === 'subheading') return normalizeLineHeight(1.3)
  if (variant === 'note') return normalizeLineHeight(1.45)
  return normalizeLineHeight(fontSize >= 13 ? 1.5 : 1.6)
}

function inferPdfLineAlignment(
  x: number,
  width: number,
  pageWidth: number,
  variant: RichBlockVariant,
): RichBlockAlignment {
  const leftMargin = x
  const rightMargin = Math.max(pageWidth - (x + width), 0)
  const hasBalancedMargins = Math.abs(leftMargin - rightMargin) <= pageWidth * 0.05

  if (
    hasBalancedMargins &&
    leftMargin >= pageWidth * 0.12 &&
    rightMargin >= pageWidth * 0.12 &&
    width <= pageWidth * 0.76
  ) {
    return 'center'
  }

  if (rightMargin <= pageWidth * 0.1 && leftMargin >= pageWidth * 0.26) {
    return 'right'
  }

  if (
    variant === 'body' &&
    leftMargin <= pageWidth * 0.12 &&
    rightMargin <= pageWidth * 0.12 &&
    width >= pageWidth * 0.72
  ) {
    return 'justify'
  }

  return 'left'
}

function groupBlocksByPageNumber(blocks: RichPdfBlock[]) {
  const pageMap = new Map<number, RichPdfBlock[]>()

  for (const block of blocks) {
    const pageNumber = normalizePageNumber(block.pageNumber)
    const currentBlocks = pageMap.get(pageNumber) ?? []
    currentBlocks.push(block)
    pageMap.set(pageNumber, currentBlocks)
  }

  return [...pageMap.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([pageNumber, pageBlocks]) => ({
      pageNumber,
      blocks: [...pageBlocks].sort((left, right) => {
        const leftY = left.layout?.y ?? Number.MAX_SAFE_INTEGER
        const rightY = right.layout?.y ?? Number.MAX_SAFE_INTEGER

        if (leftY !== rightY) {
          return leftY - rightY
        }

        const leftX = left.layout?.x ?? 0
        const rightX = right.layout?.x ?? 0

        return leftX - rightX
      }),
      pageWidth: resolvePageMetricFromBlocks(pageBlocks, 'pageWidth'),
      pageHeight: resolvePageMetricFromBlocks(pageBlocks, 'pageHeight'),
    }))
}

function resolvePageMetricFromBlocks(
  blocks: RichPdfBlock[],
  metric: keyof Pick<RichPdfBlockLayout, 'pageWidth' | 'pageHeight'>,
) {
  for (const block of blocks) {
    const value = block.layout?.[metric]

    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value
    }
  }

  return metric === 'pageWidth' ? 595.28 : 841.89
}
 
// ─── I/O ─────────────────────────────────────────────────────────────────────
 
async function resolvePdfBytesFromPreviewUrl(previewUrl: string) {
  const dataUrlMatch = previewUrl.match(/^data:.*?;base64,(.+)$/i)
  if (dataUrlMatch) return decodePdfPayloadToUint8Array(dataUrlMatch[1])
  const response = await fetch(previewUrl)
  if (!response.ok) throw new Error('Não foi possível ler o PDF atual para abrir o editor.')
  return normalizePdfBytesOrThrow(new Uint8Array(await response.arrayBuffer()))
}
 
function decodeBase64ToUint8Array(base64Value: string) {
  const normalized = normalizeBase64Value(base64Value)
  const decoded = atob(normalized)
  const bytes = new Uint8Array(decoded.length)
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i)
  return bytes
}

function decodePdfPayloadToUint8Array(base64Value: string): Uint8Array {
  const decodedBytes = decodeBase64ToUint8Array(base64Value)
  const normalizedPdfBytes = normalizePdfBytes(decodedBytes)

  if (normalizedPdfBytes) {
    return normalizedPdfBytes
  }

  const decodedText = decodeUint8ArrayToText(decodedBytes).trim()
  const nestedDataUrlMatch = decodedText.match(/^data:.*?;base64,(.+)$/i)

  if (nestedDataUrlMatch) {
    return decodePdfPayloadToUint8Array(nestedDataUrlMatch[1])
  }

  if (looksLikeBase64Payload(decodedText)) {
    const nestedPdfBytes = normalizePdfBytes(decodeBase64ToUint8Array(decodedText))

    if (nestedPdfBytes) {
      return nestedPdfBytes
    }
  }

  throw new Error('O arquivo retornado pelo sistema nÃ£o contÃ©m um PDF vÃ¡lido.')
}

function normalizeBase64Value(base64Value: string) {
  const sanitizedValue = base64Value.replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/')
  const missingPadding = sanitizedValue.length % 4

  if (missingPadding === 0) {
    return sanitizedValue
  }

  return sanitizedValue.padEnd(sanitizedValue.length + (4 - missingPadding), '=')
}

function normalizePdfBytes(bytes: Uint8Array) {
  const headerIndex = findPdfHeaderIndex(bytes)

  if (headerIndex < 0) {
    return null
  }

  return bytes.slice(headerIndex)
}

function normalizePdfBytesOrThrow(bytes: Uint8Array) {
  const normalizedPdfBytes = normalizePdfBytes(bytes)

  if (!normalizedPdfBytes) {
    throw new Error('O arquivo retornado pelo sistema nÃ£o contÃ©m um cabeÃ§alho PDF vÃ¡lido.')
  }

  return normalizedPdfBytes
}

function findPdfHeaderIndex(bytes: Uint8Array) {
  const maxOffset = Math.min(bytes.length - 4, 2048)

  for (let index = 0; index <= maxOffset; index += 1) {
    if (
      bytes[index] === 0x25 &&
      bytes[index + 1] === 0x50 &&
      bytes[index + 2] === 0x44 &&
      bytes[index + 3] === 0x46
    ) {
      return index
    }
  }

  return -1
}

function decodeUint8ArrayToText(bytes: Uint8Array) {
  return new TextDecoder('utf-8').decode(bytes)
}

function looksLikeBase64Payload(value: string) {
  return /^[a-z0-9+/=_-]+$/i.test(value) && value.length > 64
}
 
function isPdfTextContentItem(item: unknown): item is PdfTextContentItem {
  if (!item || typeof item !== 'object') return false
  const c = item as Partial<PdfTextContentItem>
  return typeof c.str === 'string' && Array.isArray(c.transform) && c.transform.length >= 6
    && typeof c.width === 'number' && typeof c.height === 'number'
}
 
function createGeneratedPdfFileName(title: string, fallbackName?: string) {
  const fallbackBase = fallbackName?.replace(/\.pdf$/i, '') ?? ''
  const base = slugify(title) || slugify(fallbackBase) || 'documento-editado'
  return `${base}.pdf`
}
 
function slugify(value: string) {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
}
 
function triggerDownload(file: File) {
  const url = URL.createObjectURL(file)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = file.name
  anchor.click()
  URL.revokeObjectURL(url)
}
 
function countReconstructedOcrPages(pages: ReconstructedPage[]) {
  return pages.reduce((total, page) => total + (page.source === 'ocr' ? 1 : 0), 0)
}
 
function countReconstructedEmptyPages(pages: ReconstructedPage[]) {
  return pages.reduce((total, page) => total + (page.blocks.length === 0 ? 1 : 0), 0)
}
 
function resolveReconstructedContentSourceLabel(pages: ReconstructedPage[]) {
  return countReconstructedOcrPages(pages) > 0 ? 'reconstructed-ocr' : 'reconstructed-pdf'
}
 
function buildReconstructionStatusMessage(progress: ReconstructionProgress) {
  const label = `página ${progress.pageNumber} de ${progress.pageCount}`
  if (progress.stage === 'reading-page-text') return `Lendo a camada de texto da ${label}...`
  if (progress.stage === 'preparing-ocr') return `Preparando OCR da ${label}...`
  return `Reconstruindo o layout por OCR na ${label}...`
}
 
function resolveContentSourceLabel(
  sourceLabel: 'editor-state' | 'pdf-text' | 'reconstructed-state' | 'reconstructed-pdf' | 'reconstructed-ocr' | 'blank',
) {
  if (sourceLabel === 'reconstructed-state') return 'Layout salvo na última edição'
  if (sourceLabel === 'reconstructed-ocr') return 'Layout reconstruído com OCR'
  if (sourceLabel === 'reconstructed-pdf') return 'Layout reconstruído do PDF'
  if (sourceLabel === 'editor-state') return 'Última edição salva'
  if (sourceLabel === 'pdf-text') return 'Texto importado do PDF'
  return 'Rascunho em branco'
}

