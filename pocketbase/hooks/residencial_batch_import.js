routerAdd(
  'POST',
  '/backend/v1/custom/residencial/batch',
  (e) => {
    // Somente usuários com papel ADM podem importar dados da aba Residencial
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

    let colResidencial
    try {
      colResidencial = $app.findCollectionByNameOrId('residencial')
    } catch (err) {
      return e.json(500, { error: 'Collection residencial não encontrada' })
    }

    let inserted = 0
    let updated = 0
    const errors = []

    const KNOWN_RESIDENCIAL_KEYS = [
      'nr_ano_mes',
      'data_instalacao',
      'nm_mercado',
      'nm_marca',
      'cod_municipio',
      'canal',
      'produto_atual',
      'nm_indicador_negocio',
      'nm_tipo_ass_domicilio',
      'uf',
      'nm_visao_analise',
      'nm_linha_negocio',
      'nm_cidade',
      'nm_bairro',
      'parceiro_resumido',
      'cod_amx',
      'coordenador',
      'executivo',
      'nr_contrato',
      'dsc_status_contrato',
      'dat_vencimento',
      'dat_pagamento',
      'vlr_total',
      'vlr_pago',
      'vlr_aberto',
      'nm_forma_pagamento',
      'nr_cep',
      'qtde_instalada',
      'fatura',
      'devendo',
      'data_relatorio',
      'qtd_dias_pag_x_venc',
      'indicador',
      'pago',
      'preventiva_fpd',
      'virou_fpd',
      'nao_vencidas',
      'indefinido',
      'desprezar',
      'qtd_dias_venc_x_data_atual',
      'canal_2',
      'bcc_tipo_rede',
      'coordenador_2',
      'cpf',
      'fone',
      'ocorrencias',
      'data_promessa_de_pagto',
      'comentarios',
      'data_referencia',
    ]

    /**
     * Procura um registro existente pela MESMA chave do índice UNIQUE da
     * coleção (arquivo + linha). Se existir, atualiza em vez de inserir —
     * é isso que torna o reenvio idempotente e elimina o erro
     * "Value must be unique" (idx_residencial_arquivo_linha_unique).
     * Retorna null quando não há registro (novo) ou quando a busca falha
     * por motivo alheio à ausência (aí o save seguinte reporta o erro real).
     */
    const findExistingByFileAndLine = (txApp, arquivo, linha) => {
      if (!arquivo || linha === null || linha === undefined) {
        return null
      }
      try {
        const found = txApp.findRecordsByFilter(
          'residencial',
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

          const record = existing ? existing : new Record(colResidencial)
          record.set('arquivo', arquivo)
          if (linha !== null) {
            record.set('linha', linha)
          }
          record.set('loja', item.loja ? String(item.loja).trim() : '')
          record.set('vendedor', item.vendedor ? String(item.vendedor).trim() : '')
          record.set('cliente', item.cliente ? String(item.cliente).trim() : '')
          record.set('dados', item.dados && typeof item.dados === 'object' ? item.dados : {})
          if (item.data_referencia) {
            record.set('data_referencia', String(item.data_referencia).trim())
          }

          // Set typed fields if provided
          if (item.typedFields && typeof item.typedFields === 'object') {
            for (let k = 0; k < KNOWN_RESIDENCIAL_KEYS.length; k++) {
              const key = KNOWN_RESIDENCIAL_KEYS[k]
              if (item.typedFields[key] !== undefined && item.typedFields[key] !== null) {
                record.set(key, String(item.typedFields[key]).trim())
              }
            }
          }

          // Mesma semântica do insertResidencialBatch (front): ao ATUALIZAR
          // registro existente, a ocorrência já gravada prevalece (protege
          // reclassificações manuais); em inserção nova, usa a do arquivo.
          const existingOcorrencia = existing
            ? String(existing.get('ocorrencias') || '').trim()
            : ''
          if (!existing || !existingOcorrencia) {
            record.set('ocorrencias', ocorrenciaStr)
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
          errors.push('[Residencial] ' + fileInfo + lineInfo + ': ' + errMsg)
          throw saveErr
        }
      }
    })

    return e.json(200, { inserted: inserted, updated: updated, errors: errors })
  },
  $apis.requireAuth(),
)
