# DocFlow PDF Editor

Projeto standalone extraído do editor de PDF do DocFlow.

## O que já vem pronto

- upload local simples de arquivos PDF
- modo `Layout real` com reconstrução visual da página
- modo `Blocos` para remontar o conteúdo em texto estruturado
- exportação do PDF editado
- OCR em páginas sem camada de texto

## Rodando

```bash
npm install
npm run dev
```

## Observação

Esta versão não precisa de backend para funcionar, porque o upload e a exportação acontecem no navegador. Se você quiser persistir arquivos ou histórico depois, dá para acoplar uma API sem mexer no núcleo do editor.
