import * as XLSX from 'xlsx'
import {
  extractWorksheetColumns,
  findStatusColumnIndex,
  findValidatedStatusColumnIndex,
  classifyStatusCell,
  classifyRow,
  extractRowQuantity,
  isHeaderOrTotalRow,
  normalizeText,
  columnLetterToIndex,
} from '@/lib/xlsxParser'
import {
  parseAnalyticalWorksheet,
  type ParsedAnalyticalRow,
  type ParsedAnalyticalSheetData,
} from '@/lib/analyticalImportParser'
import {
  extractMovelDeduplicationKey,
  extractResidencialDeduplicationKey,
} from '@/lib/clientDeduplication'
import { pb } from '@/lib/pocketbase/client'
import type { FpdStatusKey, ParsedVendorLine, StoreRecord } from '@/types/fpd'
import {
  matchStore,
  saveFpdRecord,
  saveImportedFile,
  saveVendorConsolidationsFromLines,
  createStore,
  fetchStores,
  fetchDistinctReferenceDates,
} from '@/services/fpdService'
import {
  insertMovelBatch,
  insertResidencialBatch,
  deduplicateMovelBatchItems,
  deduplicateResidencialBatchItems,
  type MovelInsertItem,
  type ResidencialInsertItem,
} from '@/services/relacionamentoService'
import { executeWithRateLimitRetry, sleep } from '@/lib/pocketbase/rateLimiter'
import { applyVendorStoreRedirects } from '@/lib/vendorStoreRedirects'

export type BatchImportType = 'movel' | 'residencial'

export interface BatchStoreSummary {
  rawStoreName: string
  canonicalStoreName: string
  storeId?: string
  totalLinhas: number
  fatura_paga: number
  envio_fatura: number
  promessa_pagto: number
  sem_contato: number
  cancelados: number
  pendente: number
  contato_realizado: number
  nao_tratados: number
  outros: number
  vendorLinesCount: number
  analyticalRowsCount: number
}

export interface ParsedBatchData {
  fileName: string
  importType: BatchImportType
  targetSheetName: string
  totalValidRows: number
  totalExpurgadasRows: number
  totalLinhasSemLojaIdentificada?: number
  storeSummaries: BatchStoreSummary[]
  analyticalRows: ParsedAnalyticalRow[]
  vendorLines: ParsedVendorLine[]
}

export interface BatchImportProgressCallback {
  (step: string, percent: number): void
}

/**
 * Detects the worksheet corresponding to the desired batch type (movel or residencial).
 * Prioritizes matching tab names like "movel", "celular", "residencial", etc.
 * Falls back to the first sheet if only one exists or no specific name matches.
 */
export function findBatchSheetName(workbook: XLSX.WorkBook, type: BatchImportType): string {
  const sheetNames = workbook.SheetNames
  if (!sheetNames || sheetNames.length === 0) {
    throw new Error('A planilha selecionada está vazia (não contém nenhuma aba).')
  }

  // 1. Try exact or fuzzy match by tab name
  for (const name of sheetNames) {
    const norm = normalizeText(name)
    if (type === 'movel') {
      if (
        norm.includes('movel') ||
        norm.includes('celular') ||
        norm.includes('mov') ||
        norm === 'm'
      ) {
        return name
      }
    } else {
      if (
        norm.includes('residencial') ||
        norm.includes('residen') ||
        norm.includes('fixo') ||
        norm.includes('banda larga') ||
        norm.includes('fibra') ||
        norm.includes('res') ||
        norm === 'r'
      ) {
        return name
      }
    }
  }

  // 2. If single sheet exists, use it
  if (sheetNames.length === 1) {
    return sheetNames[0]
  }

  // 3. Fallback: if not named explicitly, default to first sheet for movel and second for residencial (or first)
  if (type === 'movel') {
    return sheetNames[0]
  }
  return sheetNames[1] || sheetNames[0]
}

/**
 * Parses a batch Excel file client-side for either Móvel or Residencial.
 * Reads all rows from all stores in the file, grouping by store and extracting vendor lines.
 */
