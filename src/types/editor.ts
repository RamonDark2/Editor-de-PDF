export type FormOption = {
  value: string
  label: string
  description?: string
}

export type ProcessDocumentSection = {
  title: string
  content: string
}

export type ProcessDocumentAttachment = {
  name: string
  previewKind: 'pdf' | 'image' | 'generic'
  previewUrl: string
}

export type ProcessDocumentSignature = {
  status: 'signed' | 'pending'
}

export type ProcessDocumentItem = {
  title: string
  summary: string
  sections: ProcessDocumentSection[]
  attachment?: ProcessDocumentAttachment
  signature?: ProcessDocumentSignature
}

export type PdfEditorDraft = {
  document: ProcessDocumentItem
  file: File
  title: string
  summary: string
  sections: ProcessDocumentSection[]
}
