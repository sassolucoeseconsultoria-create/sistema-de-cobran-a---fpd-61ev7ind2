routerAdd(
  'POST',
  '/backend/v1/custom/movel/batch',
  (e) => {
    // Somente usuários com papel ADM podem importar dados da aba Móvel
    if (!e.auth || e.auth.get('role') !== 'ADM') {
      return e.json(403, { error: 'Forbidden' })
    }

    let rawBody
    try {
      rawBody = e.requestInfo().body
    } catch (err) {
      return e.json(400, { error: 'Corpo da requisição inválido' })
    }

    const items = rawBody && Array.isArray(rawBody.items) ? rawBody.items : []
    if (items.length === 0) {
      return e.json(200, { inserted: 0, updated: 0, skipped: 0, errors: [] })
    }

    let colMovel
    try {
      colMovel = $app.findCollectionByNameOrId('movel')
    } catch (err) {
      return e.json(500, { error: 'Collection movel não encontrada' })
    }

    let inserted = 0
    let updated = 0
    const errors = []

    /**
     * Procura um registro existente pela MESMA chave do índice UNIQUE da
     * coleção (arquivo + linha). Se existir, atualiza em vez de inserir —
     * é isso que torna o reenvio idempotente e elimina o erro
     * "Value must be unique" (idx_movel_arquivo_linha_unique).
     * Retorna null quando não há registro (novo) ou quando a busca falha
     * por motivo alheio à ausência (aí o save seguinte reporta o erro real).
     */
    const findExistingByFileAndLine = (txApp, arquivo, linha) => {
      if (!arquivo || linha === null || linha === undefined) {
        return null
      }
      try {
        const found = txApp.findRecordsByFilter(
          'movel',
          'arquivo = {:arquivo} && linha = {:linha}',
          'created',
          1,
          0,
          { arquivo: arquivo, linha: linha },
        )
        return found && found.length > 0 ? found[0] : null
      } catch (findErr) {
        return null
      }
    }

    $app.runInTransaction((txApp) => {
      for (let i = 0; i < items.length; i++) {
        const item = items[i] || {}
        try {
          // Se ocorrência vazia ou explicitamente ignorada/expurgada, não grava no banco
          const ocorrenciaStr = item.ocorrencias ? String(item.ocorrencias).trim() : ''
          if (!ocorrenciaStr) {
            continue
          }

          const arquivo = item.arquivo ? String(item.arquivo).trim() : ''
          const linha =
            item.linha !== undefined && item.linha !== null ? Number(item.linha) || 0 : null

          const existing = findExistingByFileAndLine(txApp, arquivo, linha)

          const record = existing ? existing : new Record(colMovel)
          record.set('arquivo', arquivo)
          if (linha !== null) {
            record.set('linha', linha)
          }
          record.set('loja', item.loja ? String(item.loja).trim() : '')
          record.set('vendedor', item.vendedor ? String(item.vendedor).trim() : '')
          record.set('cliente', item.cliente ? String(item.cliente).trim() : '')
          record.set('dados', item.dados && typeof item.dados === 'object' ? item.dados : {})
          // Mesma semântica do insertMovelBatch (front): ao ATUALIZAR registro
          // existente, a ocorrência já gravada prevalece (protege reclassificações
          // manuais feitas no painel); em inserção nova, usa a do arquivo.
          const existingOcorrencia = existing
            ? String(existing.get('ocorrencias') || '').trim()
            : ''
          if (!existing || !existingOcorrencia) {
            record.set('ocorrencias', ocorrenciaStr)
          }
          if (item.data_promessa_de_pagto) {
            record.set('data_promessa_de_pagto', String(item.data_promessa_de_pagto).trim())
          }
          if (item.comentarios) {
            record.set('comentarios', String(item.comentarios).trim())
          }
          if (item.data_referencia) {
            record.set('data_referencia', String(item.data_referencia).trim())
          }

          txApp.save(record)
          if (existing) {
            updated++
          } else {
            inserted++
          }
        } catch (saveErr) {
          const errMsg = saveErr && saveErr.message ? saveErr.message : String(saveErr)
          const fileInfo = item.arquivo ? "arquivo '" + item.arquivo + "'" : 'arquivo desconhecido'
          const lineInfo =
            item.linha !== undefined && item.linha !== null ? ', linha ' + item.linha : ''
          errors.push('[Móvel] ' + fileInfo + lineInfo + ': ' + errMsg)
          throw saveErr
        }
      }
    })

    return e.json(200, { inserted: inserted, updated: updated, errors: errors })
  },
  $apis.requireAuth(),
)