export async function parseBatchXlsxFile(
  file: File,
  importType: BatchImportType,
  registeredStores: StoreRecord[] = [],
): Promise<ParsedBatchData> {
  const arrayBuffer = await file.arrayBuffer()
  const workbook = XLSX.read(arrayBuffer, { type: 'array' })

  const sheetName = findBatchSheetName(workbook, importType)
  const worksheet = workbook.Sheets[sheetName]
  if (!worksheet) {
    throw new Error(`Aba "${sheetName}" não foi encontrada no arquivo ${file.name}.`)
  }

  // Parse analytical rows using existing analytical parser (faithful to spreadsheet)
  const analyticalSheet: ParsedAnalyticalSheetData = parseAnalyticalWorksheet(
    worksheet,
    sheetName,
    importType,
  )

  const jsonData = XLSX.utils.sheet_to_json<unknown[]>(worksheet, { header: 1, blankrows: false })
  const detectedColumns = extractWorksheetColumns(jsonData)

  // Find status column
  let statusColIndex = findValidatedStatusColumnIndex(detectedColumns, jsonData, 1)
  if (statusColIndex === -1) {
    statusColIndex = findStatusColumnIndex(detectedColumns)
  }

  // Find quantity column
  const ACCEPTED_QTY_HEADERS = new Set([
    'quantidade',
    'qtde',
    'qtd',
    'quantidades',
    'faturas',
    'total de faturas',
    'qtde faturas',
    'qtd faturas',
  ])
  let explicitQtyColIndex = -1
  for (const col of detectedColumns) {
    const norm = normalizeText(col.name)
    if (ACCEPTED_QTY_HEADERS.has(norm)) {
      explicitQtyColIndex = col.columnIndex
      break
    }
  }
  const fallbackQtyColIndex =
    statusColIndex === -1
      ? importType === 'movel'
        ? columnLetterToIndex('AE')
        : columnLetterToIndex('AW')
      : -1
  const activeQtyColIndex = explicitQtyColIndex !== -1 ? explicitQtyColIndex : fallbackQtyColIndex

  // Find Vendor and Store column indices (same rules as parseWorksheet in xlsxParser.ts)
  let vendorColIndex = -1
  let storeColIndex = -1

  for (const col of detectedColumns) {
    const norm = normalizeText(col.name)
    if (
      vendorColIndex === -1 &&
      (norm === 'vendedor' ||
        norm === 'vendedores' ||
        norm === 'consultor' ||
        norm === 'operador' ||
        norm === 'nm vendedor')
    ) {
      vendorColIndex = col.columnIndex
    }
    if (
      storeColIndex === -1 &&
      (norm === 'loja' || norm === 'lojas' || norm === 'nm loja' || norm === 'nome loja')
    ) {
      storeColIndex = col.columnIndex
    }
  }

  // Template fallbacks:
  // Móvel: D (index 3) is Vendedor, E (index 4) is Loja
  // Residencial: AV (index 47) is Vendedor, AU (index 46) is Loja
  if (vendorColIndex === -1) {
    vendorColIndex = importType === 'movel' ? columnLetterToIndex('D') : columnLetterToIndex('AV')
  }
  if (storeColIndex === -1) {
    storeColIndex = importType === 'movel' ? columnLetterToIndex('E') : columnLetterToIndex('AU')
  }

  // Find header row
  let headerRowIndex = 0
  for (let i = 0; i < Math.min(jsonData.length, 10); i++) {
    const row = jsonData[i]
    if (!Array.isArray(row) || row.length === 0) continue
    if (isHeaderOrTotalRow(row)) {
      const nonBlank = row.filter((c) => c !== null && c !== undefined && String(c).trim() !== '')
      if (nonBlank.length > 0) {
        headerRowIndex = i
        break
      }
    }
  }

  const dataStartRowIndex = headerRowIndex >= 0 ? headerRowIndex + 1 : 0

  // Maps by canonical store key
  const storeMap = new Map<
    string,
    {
      rawStoreName: string
      canonicalStoreName: string
      matchedStore?: StoreRecord
      totalLinhas: number
      fatura_paga: number
      envio_fatura: number
      promessa_pagto: number
      sem_contato: number
      cancelados: number
      pendente: number
      contato_realizado: number
      nao_tratados: number
      outros: number
      vendorLinesCount: number
      analyticalRowsCount: number
    }
  >()

  const allVendorLines: ParsedVendorLine[] = []
  let totalValidRows = 0
  let totalExpurgadasRows = 0
  let totalLinhasSemLojaIdentificada = 0

  for (let i = dataStartRowIndex; i < jsonData.length; i++) {
    const row = jsonData[i]
    if (!Array.isArray(row) || row.length === 0) continue

    const nonBlank = row.filter((c) => c !== null && c !== undefined && String(c).trim() !== '')
    if (nonBlank.length === 0) continue

    if (isHeaderOrTotalRow(row)) {
      continue
    }

    // Determine occurrences category:
    // Fidelidade estrita à planilha:
    // Quando a linha possui a coluna Ocorrências preenchida com um valor válido, esse valor
    // prevalece SEMPRE (canonizado: "Não Tratados" -> nao_tratados, etc.).
    // A derivação multi-campo (FATURA, PAGO, VLR PAGO, INDICADOR, PREVENTIVA FPD, VIROU FPD, DSC_STATUS_CONTRATO)
    // só deve ser aplicada quando a coluna Ocorrências NÃO existe na planilha ou a célula está vazia.
    // Empty/blank cell -> EXPURGADA quando não há como classificar.
    let category: FpdStatusKey | null = null
    if (statusColIndex >= 0 && statusColIndex < row.length) {
      const rawCell = row[statusColIndex]
      if (rawCell !== null && rawCell !== undefined && String(rawCell).trim() !== '') {
        const normCell = normalizeText(rawCell)
        category = normCell ? classifyStatusCell(normCell) : null
      }
    }

    // Para lote Residencial: aplicar a derivação multi-campo APENAS quando a coluna
    // de ocorrências não existir ou a célula estiver vazia (!category).
    if (!category && importType === 'residencial') {
      let isFaturaPaga = false
      let isPendente = false
      let isCancelado = false
      let candidateStatus: FpdStatusKey | null = null

      for (let c = 0; c < row.length; c++) {
        const headerName = detectedColumns.find((dc) => dc.columnIndex === c)?.name || ''
        const normHeader = normalizeText(headerName)
        const cellRaw = row[c]
        if (cellRaw === null || cellRaw === undefined || String(cellRaw).trim() === '') continue
        const cellStr = String(cellRaw).trim()
        const normCell = normalizeText(cellStr)

        if (normHeader === 'fatura') {
          if (normCell.includes('paga') || classifyStatusCell(normCell) === 'fatura_paga') {
            isFaturaPaga = true
          } else if (normCell.includes('em aberto') || normCell.includes('aberto')) {
            isPendente = true
          } else if (!candidateStatus) {
            candidateStatus = classifyStatusCell(normCell)
          }
        } else if (normHeader === 'pago') {
          if (cellStr === '1' || normCell === 'pago' || normCell === 'sim' || normCell === 'true') {
            isFaturaPaga = true
          }
        } else if (normHeader === 'vlr pago' || normHeader === 'vlr_pago') {
          const num = Number(cellStr.replace(',', '.'))
          if (!isNaN(num) && num > 0) {
            isFaturaPaga = true
          }
        } else if (normHeader === 'indicador') {
          if (normCell.includes('virou fpd') || normCell.includes('preventiva fpd')) {
            isPendente = true
          } else if (normCell.includes('cancel') || normCell.includes('desconect')) {
            isCancelado = true
          } else if (!candidateStatus) {
            candidateStatus = classifyStatusCell(normCell)
          }
        } else if (normHeader === 'virou fpd') {
          if (cellStr === '1' || normCell === '1' || normCell.includes('virou fpd')) {
            isPendente = true
          }
        } else if (normHeader === 'preventiva fpd') {
          if (cellStr === '1' || normCell === '1' || normCell.includes('preventiva fpd')) {
            isPendente = true
          }
        } else if (normHeader === 'dsc_status_contrato' || normHeader === 'status contrato') {
          if (normCell.includes('cancel') || normCell.includes('desconect')) {
            isCancelado = true
          } else if (!candidateStatus) {
            candidateStatus = classifyStatusCell(normCell)
          }
        }
      }

      if (isFaturaPaga) {
        category = 'fatura_paga'
      } else if (isPendente) {
        category = 'pendente'
      } else if (isCancelado) {
        category = 'cancelados'
      } else if (candidateStatus) {
        category = candidateStatus
      }
    }

    // Célula vazia ou sem ocorrência válida:
    // Se a linha tiver dados válidos mas status não reconhecido, usar fallback 'nao_tratados'
    // Apenas descartar se a célula de status for completamente vazia ou sem valor
    const hasStatusValue =
      statusColIndex >= 0 &&
      statusColIndex < row.length &&
      row[statusColIndex] !== null &&
      row[statusColIndex] !== undefined &&
      String(row[statusColIndex]).trim() !== ''

    if (!category) {
      if (hasStatusValue) {
        category = 'nao_tratados'
      } else {
        totalExpurgadasRows++
        continue
      }
    }

    // Extract quantity
    let qty = 1
    if (activeQtyColIndex >= 0 && activeQtyColIndex < row.length) {
      const parsedQty = Math.round(extractRowQuantity(row, activeQtyColIndex))
      qty = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1
    }

    totalValidRows += qty

    // Extract raw store and vendor
    let rawStoreName = ''
    if (storeColIndex >= 0 && storeColIndex < row.length) {
      const val = row[storeColIndex]
      if (val !== null && val !== undefined) {
        rawStoreName = String(val).trim()
      }
    }

    let rawVendorName = ''
    if (vendorColIndex >= 0 && vendorColIndex < row.length) {
      const val = row[vendorColIndex]
      if (val !== null && val !== undefined) {
        rawVendorName = String(val).trim()
      }
    }
    if (!rawVendorName) {
      rawVendorName = 'NÃO INFORMADO'
    }
    if (normalizeText(rawVendorName) === 'vendedor') {
      rawVendorName = 'NÃO INFORMADO'
    }

    // Regra de exceção vendedor→loja (ex.: LOHRAN sai da CALL JK e vai para a NOVA SUIÇA)
    rawStoreName = applyVendorStoreRedirects(rawVendorName, rawStoreName)

    // Se a coluna de loja estiver vazia ou com grafia não reconhecida (sem match canônico único):
    // IGNORAR para efeito de consolidação por loja (não gera agregado nem cria loja espúria).
    // Linha fica mantida na base analítica (não se apaga linha).
    const matched = rawStoreName ? matchStore(rawStoreName, registeredStores) : null
    if (!matched) {
      totalLinhasSemLojaIdentificada++
      continue
    }

    const canonicalStoreName = matched.name
    const storeKey = canonicalStoreName.trim().toUpperCase()

    let storeSummary = storeMap.get(storeKey)
    if (!storeSummary) {
      storeSummary = {
        rawStoreName,
        canonicalStoreName,
        matchedStore: matched,
        totalLinhas: 0,
        fatura_paga: 0,
        envio_fatura: 0,
        promessa_pagto: 0,
        sem_contato: 0,
        cancelados: 0,
        pendente: 0,
        contato_realizado: 0,
        nao_tratados: 0,
        outros: 0,
        vendorLinesCount: 0,
        analyticalRowsCount: 0,
      }
      storeMap.set(storeKey, storeSummary)
    }

    storeSummary.totalLinhas += qty
    storeSummary[category] += qty
    storeSummary.vendorLinesCount++

    // Record vendor line
    allVendorLines.push({
      loja: canonicalStoreName,
      vendedor: rawVendorName,
      status: category,
      quantidade: qty,
    })
  }

  // Count analytical rows per store
  for (const aRow of analyticalSheet.rows) {
    const rawLoja = (aRow.loja || '').trim()
    if (!rawLoja) continue
    const matched = matchStore(rawLoja, registeredStores)
    if (matched) {
      const key = matched.name.trim().toUpperCase()
      const summary = storeMap.get(key)
      if (summary) {
        summary.analyticalRowsCount++
      }
    }
  }

  const storeSummaries: BatchStoreSummary[] = Array.from(storeMap.values()).map((s) => ({
    rawStoreName: s.rawStoreName,
    canonicalStoreName: s.canonicalStoreName,
    storeId: s.matchedStore?.id,
    totalLinhas: s.totalLinhas,
    fatura_paga: s.fatura_paga,
    envio_fatura: s.envio_fatura,
    promessa_pagto: s.promessa_pagto,
    sem_contato: s.sem_contato,
    cancelados: s.cancelados,
    pendente: s.pendente,
    contato_realizado: s.contato_realizado,
    nao_tratados: s.nao_tratados,
    outros: s.outros,
    vendorLinesCount: s.vendorLinesCount,
    analyticalRowsCount: s.analyticalRowsCount,
  }))

  return {
    fileName: file.name,
    importType,
    targetSheetName: sheetName,
    totalValidRows,
    totalExpurgadasRows,
    totalLinhasSemLojaIdentificada,
    storeSummaries,
    analyticalRows: analyticalSheet.rows,
    vendorLines: allVendorLines,
  }
}

