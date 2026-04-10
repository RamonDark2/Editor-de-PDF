import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react'

import { FileUp, Layers3, LayoutTemplate, RefreshCw } from 'lucide-react'

import { StandalonePdfEditor } from './components/StandalonePdfEditor'
import type { PdfEditorDraft, ProcessDocumentItem } from './types/editor'

function revokePreviewUrl(previewUrl?: string) {
  if (previewUrl?.startsWith('blob:')) {
    URL.revokeObjectURL(previewUrl)
  }
}

function createDocumentFromFile(file: File): ProcessDocumentItem {
  return {
    title: file.name.replace(/\.pdf$/i, '') || 'Documento PDF',
    summary: `PDF "${file.name}" carregado no editor standalone do DocFlow.`,
    sections: [],
    attachment: {
      name: file.name,
      previewKind: 'pdf',
      previewUrl: URL.createObjectURL(file),
    },
    signature: { status: 'pending' },
  }
}

export default function App() {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [dragActive, setDragActive] = useState(false)
  const [document, setDocument] = useState<ProcessDocumentItem | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => {
    return () => revokePreviewUrl(document?.attachment?.previewUrl)
  }, [document])

  function loadFile(file: File | null) {
    if (!file) {
      return
    }

    if (file.type !== 'application/pdf' && !file.name.toLowerCase().endsWith('.pdf')) {
      setUploadError('Selecione um arquivo PDF para abrir o editor.')
      return
    }

    setUploadError(null)
    setStatusMessage(null)
    setDocument((currentDocument) => {
      revokePreviewUrl(currentDocument?.attachment?.previewUrl)
      return createDocumentFromFile(file)
    })
  }

  function handleInputChange(event: ChangeEvent<HTMLInputElement>) {
    loadFile(event.target.files?.[0] ?? null)
  }

  function handleDrop(event: DragEvent<HTMLButtonElement>) {
    event.preventDefault()
    setDragActive(false)
    loadFile(event.dataTransfer.files?.[0] ?? null)
  }

  async function handleConfirm(payload: PdfEditorDraft) {
    setIsSubmitting(true)

    try {
      setDocument((currentDocument) => {
        revokePreviewUrl(currentDocument?.attachment?.previewUrl)

        return {
          ...payload.document,
          title: payload.title,
          summary: payload.summary,
          sections: payload.sections,
          attachment: {
            name: payload.file.name,
            previewKind: 'pdf',
            previewUrl: URL.createObjectURL(payload.file),
          },
          signature: { status: 'pending' },
        }
      })
      setStatusMessage('Nova versão do PDF aplicada no editor. Você pode continuar editando ou exportar de novo.')
      setUploadError(null)
    } finally {
      setIsSubmitting(false)
    }
  }

  function handleReset() {
    setDocument((currentDocument) => {
      revokePreviewUrl(currentDocument?.attachment?.previewUrl)
      return null
    })
    setStatusMessage(null)
    setUploadError(null)

    if (inputRef.current) {
      inputRef.current.value = ''
    }
  }

  return (
    <main className="min-h-screen px-4 py-6 sm:px-6 lg:px-8">
      <div className="mx-auto flex w-full max-w-[1320px] flex-col gap-6">
        <section className="panel-surface overflow-hidden rounded-[32px] px-6 py-7 sm:px-8">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
            <div className="max-w-3xl">
              <p className="text-[0.7rem] font-black uppercase tracking-[0.22em] text-sky-700">
                DocFlow PDF Editor
              </p>
              <h1 className="font-display mt-3 text-3xl font-extrabold tracking-[-0.05em] text-slate-950 sm:text-5xl">
                Editor standalone com upload, layout real e modo em blocos
              </h1>
              <p className="mt-4 max-w-2xl text-sm leading-7 text-slate-600 sm:text-base">
                Esta extração isola o editor de PDF do DocFlow em um projeto próprio. O upload é local,
                a reconstrução visual tenta manter o layout original e o modo em blocos deixa você refazer o
                conteúdo quando o PDF vier escaneado ou com texto ruim.
              </p>
            </div>

            <div className="grid gap-3 sm:grid-cols-3">
              <FeaturePill
                icon={<FileUp className="h-4 w-4" />}
                title="Upload básico"
                description="Arraste um PDF ou selecione no disco."
              />
              <FeaturePill
                icon={<LayoutTemplate className="h-4 w-4" />}
                title="Layout real"
                description="Reconstrói a página para ajustes visuais finos."
              />
              <FeaturePill
                icon={<Layers3 className="h-4 w-4" />}
                title="Modo blocos"
                description="Reedita o texto por blocos quando necessário."
              />
            </div>
          </div>
        </section>

        {!document ? (
          <section className="panel-surface rounded-[32px] p-6 sm:p-8">
            <div className="mx-auto flex max-w-3xl flex-col gap-5">
              <div>
                <p className="text-[0.68rem] font-black uppercase tracking-[0.18em] text-slate-400">
                  Entrada
                </p>
                <h2 className="mt-2 text-2xl font-bold tracking-tight text-slate-950">
                  Envie um PDF para abrir o editor
                </h2>
              </div>

              <input
                ref={inputRef}
                type="file"
                accept="application/pdf,.pdf"
                className="hidden"
                onChange={handleInputChange}
              />

              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                onDragEnter={(event) => {
                  event.preventDefault()
                  setDragActive(true)
                }}
                onDragOver={(event) => {
                  event.preventDefault()
                  setDragActive(true)
                }}
                onDragLeave={(event) => {
                  event.preventDefault()
                  if (event.currentTarget === event.target) {
                    setDragActive(false)
                  }
                }}
                onDrop={handleDrop}
                className={`rounded-[28px] border-2 border-dashed px-6 py-16 text-center transition ${
                  dragActive
                    ? 'border-sky-400 bg-sky-50/95 shadow-[0_0_0_5px_rgba(186,230,253,0.7)]'
                    : 'border-slate-300 bg-white/85 hover:border-sky-300 hover:bg-sky-50/70'
                }`}
              >
                <div className="mx-auto flex h-18 w-18 items-center justify-center rounded-[26px] border border-sky-200 bg-sky-50 text-sky-700 shadow-[0_18px_34px_rgba(14,165,233,0.14)]">
                  <FileUp className="h-8 w-8" />
                </div>
                <p className="mt-6 text-lg font-semibold text-slate-950">
                  Arraste um PDF aqui ou clique para selecionar
                </p>
                <p className="mt-2 text-sm leading-6 text-slate-500">
                  O editor trabalha localmente no navegador, então você já pode testar sem backend.
                </p>
              </button>

              {uploadError ? (
                <div className="rounded-[24px] border border-rose-200 bg-rose-50 px-5 py-4 text-sm font-semibold text-rose-700">
                  {uploadError}
                </div>
              ) : null}
            </div>
          </section>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="rounded-full border border-slate-300 bg-white/80 px-4 py-2 text-sm font-semibold text-slate-600 shadow-sm">
                {document.attachment?.name}
              </div>
              <div className="flex flex-wrap items-center gap-3">
                {statusMessage ? (
                  <div className="rounded-full border border-emerald-200 bg-emerald-50 px-4 py-2 text-sm font-semibold text-emerald-700">
                    {statusMessage}
                  </div>
                ) : null}
                <button
                  type="button"
                  onClick={handleReset}
                  className="inline-flex items-center gap-2 rounded-full border border-slate-300 bg-white px-4 py-2 text-sm font-semibold text-slate-700 shadow-sm transition hover:border-sky-300 hover:text-sky-700"
                >
                  <RefreshCw className="h-4 w-4" />
                  Trocar PDF
                </button>
              </div>
            </div>

            <StandalonePdfEditor
              document={document}
              isSubmitting={isSubmitting}
              onConfirm={handleConfirm}
              onReset={handleReset}
            />
          </>
        )}
      </div>
    </main>
  )
}

function FeaturePill({
  icon,
  title,
  description,
}: {
  icon: React.ReactNode
  title: string
  description: string
}) {
  return (
    <div className="rounded-[24px] border border-slate-200 bg-white/85 px-4 py-4 shadow-[0_14px_30px_rgba(15,23,42,0.06)]">
      <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-sky-50 text-sky-700">
        {icon}
      </div>
      <p className="mt-3 text-sm font-bold text-slate-900">{title}</p>
      <p className="mt-1 text-xs leading-5 text-slate-500">{description}</p>
    </div>
  )
}
