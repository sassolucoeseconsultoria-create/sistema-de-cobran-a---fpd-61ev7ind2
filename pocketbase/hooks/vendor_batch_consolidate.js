// Rota server-side para reconstruir vendor_consolidations e agregar totais por loja
// de uma data_referencia, sem o navegador baixar todas as linhas de movel/residencial.
//
// Por que existe: o fluxo antigo (cliente) fazia getFullList de movel + residencial
// (dezenas de milhares de linhas, 35-40s no servidor) e gravava vendor_consolidations
// linha a linha via SDK — rajadas de POST/GET que estouravam tempo/rate limit e
// derrubavam a importação inteira. Aqui tudo roda no servidor em uma única chamada.
//
// Segurança: exige sessão válida ($apis.requireAuth) e papel ADM dentro do handler.
// Não altera nenhuma regra de coleção.

routerAdd(
  'POST',
  '/backend/v1/custom/vendor_consolidations/rebuild',
  (e) => {
    if (!e.auth || e.auth.get('role') !== 'ADM') {
      return e.json(403, { error: 'Forbidden' })
    }

    let rawBody
    try {
      rawBody = e.requestInfo().body
    } catch (err) {
      return e.json(400, { error: 'Corpo da requisição inválido' })
    }

    const dataReferencia =
      rawBody && rawBody.dataReferencia ? String(rawBody.dataReferencia).trim() : ''
    if (!dataReferencia) {
      return e.json(400, { error: 'dataReferencia é obrigatória (MM/AAAA)' })
    }

    // Classificação compacta das ocorrências (espelho de classifyStatusCell do cliente)
    const classify = (raw) => {
      const s = String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^\w\s=]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (!s) return ''
      if (
        s.indexOf('enviad') >= 0 ||
        s.indexOf('envio') >= 0 ||
        s.indexOf('2 via') >= 0 ||
        s.indexOf('2a via') >= 0
      )
        return 'envio_fatura'
      if (s.indexOf('promessa') >= 0) return 'promessa_pagto'
      if (
        s.indexOf('paga') >= 0 ||
        s.indexOf('quitad') >= 0 ||
        s.indexOf('liquidad') >= 0 ||
        s.indexOf('pago') === 0 ||
        s === '1'
      )
        return 'fatura_paga'
      if (
        s.indexOf('sem contato') >= 0 ||
        s.indexOf('nao atende') >= 0 ||
        s.indexOf('caixa postal') >= 0
      )
        return 'sem_contato'
      if (
        s.indexOf('cancel') >= 0 ||
        s.indexOf('desconect') >= 0 ||
        s.indexOf('fraude') >= 0 ||
        s.indexOf('desist') >= 0 ||
        s.indexOf('devolv') >= 0
      )
        return 'cancelados'
      if (
        s.indexOf('pendente') >= 0 ||
        s.indexOf('em analise') >= 0 ||
        s.indexOf('em tratativa') >= 0 ||
        s.indexOf('aguardando') >= 0 ||
        s.indexOf('preventiva fpd') >= 0 ||
        s.indexOf('virou fpd') >= 0 ||
        s.indexOf('em aberto') >= 0
      )
        return 'pendente'
      if (
        s.indexOf('contato') >= 0 ||
        s.indexOf('atendid') >= 0 ||
        s.indexOf('falou') >= 0 ||
        s.indexOf('recado') >= 0
      )
        return 'contato_realizado'
      if (
        s.indexOf('nao tratado') >= 0 ||
        s.indexOf('nao tratada') >= 0 ||
        s.indexOf('naotratad') >= 0 ||
        s.indexOf('nao trabalh') >= 0 ||
        s.indexOf('a tratar') >= 0 ||
        s.indexOf('sem tratamento') >= 0
      )
        return 'nao_tratados'
      return 'nao_tratados'
    }

    const escapeFilter = (v) => String(v).replace(/"/g, '\\"')
    const filter = 'data_referencia = "' + escapeFilter(dataReferencia) + '"'

    // Agregação: por loja (totais p/ fpd_records) e por loja+vendedor (vendor_consolidations)
    const storeAgg = {}
    const vendorAgg = {}
    const CATEGORIES = [
      'fatura_paga',
      'envio_fatura',
      'promessa_pagto',
      'sem_contato',
      'cancelados',
      'pendente',
      'contato_realizado',
      'outros',
      'nao_tratados',
    ]

    const emptyStore = (loja) => {
      const agg = { loja: loja, total_linhas: 0 }
      for (let c = 0; c < CATEGORIES.length; c++) agg[CATEGORIES[c]] = 0
      return agg
    }

    const emptyVendor = (vendedor, loja) => {
      const agg = { vendedor: vendedor, loja: loja, total_linhas: 0 }
      for (let c = 0; c < CATEGORIES.length; c++) agg[CATEGORIES[c]] = 0
      return agg
    }

    const processRow = (row) => {
      const loja = row.get('loja') ? String(row.get('loja')).trim() : ''
      if (!loja) return
      const vendedorRaw = row.get('vendedor') ? String(row.get('vendedor')).trim() : ''
      const vendedor =
        vendedorRaw && vendedorRaw.toUpperCase() !== 'VENDEDOR'
          ? vendedorRaw.toUpperCase()
          : 'NÃO INFORMADO'
      const cat = classify(row.get('ocorrencias')) || 'nao_tratados'

      let sAgg = storeAgg[loja]
      if (!sAgg) {
        sAgg = emptyStore(loja)
        storeAgg[loja] = sAgg
      }
      sAgg.total_linhas++
      if (sAgg[cat] !== undefined) sAgg[cat]++

      if (vendedor !== 'NÃO INFORMADO') {
        const vKey = vendedor + '__' + loja
        let vAgg = vendorAgg[vKey]
        if (!vAgg) {
          vAgg = emptyVendor(vendedor, loja)
          vendorAgg[vKey] = vAgg
        }
        vAgg.total_linhas++
        if (vAgg[cat] !== undefined) vAgg[cat]++
      }
    }

    try {
      const movelRows = $app.findRecordsByFilter('movel', filter, '', 0, 0)
      for (let i = 0; i < movelRows.length; i++) processRow(movelRows[i])
    } catch (err) {
      return e.json(500, {
        error: 'Falha ao ler coleção movel: ' + (err && err.message ? err.message : String(err)),
      })
    }

    try {
      const resRows = $app.findRecordsByFilter('residencial', filter, '', 0, 0)
      for (let i = 0; i < resRows.length; i++) processRow(resRows[i])
    } catch (err) {
      return e.json(500, {
        error:
          'Falha ao ler coleção residencial: ' + (err && err.message ? err.message : String(err)),
      })
    }

    let deleted = 0
    let saved = 0

    try {
      $app.runInTransaction((txApp) => {
        // Remove os consolidados antigos da referência (reconstrução completa)
        const oldRows = txApp.findRecordsByFilter('vendor_consolidations', filter, '', 0, 0)
        for (let i = 0; i < oldRows.length; i++) {
          txApp.delete(oldRows[i])
          deleted++
        }

        // Grava os novos consolidados por vendedor + loja (loja = NOME, regra do projeto)
        let col
        try {
          col = txApp.findCollectionByNameOrId('vendor_consolidations')
        } catch (err) {
          throw new Error('Collection vendor_consolidations não encontrada')
        }

        for (const key in vendorAgg) {
          const item = vendorAgg[key]
          const record = new Record(col)
          record.set('vendedor', item.vendedor)
          record.set('loja', item.loja)
          record.set('data_referencia', dataReferencia)
          record.set('total_linhas', item.total_linhas)
          for (let c = 0; c < CATEGORIES.length; c++) {
            record.set(CATEGORIES[c], item[CATEGORIES[c]])
          }
          txApp.save(record)
          saved++
        }
      })
    } catch (err) {
      return e.json(500, {
        error:
          'Falha ao gravar vendor_consolidations: ' +
          (err && err.message ? err.message : String(err)),
      })
    }

    // Stores agregados por loja bruta (o cliente resolve o id/canônico e grava fpd_records)
    const stores = []
    for (const key in storeAgg) {
      stores.push(storeAgg[key])
    }

    return e.json(200, {
      deleted: deleted,
      saved: saved,
      totalLinhasLidas: stores.reduce((acc, s) => acc + s.total_linhas, 0),
      stores: stores,
    })
  },
  $apis.requireAuth(),
)