/**
 * Executes full batch commit into backend collections:
 * 1. Resolves / creates stores in 'stores' collection
 * 2. Saves individual records in 'imported_files'
 * 3. Upserts consolidated records in 'fpd_records'
 * 4. Upserts vendor consolidations in 'vendor_consolidations'
 * 5. Inserts analytical lines into 'movel' or 'residencial'
 */

type AuthStoreLike = {
  token: string
  isValid: boolean
  record?: { role?: string; id?: string } | null
  model?: { role?: string; id?: string } | null
}

const readAuthRole = (): string => {
  const auth = pb.authStore as unknown as AuthStoreLike
  return auth.record?.role || auth.model?.role || ''
}

/**
 * Garante que a sessão usada pela importação em lote esteja válida, RENOVADA
 * e carregando o papel ADM.
 *
 * Por que isto existe: a createRule de vendor_consolidations (migração 0088) é
 * `@request.auth.id != '' && @request.auth.role = 'ADM'` e o PocketBase devolve
 * 400 "Failed to create record." para QUALQUER createRule não satisfeita —
 * inclusive quando o token está expirado, ausente ou sem o papel ADM. Sem esta
 * verificação, um token dessincronizado produzia milhares de 400 seguidos
 * durante o lote (padrão visto nos logs do backend). O authRefresh reemite o
 * token com o papel atual do usuário gravado no banco, corrigindo também
 * sessões salvas antes de o papel existir/atualizar.
 */
