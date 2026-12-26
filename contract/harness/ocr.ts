import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Stand-ins for the OCR programs, whose output depends on their version. They
 * print how they were called, so the contract is the command line. A picture that
 * contains the word BLANK has no text.
 */
export const installFakeOcr = (directory: string, pdfPages = 2): Record<string, string> => {
  mkdirSync(directory, { recursive: true })
  const install = (name: string, lines: string[]) => {
    const file = path.join(directory, name)
    writeFileSync(file, ['#!/bin/sh', ...lines, ''].join('\n'))
    chmodSync(file, 0o755)
    return file
  }
  return {
    TESSERACT_BIN: install('tesseract', [
      'if grep -q BLANK "$1"; then exit 0; fi',
      'name=$(basename "$1"); shift',
      'echo "recognized $name with $*"',
    ]),
    PDFINFO_BIN: install('pdfinfo', [`echo "Pages:          ${pdfPages}"`]),
    PDFTOPPM_BIN: install('pdftoppm', [
      'for prefix in "$@"; do :; done',
      ...Array.from({ length: pdfPages }, (_, page) => `echo page > "$prefix-${page + 1}.png"`),
    ]),
  }
}