export async function ensureAdminSessionForImport(): Promise<void> {
  const auth = pb.authStore as unknown as AuthStoreLike

  if (!auth.isValid || !auth.token) {
    throw new Error('Sessão expirada: faça login novamente para importar.')
  }

  try {
    // Renova o token e o modelo do usuário (traz o papel atual do banco).
    await pb.collection('users').authRefresh()
  } catch (err) {
    const status = (err as { status?: number }).status
    if (status === 401 || status === 403 || status === 404) {
      throw new Error(
        'Sua sessão expirou ou não é mais válida. Faça login novamente para importar.',
      )
    }
    // Falha pontual de rede no refresh: segue com a sessão atual se ela já é ADM.
    if (readAuthRole() !== 'ADM') {
      throw new Error(
        'Não foi possível validar a sessão com o perfil ADM. Faça login novamente para importar.',
      )
    }
  }

  if (readAuthRole() !== 'ADM') {
    throw new Error(
      'Sua sessão não está carregando o perfil ADM necessário para importar. Faça login novamente com um usuário ADM.',
    )
  }
}

export async function executeBatchImport(
  parsed: ParsedBatchData,
  referenceDate: string,
  storesCache: StoreRecord[],
  onProgress?: BatchImportProgressCallback,
): Promise<{
  storesCount: number
  totalFpdUpdated: number
  totalVendorSaved: number
  totalAnalyticalInserted: number
  totalLinhasSemLojaIdentificada?: number
}> {
  onProgress?.('Validando sessão...', 3)
  await ensureAdminSessionForImport()

  let refDate = (referenceDate || '').trim()
  if (!refDate) {
    try {
      const distinctDates = await fetchDistinctReferenceDates()
      if (distinctDates.length > 0 && distinctDates[0]) {
        refDate = distinctDates[0].trim()
      }
    } catch {
      // fallback
    }
  }

  if (!refDate) {
    throw new Error('Data de Referência obrigatória não fornecida para a importação em lote.')
  }

  let currentStoresList = [...storesCache]

  onProgress?.('Verificando lojas e cadastrando faltantes...', 10)

  // 1. Resolve store IDs for all stores found in batch
  const storeIdMap = new Map<string, string>() // canonicalName -> storeId
  for (let sIdx = 0; sIdx < parsed.storeSummaries.length; sIdx++) {
    const sSummary = parsed.storeSummaries[sIdx]
    let storeId = sSummary.storeId
    let match = storeId ? currentStoresList.find((s) => s.id === storeId) : null
    if (!match) {
      match = matchStore(sSummary.canonicalStoreName, currentStoresList)
    }
    if (match) {
      storeId = match.id
    } else {
      // Create new store with rate limit retry
      try {
        const created = await executeWithRateLimitRetry(() =>
          createStore({
            name: sSummary.canonicalStoreName.trim().toUpperCase(),
          }),
        )
        storeId = created.id
        currentStoresList.push(created)
      } catch {
        // If creation fails due to unique constraint or collision, retry match
        const live = await fetchStores()
        currentStoresList = live.length > 0 ? live : currentStoresList
        const recheck = matchStore(sSummary.canonicalStoreName, currentStoresList)
        if (recheck) storeId = recheck.id
      }
    }
    if (storeId) {
      storeIdMap.set(sSummary.canonicalStoreName.trim().toUpperCase(), storeId)
    }

    if (sIdx < parsed.storeSummaries.length - 1) {
      await sleep(50)
    }
  }

  // 2. Save individual imported_files entry per store sequentially
  onProgress?.('Gravando histórico de arquivos importados...', 25)
  for (let idx = 0; idx < parsed.storeSummaries.length; idx++) {
    const s = parsed.storeSummaries[idx]
    const storeId = storeIdMap.get(s.canonicalStoreName.trim().toUpperCase()) || ''

    await executeWithRateLimitRetry(() =>
      saveImportedFile({
        storeId: storeId || undefined,
        storeName: s.canonicalStoreName,
        fileName: `${parsed.fileName} [LOTE ${parsed.importType === 'movel' ? 'MÓVEL' : 'RESIDENCIAL'}]`,
        referenceDate: refDate,
        total_linhas: s.totalLinhas,
        enviado_faturas: s.envio_fatura,
        envio_fatura: s.envio_fatura,
        pendente: s.pendente,
        fatura_paga: s.fatura_paga,
        sem_contato: s.sem_contato,
        promessa_pagto: s.promessa_pagto,
        cancelados: s.cancelados,
        nao_tratados: s.nao_tratados,
        contato_realizado: s.contato_realizado,
        outros: 0,
      }),
    )

    if (idx < parsed.storeSummaries.length - 1) {
      await sleep(50)
    }
  }

  // 3. Save analytical records in movel or residencial FIRST (garantindo que o banco tenha as linhas únicas)
  onProgress?.(
    `Gravando registros na coleção ${parsed.importType === 'movel' ? 'Móvel' : 'Residencial'}...`,
    35,
  )
  let totalAnalyticalInserted = 0

  if (parsed.importType === 'movel') {
    const movelItems: MovelInsertItem[] = parsed.analyticalRows.map((r) => {
      let normalizedLoja = applyVendorStoreRedirects(r.vendedor, r.loja?.trim() || '')
      if (normalizedLoja) {
        const matched = matchStore(normalizedLoja, currentStoresList)
        if (matched) normalizedLoja = matched.name
      }
      return {
        arquivo: parsed.fileName,
        linha: r.linha,
        loja: normalizedLoja,
        vendedor: r.vendedor,
        cliente: r.cliente,
        dados: r.dados,
        data_referencia: refDate,
        ocorrencias: r.ocorrencias,
      }
    })

    const dedupedMovel = deduplicateMovelBatchItems(movelItems)
    totalAnalyticalInserted = await insertMovelBatch(dedupedMovel, (inserted, total) => {
      const pct = 35 + Math.round((inserted / (total || 1)) * 30)
      onProgress?.(`Gravando Móvel: ${inserted}/${total}`, Math.min(65, pct))
    })
  } else {
    // Resolver loja canônica default do lote caso venha vazia em alguma linha
    const defaultBatchStore =
      parsed.storeSummaries.length === 1 ? parsed.storeSummaries[0].canonicalStoreName : ''

    const resItems: ResidencialInsertItem[] = parsed.analyticalRows.map((r) => {
      let normalizedLoja = applyVendorStoreRedirects(r.vendedor, r.loja?.trim() || '')
      if (normalizedLoja) {
        const matched = matchStore(normalizedLoja, currentStoresList)
        if (matched) normalizedLoja = matched.name
      } else {
        // Se a linha vier sem loja, derivar da loja canônica do lote ou do nome do arquivo
        if (defaultBatchStore) {
          normalizedLoja = defaultBatchStore
        } else if (parsed.storeSummaries.length > 0) {
          normalizedLoja = parsed.storeSummaries[0].canonicalStoreName
        } else {
          normalizedLoja = ''
        }
      }
      return {
        arquivo: parsed.fileName,
        linha: r.linha,
        loja: normalizedLoja,
        vendedor: r.vendedor,
        cliente: r.cliente,
        dados: r.dados,
        data_referencia: refDate,
        typedFields: r.typedFields,
        ocorrencias: r.ocorrencias,
      }
    })

    const dedupedRes = deduplicateResidencialBatchItems(resItems)
    totalAnalyticalInserted = await insertResidencialBatch(dedupedRes, (inserted, total) => {
      const pct = 35 + Math.round((inserted / (total || 1)) * 30)
      onProgress?.(`Gravando Residencial: ${inserted}/${total}`, Math.min(65, pct))
    })
  }

  // 4. Leitura COMPLETA de todas as linhas da referência no banco com getFullList (paginação total, batch 2000)
  // Deduplicação pelas chaves canônicas do sistema e agrupamento em memória por loja e vendedor.
  onProgress?.('Lendo todas as linhas da referência para consolidação completa...', 70)

  const escapedRef = refDate.replace(/"/g, '\\"')
  const [allDbMovel, allDbRes] = await Promise.all([
    pb.collection('movel').getFullList<{
      id: string
      loja?: string
      vendedor?: string
      ocorrencias?: string
      dados?: Record<string, unknown>
    }>({
      filter: `data_referencia = "${escapedRef}"`,
      fields: 'id,loja,vendedor,ocorrencias,dados',
      batch: 2000,
      requestKey: null,
    }),
    pb.collection('residencial').getFullList<{
      id: string
      loja?: string
      vendedor?: string
      ocorrencias?: string
      nr_contrato?: string
      dados?: Record<string, unknown>
      typedFields?: Record<string, string>
    }>({
      filter: `data_referencia = "${escapedRef}"`,
      fields: 'id,loja,vendedor,ocorrencias,nr_contrato,dados,typedFields',
      batch: 2000,
      requestKey: null,
    }),
  ])

  // Deduplicação canônica (célula vazia / chave não extraível ignorada)
  const seenMovelKeys = new Set<string>()
  const uniqueMovel = allDbMovel.filter((m) => {
    const key = extractMovelDeduplicationKey(m)
    if (!key) return false
    if (seenMovelKeys.has(key)) return false
    seenMovelKeys.add(key)
    return true
  })

  const seenResKeys = new Set<string>()
  const uniqueRes = allDbRes.filter((r) => {
    const key = extractResidencialDeduplicationKey(r)
    if (!key) return false
    if (seenResKeys.has(key)) return false
    seenResKeys.add(key)
    return true
  })

  // Agrupamento em memória de TODAS as lojas presentes na referência
  type AggStoreData = {
    canonicalLojaName: string
    storeId: string
    total_linhas: number
    fatura_paga: number
    envio_fatura: number
    promessa_pagto: number
    sem_contato: number
    cancelados: number
    pendente: number
    contato_realizado: number
    nao_tratados: number
    outros: number
  }

  const storeAggMap = new Map<string, AggStoreData>()
  const allDedupedVendorLines: ParsedVendorLine[] = []

  const processUnifiedRow = (row: { loja?: string; vendedor?: string; ocorrencias?: string }) => {
    const rawLoja = (row.loja || '').trim()
    const rawVendedor = (row.vendedor || '').trim() || 'NÃO INFORMADO'
    const normVendedor = normalizeText(rawVendedor)
    const normLoja = normalizeText(rawLoja)

    if (
      (normVendedor === 'vendedor' && normLoja === 'loja') ||
      (normVendedor === 'vendedor' && !rawLoja) ||
      (normVendedor === 'vendedor' && normLoja === 'vendedor')
    ) {
      return
    }

    // Regra canônica: linha sem coluna de loja ou não reconhecida é IGNORADA para agregação por loja
    if (!rawLoja) {
      return
    }

    const matchedStore = matchStore(rawLoja, currentStoresList)
    if (!matchedStore) {
      return
    }

    const canonicalName = matchedStore.name.toUpperCase()
    const storeId = matchedStore.id

    const rawSt = row.ocorrencias || ''
    const cat =
      classifyStatusCell(rawSt) ||
      classifyRow([normalizeText(rawSt)]) ||
      classifyRow([rawSt]) ||
      'nao_tratados'

    let sAgg = storeAggMap.get(canonicalName)
    if (!sAgg) {
      sAgg = {
        canonicalLojaName: canonicalName,
        storeId,
        total_linhas: 0,
        fatura_paga: 0,
        envio_fatura: 0,
        promessa_pagto: 0,
        sem_contato: 0,
        cancelados: 0,
        pendente: 0,
        contato_realizado: 0,
        nao_tratados: 0,
        outros: 0,
      }
      storeAggMap.set(canonicalName, sAgg)
    }

    sAgg.total_linhas++
    sAgg[cat]++

    allDedupedVendorLines.push({
      loja: canonicalName,
      vendedor: rawVendedor === 'VENDEDOR' ? 'NÃO INFORMADO' : rawVendedor,
      status: cat,
      quantidade: 1,
    })
  }

  for (const m of uniqueMovel) {
    processUnifiedRow(m)
  }
  for (const r of uniqueRes) {
    processUnifiedRow(r)
  }

  // 5. Gravar vendor_consolidations para a referência
  onProgress?.('Atualizando ranking de vendedores (vendor_consolidations)...', 78)
  let totalVendorSaved = 0
  try {
    const oldVendors = await pb.collection('vendor_consolidations').getFullList<{ id: string }>({
      filter: `data_referencia = "${escapedRef}"`,
      fields: 'id',
      batch: 2000,
      requestKey: null,
    })
    for (const ov of oldVendors) {
      await executeWithRateLimitRetry(() => pb.collection('vendor_consolidations').delete(ov.id))
    }

    if (allDedupedVendorLines.length > 0) {
      totalVendorSaved = await saveVendorConsolidationsFromLines(
        allDedupedVendorLines,
        refDate,
        currentStoresList,
      )
    }
  } catch (vendorRecalcErr) {
    console.warn(
      '[batchImportService] Aviso ao recalcular vendor_consolidations deduplicados:',
      vendorRecalcErr,
    )
  }

  // 6. Gravar fpd_records para TODAS as lojas presentes na data_referencia
  onProgress?.('Consolidando totais de todas as lojas da referência (fpd_records)...', 85)
  let totalFpdUpdated = 0

  // Se houver lojas novas que não possuam storeId, criar ou resolver
  for (const [canonicalName, sAgg] of storeAggMap.entries()) {
    if (!sAgg.storeId) {
      let matched = matchStore(canonicalName, currentStoresList)
      if (!matched) {
        try {
          const created = await executeWithRateLimitRetry(() =>
            createStore({ name: canonicalName.trim().toUpperCase() }),
          )
          matched = created
          currentStoresList.push(created)
        } catch {
          const live = await fetchStores()
          currentStoresList = live.length > 0 ? live : currentStoresList
          matched = matchStore(canonicalName, currentStoresList) || undefined
        }
      }
      if (matched) {
        sAgg.storeId = matched.id
        storeIdMap.set(canonicalName, matched.id)
      }
    }
  }

  // Obter fpd_records já existentes para esta referência a fim de zerar lojas que não tenham mais clientes
  // ou atualizar pontualmente sem inconsistência
  const allStoresToConsolidate = Array.from(storeAggMap.values())
  for (let idx = 0; idx < allStoresToConsolidate.length; idx++) {
    const sAgg = allStoresToConsolidate[idx]
    if (!sAgg.storeId) continue

    const fpdPayload = {
      storeId: sAgg.storeId,
      referente: refDate,
      total_linhas: sAgg.total_linhas,
      fatura_paga: sAgg.fatura_paga,
      envio_fatura: sAgg.envio_fatura,
      promessa_pagto: sAgg.promessa_pagto,
      sem_contato: sAgg.sem_contato,
      cancelados: sAgg.cancelados,
      pendente: sAgg.pendente,
      contato_realizado: sAgg.contato_realizado,
      nao_tratados: sAgg.nao_tratados,
      outros: sAgg.outros,
      accumulate: false,
    }

    await executeWithRateLimitRetry(() => saveFpdRecord(fpdPayload))
    totalFpdUpdated++

    if (idx < allStoresToConsolidate.length - 1) {
      await sleep(100)
    }

    const pct = 85 + Math.round(((idx + 1) / allStoresToConsolidate.length) * 14)
    onProgress?.(
      `Consolidando loja ${idx + 1}/${allStoresToConsolidate.length}: ${sAgg.canonicalLojaName}`,
      pct,
    )
  }

  onProgress?.('Importação em lote concluída!', 100)

  return {
    storesCount: allStoresToConsolidate.length,
    totalFpdUpdated,
    totalVendorSaved,
    totalAnalyticalInserted,
    totalLinhasSemLojaIdentificada: parsed.totalLinhasSemLojaIdentificada || 0,
  }
}
